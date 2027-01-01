import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isIP } from "node:net";
import type { Observation, Resource } from "../../core/model.ts";
import { parseRegistryAuthSecret } from "../catalog.ts";
import {
  CONTAINER_MEMORY_MIB_SECONDS_METER,
  CONTAINER_MILLI_VCPU_SECONDS_METER,
  containerMemoryMiBSeconds,
  containerMilliVcpuSeconds,
  EGRESS_BYTES_METER,
  type EdgeV2MeterCollector,
  STORAGE_BYTE_SECONDS_METER,
  storageByteSeconds,
} from "../meters.ts";
import { type ContainerPort, customerText, EdgeV2PortError, type PortContext } from "../ports.ts";
import type { EdgeV2Fetcher } from "./workerd-worker.ts";

export interface DockerCommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export interface DockerCommandRunner {
  run(
    args: readonly string[],
    options?: { readonly stdin?: string; readonly env?: Readonly<Record<string, string>> },
  ): Promise<DockerCommandResult>;
}

const SENSITIVE_DOCKER_CLI_ENV_EXACT = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "SHELL",
  "IFS",
  "ENV",
  "BASH_ENV",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "GCONV_PATH",
  "LOCPATH",
  "HOSTALIASES",
  "RESOLV_HOST_CONF",
  "GODEBUG",
  "GOTRACEBACK",
  "GOMEMLIMIT",
  "GOMAXPROCS",
  "GOGC",
]);

const SENSITIVE_DOCKER_CLI_ENV_PREFIXES = [
  "DOCKER_",
  "LD_",
  "DYLD_",
  "XDG_",
  "SSL_",
  "NODE_",
  "BUN_",
] as const;

export function isHostSensitiveCliEnvKey(name: string): boolean {
  const upper = name.toUpperCase();
  if (SENSITIVE_DOCKER_CLI_ENV_EXACT.has(upper)) return true;
  return SENSITIVE_DOCKER_CLI_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

export function createSystemDockerRunner(dockerBin = "docker"): DockerCommandRunner {
  return {
    run(args, options) {
      return new Promise((resolve) => {
        const baseEnv: Record<string, string> = {};
        if (typeof process.env.PATH === "string") {
          baseEnv.PATH = process.env.PATH;
        }
        const spawnEnv = options?.env ? { ...baseEnv, ...options.env } : baseEnv;
        const child = spawn(dockerBin, [...args], {
          env: spawnEnv,
          stdio: ["pipe", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk: Buffer) => {
          if (stdout.length < 4 * 1024 * 1024) stdout += chunk.toString("utf8");
        });
        child.stderr.on("data", (chunk: Buffer) => {
          if (stderr.length < 4 * 1024 * 1024) stderr += chunk.toString("utf8");
        });
        child.on("error", (err) => {
          resolve({ stdout, stderr: err.message, exitCode: 1 });
        });
        child.on("close", (code) => {
          resolve({ stdout, stderr, exitCode: code ?? 1 });
        });
        if (options?.stdin !== undefined) child.stdin.write(options.stdin);
        child.stdin.end();
      });
    },
  };
}

export interface ContainerHealthProbe {
  (params: {
    readonly containerName: string;
    readonly port: number;
    readonly path: string;
    readonly timeoutSeconds: number;
    readonly startupTimeoutSeconds: number;
  }): Promise<boolean>;
}

interface ActiveContainer {
  readonly containerId: string;
  readonly containerName: string;
  readonly image: string;
  readonly exposure: "private" | "public";
  readonly port: number;
  readonly cpu: number;
  readonly memoryMb: number;
  readonly diskMb: number;
  readonly shutdownGraceSeconds: number;
  readonly ephemeralInstance: boolean;
  readonly egress: "none" | "internet" | "allowlist";
  readonly egressAllowlist?: readonly string[];
  readonly url?: string;
  readonly runningInstances: number;
  /** Redacted env key names passed to the container (NEVER includes registryAuthSecret). */
  readonly injectedEnvKeys: readonly string[];
}

export interface SelfHostContainerOptions {
  readonly docker?: DockerCommandRunner;
  /** Registries that Docker may contact, as written in an image reference, for
   * example `ghcr.io` or `registry.example.com:5000`. Docker resolves names and
   * follows redirects itself, so the operator names the registries to trust.
   * Without this list no image is pulled. */
  readonly registries?: readonly string[];
  readonly healthProbe?: ContainerHealthProbe;
  readonly probeFetch?: typeof fetch;
  readonly healthPollIntervalMs?: number;
  readonly baseDomain?: string;
  /** Isolated Docker network name used for egress: "internet" (with host metadata/peer blocks). */
  readonly internetNetwork?: string;
  /** Isolated Docker network name used for egress: "allowlist". */
  readonly allowlistNetwork?: string;
  readonly meters?: EdgeV2MeterCollector;
  readonly now?: () => number;
}

export interface SelfHostContainerRuntimeIntervalResult {
  readonly milliVcpuSeconds: number;
  readonly memoryMiBSeconds: number;
}

export interface SelfHostContainerPort extends ContainerPort {
  inspect(organization: string, resourceUid: string): ActiveContainer | null;
  fetcher(organization: string, resourceUid: string): EdgeV2Fetcher;
  recordRuntimeInterval(
    organization: string,
    resourceUid: string,
    activeMillis: number,
  ): SelfHostContainerRuntimeIntervalResult;
  recordStoppedStorageInterval(
    organization: string,
    resourceUid: string,
    intervalMs: number,
  ): number;
  recordEgressBytes(organization: string, resourceUid: string, bytes: number): number;
}

function hashId(org: string, uid: string): string {
  return createHash("sha256").update(`${org}\0${uid}`).digest("hex").slice(0, 16);
}

function registryOfImage(image: string): string {
  const slash = image.indexOf("/");
  return slash === -1 ? image : image.slice(0, slash);
}

export function createSelfHostContainerPort(
  options: SelfHostContainerOptions = {},
): SelfHostContainerPort {
  const docker = options.docker ?? createSystemDockerRunner();
  const probeFetch = options.probeFetch ?? fetch;
  const pollIntervalMs = options.healthPollIntervalMs ?? 250;
  const baseDomain = options.baseDomain ?? "containers.selfhost.invalid";
  const internetNetwork = options.internetNetwork ?? "takoserver-egress-internet";
  const allowlistNetwork = options.allowlistNetwork ?? "takoserver-egress-allowlist";
  const now = options.now ?? Date.now;
  const registries = new Set(options.registries?.map((registry) => registry.toLowerCase()));
  const active = new Map<string, ActiveContainer>();
  const key = (org: string, uid: string) => `${org}\0${uid}`;

  const defaultProbe: ContainerHealthProbe = async ({
    containerName,
    port,
    path,
    timeoutSeconds,
    startupTimeoutSeconds,
  }) => {
    const deadline = now() + startupTimeoutSeconds * 1000;
    for (;;) {
      const inspect = await docker.run([
        "inspect",
        "--format",
        "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
        containerName,
      ]);
      const ip = inspect.exitCode === 0 ? inspect.stdout.trim() : "";
      if (ip) {
        const remainingMs = Math.max(1, deadline - now());
        const attemptTimeoutMs = Math.min(timeoutSeconds * 1000, remainingMs);
        try {
          const resp = await probeFetch(`http://${ip}:${port}${path}`, {
            method: "GET",
            redirect: "manual",
            signal: AbortSignal.timeout(attemptTimeoutMs),
          });
          await resp.body?.cancel().catch(() => undefined);
          if (resp.status >= 200 && resp.status < 300) return true;
        } catch {
          // Retry until startupTimeoutSeconds expires
        }
      }
      const remaining = deadline - now();
      if (remaining <= 0) return false;
      await new Promise((resolve) => setTimeout(resolve, Math.min(pollIntervalMs, remaining)));
    }
  };

  const probe = options.healthProbe ?? defaultProbe;
  const maxDrainSeconds = 30;

  const stopAndRemove = async (containerName: string, shutdownGraceSeconds: number) => {
    // Enforce SIGTERM drain bounded to min(shutdownGraceSeconds, maxDrainSeconds).
    const drainSeconds = Math.max(1, Math.min(maxDrainSeconds, shutdownGraceSeconds));
    await docker.run(["stop", "-t", String(drainSeconds), containerName]);
    await docker.run(["rm", "-f", containerName]);
  };

  const capabilities = {
    scaleToZero: false,
    egressAllowlist: true,
    ephemeralInstance: false,
    maxDrainSeconds,
  };

  return {
    inspect(organization, resourceUid) {
      return active.get(key(organization, resourceUid)) ?? null;
    },

    recordRuntimeInterval(organization, resourceUid, activeMillis) {
      const rec = active.get(key(organization, resourceUid));
      if (!rec || !Number.isFinite(activeMillis) || activeMillis <= 0) {
        return { milliVcpuSeconds: 0, memoryMiBSeconds: 0 };
      }
      const milliVcpuSeconds = containerMilliVcpuSeconds([{ activeMillis, realizedCpu: rec.cpu }]);
      const memoryMiBSeconds = containerMemoryMiBSeconds([
        { activeMillis, realizedMemoryMb: rec.memoryMb },
      ]);
      const ts = now();
      if (milliVcpuSeconds > 0) {
        options.meters?.record(
          organization,
          resourceUid,
          CONTAINER_MILLI_VCPU_SECONDS_METER,
          milliVcpuSeconds,
          ts,
        );
      }
      if (memoryMiBSeconds > 0) {
        options.meters?.record(
          organization,
          resourceUid,
          CONTAINER_MEMORY_MIB_SECONDS_METER,
          memoryMiBSeconds,
          ts,
        );
      }
      return { milliVcpuSeconds, memoryMiBSeconds };
    },

    recordStoppedStorageInterval(organization, resourceUid, intervalMs) {
      const rec = active.get(key(organization, resourceUid));
      if (!rec || !Number.isFinite(intervalMs) || intervalMs <= 0) return 0;
      const units = storageByteSeconds(rec.diskMb * 1024 * 1024, Math.floor(intervalMs));
      if (units > 0) {
        options.meters?.record(organization, resourceUid, STORAGE_BYTE_SECONDS_METER, units, now());
      }
      return units;
    },

    recordEgressBytes(organization, resourceUid, bytes) {
      const rec = active.get(key(organization, resourceUid));
      if (!rec || !Number.isFinite(bytes) || bytes <= 0) return 0;
      const rounded = Math.ceil(bytes);
      options.meters?.record(organization, resourceUid, EGRESS_BYTES_METER, rounded, now());
      return rounded;
    },

    fetcher(organization, resourceUid): EdgeV2Fetcher {
      return {
        async fetch(input, init) {
          const existing = active.get(key(organization, resourceUid));
          if (!existing) {
            return new Response("Container not found", { status: 404 });
          }
          let req: Request;
          let parsed: URL;
          try {
            req = input instanceof Request ? input : new Request(input, init);
            parsed = new URL(req.url);
          } catch {
            return new Response("Invalid request URL", { status: 400 });
          }
          if (
            (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
            !parsed.pathname.startsWith("/")
          ) {
            return new Response("Invalid request URL", { status: 400 });
          }
          const inspect = await docker.run([
            "inspect",
            "--format",
            "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
            existing.containerName,
          ]);
          const ip = inspect.exitCode === 0 ? inspect.stdout.trim() : "";
          const family = isIP(ip);
          if (!family) {
            return new Response("Container unavailable", { status: 503 });
          }
          const host = family === 6 ? `[${ip}]` : ip;
          const base = new URL(`http://${host}:${existing.port}/`);
          const target = new URL(base);
          target.pathname = parsed.pathname;
          target.search = parsed.search;
          if (target.origin !== base.origin || target.username || target.password) {
            return new Response("Invalid request URL", { status: 400 });
          }
          return probeFetch(new Request(target.href, req), { redirect: "manual" });
        },
      };
    },

    async deploy(ctx: PortContext): Promise<Observation> {
      const spec = ctx.job.spec;
      const image = String(spec.image);
      const exposure = spec.exposure as "private" | "public";
      const port = Number(spec.port);
      const cpu = Number(spec.cpu);
      const memoryMb = Number(spec.memoryMb);
      const diskMb = Number(spec.diskMb ?? 1024);
      const healthCheck = spec.healthCheck as {
        path: string;
        timeoutSeconds: number;
        startupTimeoutSeconds: number;
      };
      const scaling = (spec.scaling as
        | { minInstances: number; maxInstances: number }
        | undefined) ?? {
        minInstances: 0,
        maxInstances: 1,
      };
      const shutdownGraceSeconds = Number(spec.shutdownGraceSeconds ?? 30);
      const ephemeralInstance = Boolean(spec.ephemeralInstance ?? false);
      const egress = spec.egress as "none" | "internet" | "allowlist";
      const egressAllowlist = spec.egressAllowlist as string[] | undefined;
      const envMap = (spec.env as Record<string, string> | undefined) ?? {};
      const requiredSecrets = (spec.requiredSecrets as string[] | undefined) ?? [];
      const registryAuthSecret =
        typeof spec.registryAuthSecret === "string" ? spec.registryAuthSecret : undefined;

      // Fail closed on ephemeralInstance: true — long-lived Docker containers reuse process state.
      if (ephemeralInstance) {
        throw new EdgeV2PortError(
          "unsupported_ephemeral_instance",
          customerText`This host does not support ephemeralInstance`,
          "none",
        );
      }

      // Verify every declared secret is present in privateInputs
      for (const secretName of requiredSecrets) {
        if (!Object.hasOwn(ctx.inputs, secretName)) {
          throw new EdgeV2PortError(
            "secret_missing",
            customerText`Missing required secret ${secretName}`,
          );
        }
      }
      if (registryAuthSecret && !Object.hasOwn(ctx.inputs, registryAuthSecret)) {
        throw new EdgeV2PortError(
          "secret_missing",
          customerText`Missing registry auth secret ${registryAuthSecret}`,
        );
      }

      // Build runtime container env: strictly env + requiredSecrets (NEVER registryAuthSecret!)
      const containerEnv: Record<string, string> = { ...envMap };
      for (const secretName of requiredSecrets) {
        containerEnv[secretName] = ctx.inputs[secretName]!;
      }

      // Fail closed BEFORE spawning docker if any multiline key could pollute host docker CLI env.
      const envFileLines: string[] = [];
      const multilineEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(containerEnv)) {
        if (v.includes("\n") || v.includes("\r")) {
          if (isHostSensitiveCliEnvKey(k)) {
            throw new EdgeV2PortError(
              "container_startup_failed",
              customerText`The environment variable ${k} cannot have a value of several lines on this host`,
              "none",
            );
          }
          multilineEnv[k] = v;
        } else {
          envFileLines.push(`${k}=${v}`);
        }
      }

      const shortId = hashId(ctx.job.organization, ctx.job.resourceUid);
      const containerId = `ctr_${shortId}`;
      const candidateName = `takoserver-c-${shortId}-g${ctx.job.generation}`;
      const networkArg =
        egress === "none" ? "none" : egress === "internet" ? internetNetwork : allowlistNetwork;

      const registry = registryOfImage(image);
      if (!registries.has(registry.toLowerCase())) {
        throw new EdgeV2PortError(
          "image_pull_failed",
          customerText`The operator of this host does not allow the registry ${registry}`,
        );
      }

      // Ephemeral 0700 working directory isolates per-operation DOCKER_CONFIG and 0600 --env-file.
      const opDir = mkdtempSync(join(tmpdir(), "takoserver-ctr-"));
      chmodSync(opDir, 0o700);

      try {
        let dockerConfigEnv: Readonly<Record<string, string>> | undefined;
        // Authenticate to registry using an isolated per-operation DOCKER_CONFIG — never touch ~/.docker!
        if (registryAuthSecret) {
          const parsedAuth = parseRegistryAuthSecret(ctx.inputs[registryAuthSecret] ?? "");
          if (!parsedAuth) {
            throw new EdgeV2PortError(
              "image_pull_failed",
              customerText`The registry credential is not valid JSON of the expected form`,
            );
          }
          const dockerCfgDir = join(opDir, "docker-config");
          mkdirSync(dockerCfgDir, { mode: 0o700 });
          chmodSync(dockerCfgDir, 0o700);
          dockerConfigEnv = { DOCKER_CONFIG: dockerCfgDir };
          const username = parsedAuth.kind === "basic" ? parsedAuth.username : "oauth2";
          const secret = parsedAuth.kind === "basic" ? parsedAuth.password : parsedAuth.bearer;
          const login = await docker.run(
            ["login", registry, "--username", username, "--password-stdin"],
            { stdin: secret, env: dockerConfigEnv },
          );
          if (login.exitCode !== 0) {
            throw new EdgeV2PortError(
              "image_pull_failed",
              customerText`Registry authentication failed`,
            );
          }
        }

        const pull = await docker.run(
          ["pull", image],
          dockerConfigEnv ? { env: dockerConfigEnv } : undefined,
        );
        if (pull.exitCode !== 0) {
          throw new EdgeV2PortError(
            "image_pull_failed",
            customerText`The image could not be pulled`,
          );
        }

        const runArgs = [
          "run",
          "-d",
          "--name",
          candidateName,
          "--init",
          "--cap-drop=ALL",
          "--security-opt=no-new-privileges:true",
          `--cpus=${cpu}`,
          `--memory=${memoryMb}m`,
          `--memory-swap=${memoryMb}m`,
          `--stop-timeout=${Math.max(1, Math.min(maxDrainSeconds, shutdownGraceSeconds))}`,
          `--network=${networkArg}`,
          "--label",
          `takoserver.org=${ctx.job.organization}`,
          "--label",
          `takoserver.uid=${ctx.job.resourceUid}`,
          "--label",
          `takoserver.generation=${ctx.job.generation}`,
          "--label",
          `takoserver.egress=${egress}`,
        ];
        if (egress === "allowlist" && egressAllowlist) {
          runArgs.push("--label", `takoserver.egress_allowlist=${egressAllowlist.join(",")}`);
        }

        // Pass env & secrets without placing ANY plaintext values on argv:
        // single-line values go in an ephemeral 0600 --env-file; multi-line non-sensitive values pass via -e KEY + spawn env.
        for (const k of Object.keys(multilineEnv)) {
          runArgs.push("-e", k);
        }
        if (envFileLines.length > 0) {
          const envFilePath = join(opDir, "container.env");
          writeFileSync(envFilePath, `${envFileLines.join("\n")}\n`, { mode: 0o600 });
          chmodSync(envFilePath, 0o600);
          runArgs.push("--env-file", envFilePath);
        }
        runArgs.push(image);

        const started = await docker.run(
          runArgs,
          Object.keys(multilineEnv).length > 0 ? { env: multilineEnv } : undefined,
        );
        if (started.exitCode !== 0) {
          await docker.run(["rm", "-f", candidateName]);
          throw new EdgeV2PortError(
            "container_startup_failed",
            customerText`The container did not start`,
          );
        }
      } finally {
        rmSync(opDir, { recursive: true, force: true });
      }

      // Health-gated rollout: keep prior healthy container intact if candidate fails health probe!
      const healthy = await probe({
        containerName: candidateName,
        port,
        path: healthCheck.path,
        timeoutSeconds: healthCheck.timeoutSeconds,
        startupTimeoutSeconds: healthCheck.startupTimeoutSeconds,
      });
      if (!healthy) {
        await stopAndRemove(candidateName, shutdownGraceSeconds);
        throw new EdgeV2PortError(
          "health_check_failed",
          customerText`The new container failed its health check and was removed. A version that already ran keeps running.`,
          "none",
        );
      }

      const prev = active.get(key(ctx.job.organization, ctx.job.resourceUid));
      const url = exposure === "public" ? `https://c-${shortId}.${baseDomain}` : undefined;
      const nextContainer: ActiveContainer = {
        containerId,
        containerName: candidateName,
        image,
        exposure,
        port,
        cpu,
        memoryMb,
        diskMb,
        shutdownGraceSeconds,
        ephemeralInstance,
        egress,
        ...(egressAllowlist ? { egressAllowlist } : {}),
        ...(url ? { url } : {}),
        runningInstances: Math.max(1, scaling.minInstances),
        injectedEnvKeys: Object.keys(containerEnv).sort(),
      };
      active.set(key(ctx.job.organization, ctx.job.resourceUid), nextContainer);

      // Drain and retire prior container after healthy cutover
      if (prev && prev.containerName !== candidateName) {
        await stopAndRemove(prev.containerName, prev.shutdownGraceSeconds);
      }

      return {
        observed: {
          exists: true,
          ready: true,
          exposure,
          port,
          cpu,
          memoryMb,
          diskMb,
          egress,
          runningInstances: nextContainer.runningInstances,
          capabilities,
        },
        output: url ? { containerId, url } : { containerId },
        observedAt: new Date(ctx.now()).toISOString(),
      };
    },

    async remove(ctx: PortContext): Promise<void> {
      const k = key(ctx.job.organization, ctx.job.resourceUid);
      const existing = active.get(k);
      if (existing) {
        await stopAndRemove(existing.containerName, existing.shutdownGraceSeconds);
        active.delete(k);
      }
    },

    async observe(organization: string, resource: Resource): Promise<Observation> {
      const existing = active.get(key(organization, resource.uid));
      if (!existing) {
        return {
          observed: { exists: false },
          output: {},
          observedAt: new Date(now()).toISOString(),
        };
      }
      return {
        observed: {
          exists: true,
          ready: true,
          exposure: existing.exposure,
          port: existing.port,
          cpu: existing.cpu,
          memoryMb: existing.memoryMb,
          diskMb: existing.diskMb,
          egress: existing.egress,
          runningInstances: existing.runningInstances,
          capabilities,
        },
        output: existing.url
          ? { containerId: existing.containerId, url: existing.url }
          : { containerId: existing.containerId },
        observedAt: new Date(now()).toISOString(),
      };
    },
  };
}
