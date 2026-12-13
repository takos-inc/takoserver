/** Manual Docker exercise for the current Container target. See docs/local-container.md. */
import assert from "node:assert/strict";
import type { Job } from "../src/core/model.ts";
import { createContainerBinding } from "../src/edge/container-binding.ts";
import { CONTAINER_FORM } from "../src/edge/container-form.ts";
import {
  createContainerTarget,
  type ContainerExecutionPlan,
  type ContainerNativeState,
  type ContainerRuntimePort,
} from "../src/edge/container-target.ts";
import { memoryStore } from "./memory.ts";

const IMAGE = "busybox:1.36";
const IMAGE_ID = "sha256:73aaf090f3d85aa34ee199857f03fa3a95c8ede2ffd4cc2cdb5b94e566b11662";
const DOCKER = "/usr/bin/docker";
const HOST = "unix:///var/run/docker.sock";
const ORG = "local_container_qualification";
const UID = "local_container";
const VERSION = "local_version";
type Result = { code: number; stdout: string; stderr: string };
type Execution = { id: string; started: number; inbound: number; outbound: number };

async function docker(args: string[], signal?: AbortSignal): Promise<Result> {
  const child = Bun.spawn([DOCKER, "--host", HOST, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    signal,
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill();
  }, 45_000);
  try {
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if (timedOut) throw new Error(`Docker ${args[0]} command timed out`);
    return { code, stdout: stdout.trim(), stderr: stderr.trim() };
  } finally {
    clearTimeout(timer);
  }
}
async function checked(args: string[], signal?: AbortSignal): Promise<string> {
  const result = await docker(args, signal);
  if (result.code !== 0) throw new Error(`docker ${args[0]} failed: ${result.stderr}`);
  return result.stdout;
}
const failure = (code: string) => Object.assign(new Error(code), { code });

async function main(): Promise<void> {
  if (process.argv.slice(2).join(" ") !== "--run-local")
    throw new Error("Explicit opt-in required: bun tests/local-container.ts --run-local");
  assert.ok(await Bun.file(DOCKER).exists(), "pinned Docker CLI unavailable");
  await checked(["version", "--format", "{{.Server.Version}}"]).catch(() => {
    throw new Error("Local Docker Engine unavailable at fixed Unix socket");
  });
  const image = JSON.parse(await checked(["image", "inspect", IMAGE])) as {
    Id: string;
    Architecture: string;
    Os: string;
    RepoDigests: string[];
  }[];
  assert.equal(image.length, 1);
  assert.equal(image[0]?.Id, IMAGE_ID, "cached fixture changed");
  assert.equal(image[0]?.Architecture, "amd64");
  assert.equal(image[0]?.Os, "linux");
  assert.ok(image[0]?.RepoDigests.includes(`busybox@${IMAGE_ID}`));

  const run = crypto.randomUUID().replaceAll("-", "");
  const label = `takoserver.next.local-container-run=${run}`;
  const executions = new Map<number, Execution>();
  const revoked = new Map<number, AbortController>();
  const metrics: Record<string, number> = {};
  let route: "open" | "closed" = "open";
  let closedAtMillis: number | null = null;
  let serving: ContainerNativeState["serving"] = null;

  async function exactOwned(id: string) {
    const result = await docker(["inspect", id]);
    if (result.code !== 0) {
      await checked(["info", "--format", "{{.ID}}"]).catch(() => {
        throw new Error("Docker inspection indeterminate");
      });
      if (!result.stderr.toLowerCase().includes("no such object"))
        throw new Error("Docker inspection failed");
      return null;
    }
    const rows = JSON.parse(result.stdout) as {
      State: { Running: boolean };
      Config: { Labels: Record<string, string>; Image: string };
      HostConfig: {
        NetworkMode: string;
        Privileged: boolean;
        CapAdd: string[] | null;
        Binds: string[] | null;
        ReadonlyRootfs: boolean;
        SecurityOpt: string[] | null;
      };
    }[];
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.Config.Labels["takoserver.next.local-container-run"], run);
    return rows[0] as (typeof rows)[number];
  }
  async function removeOwned(id: string) {
    const seen = await exactOwned(id);
    if (!seen) return;
    if (seen.State.Running) await checked(["stop", "--timeout", "1", id]);
    if (await exactOwned(id)) await checked(["rm", id]);
    assert.equal(await exactOwned(id), null, "physical absence");
  }
  async function cleanup() {
    // Also catches a create whose Docker CLI acknowledgement was lost.
    const ids = (await checked(["ps", "--all", "--quiet", "--filter", `label=${label}`]))
      .split("\n")
      .filter(Boolean);
    const errors: unknown[] = [];
    for (const id of ids) {
      try {
        await removeOwned(id);
      } catch (error) {
        errors.push(error);
      }
    }
    const remaining = await checked(["ps", "--all", "--quiet", "--filter", `label=${label}`]);
    if (remaining || errors.length)
      throw new AggregateError(errors, `Owned Container cleanup incomplete: ${remaining}`);
  }
  const port: ContainerRuntimePort = {
    async resolveImage(_job, spec) {
      if (spec.image !== `docker.io/library/busybox@${IMAGE_ID}`) throw failure("image_invalid");
      const current = JSON.parse(await checked(["image", "inspect", IMAGE])) as { Id: string }[];
      if (current[0]?.Id !== IMAGE_ID) throw failure("image_invalid");
      return { executableDigest: IMAGE_ID, imageRef: "local_busybox_136" };
    },
    async stageSecrets(_job, names, values) {
      if (names.length || (values && Object.keys(values).length))
        throw failure("secret_unavailable");
      return "local_no_secrets";
    },
    async start(plan: ContainerExecutionPlan) {
      const generation = plan.job.generation;
      if (executions.has(generation)) return;
      const revision = plan.spec.workloadRevision;
      if (!["one", "bad", "three"].includes(revision)) throw failure("startup_failed");
      const script =
        "mkdir -p /www; printf '%s' \"$1\" > /www/index.html; if [ \"$2\" = healthy ]; then printf '%s' ready > /www/ready; fi; exec httpd -f -p 127.0.0.1:8080 -h /www";
      const id = await checked([
        "run",
        "--detach",
        "--pull=never",
        "--network",
        "none",
        "--read-only",
        "--tmpfs",
        "/www:rw,noexec,nosuid,size=64k",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--pids-limit",
        "32",
        "--memory",
        "64m",
        "--label",
        label,
        "--name",
        `takoserver-next-local-${run}-${generation}`,
        IMAGE_ID,
        "sh",
        "-c",
        script,
        "--",
        revision,
        revision === "bad" ? "unhealthy" : "healthy",
      ]);
      assert.match(id, /^[a-f0-9]{64}$/);
      const seen = await exactOwned(id);
      assert.equal(seen?.Config.Image, IMAGE_ID);
      assert.equal(seen?.HostConfig.NetworkMode, "none");
      assert.equal(seen?.HostConfig.Privileged, false);
      assert.equal(seen?.HostConfig.CapAdd, null);
      assert.equal(seen?.HostConfig.Binds, null);
      assert.equal(seen?.HostConfig.ReadonlyRootfs, true);
      assert.ok(seen?.HostConfig.SecurityOpt?.includes("no-new-privileges"));
      executions.set(generation, { id, started: Date.now(), inbound: 0, outbound: 0 });
      revoked.set(generation, new AbortController());
    },
    async probe(plan) {
      const execution = executions.get(plan.job.generation);
      if (!execution || !(await exactOwned(execution.id))?.State.Running) return false;
      for (let attempt = 0; attempt < 20; attempt++) {
        const result = await docker([
          "exec",
          execution.id,
          "wget",
          "-qO-",
          `http://127.0.0.1:8080${plan.spec.healthPath}`,
        ]);
        if (result.code === 0 && result.stdout === "ready") return true;
        await Bun.sleep(100);
      }
      return false;
    },
    async switch(plan) {
      const execution = executions.get(plan.job.generation);
      if (!execution || !(await exactOwned(execution.id))?.State.Running)
        throw failure("startup_failed");
      serving = {
        generation: plan.job.generation,
        executableDigest: IMAGE_ID,
        healthy: true,
        switchedAtMillis: Date.now(),
      };
    },
    async close() {
      route = "closed";
      closedAtMillis ??= Date.now();
      if (serving) revoked.get(serving.generation)?.abort();
      serving = null;
    },
    async inspect(): Promise<ContainerNativeState> {
      const rows = [];
      for (const [generation, execution] of executions)
        rows.push({ generation, physicallyPresent: (await exactOwned(execution.id)) !== null });
      return { route, closedAtMillis, serving, executions: rows };
    },
    async retire(_uid, generation, deadlineMillis) {
      const execution = executions.get(generation);
      if (execution) {
        revoked.get(generation)?.abort();
        await removeOwned(execution.id);
      }
      const at = Date.now();
      return at <= deadlineMillis ? at : null;
    },
    async release() {
      return true;
    },
    async fence() {
      return true;
    },
    async noReferences() {
      return true;
    },
    async meter(_uid, generation) {
      const execution = executions.get(generation);
      return {
        runningMillis: execution ? Date.now() - execution.started : 0,
        ingressBytes: execution?.inbound ?? 0,
        egressBytes: execution?.outbound ?? 0,
      };
    },
  };
  const target = createContainerTarget({ store: memoryStore(), organization: ORG, port });
  const job = (action: Job["action"], generation: number, revision: string): Job => ({
    organization: ORG,
    form: CONTAINER_FORM,
    resourceUid: UID,
    operationId: `local_${run}_${action}_${generation}`,
    action,
    generation,
    spec: {
      image: `docker.io/library/busybox@${IMAGE_ID}`,
      httpPort: 8080,
      healthPath: "/ready",
      workloadRevision: revision,
      environment: {},
      requiredSensitiveVars: [],
      outboundInternet: false,
    },
  });
  const binding = createContainerBinding({
    containerUid: UID,
    workerVersionUid: VERSION,
    authorize: async (version, uid) => version === VERSION && uid === UID && route === "open",
    select: async (uid) => {
      if (uid !== UID || !serving) return null;
      const controller = revoked.get(serving.generation);
      if (!controller) return null;
      return {
        uid,
        generation: serving.generation,
        executableDigest: serving.executableDigest,
        revoked: controller.signal,
      };
    },
    dispatch: async (selection, request, signal) => {
      const execution = executions.get(selection.generation);
      if (!execution || request.method !== "GET") throw new Error("local GET fixture only");
      const path = new URL(request.url).pathname;
      if (path !== "/" && path !== "/ready") throw new Error("local fixture path only");
      const result = await docker(
        ["exec", execution.id, "wget", "-qO-", `http://127.0.0.1:8080${path}`],
        signal,
      );
      if (result.code !== 0) throw new Error("local guest HTTP failed");
      const bytes = new TextEncoder().encode(result.stdout);
      execution.inbound += new TextEncoder().encode(`${request.method} ${path}`).byteLength;
      execution.outbound += bytes.byteLength;
      return {
        response: new Response(bytes, { status: 200, headers: { "content-type": "text/plain" } }),
        uploadDone: Promise.resolve(),
        cancelUpload: async () => undefined,
        abortAndWait: async () => undefined,
      };
    },
  });
  const fetchBody = async () =>
    (await binding.fetch(new Request("https://ignored.invalid/"))).text();
  let scenarioError: unknown;
  try {
    let start = performance.now();
    const created = await target.execute(job("create", 1, "one"), {});
    assert.equal(created.status, "succeeded", JSON.stringify(created));
    metrics.createMillis = Math.round(performance.now() - start);
    assert.equal(await fetchBody(), "one");
    start = performance.now();
    const failed = await target.execute(job("update", 2, "bad"), {});
    assert.equal(failed.status, "failed", JSON.stringify(failed));
    if (failed.status !== "failed") throw new Error("expected failed health update");
    assert.equal(failed.code, "health_failed");
    metrics.failedUpdateMillis = Math.round(performance.now() - start);
    assert.equal((await port.inspect(UID)).serving?.generation, 1);
    assert.equal(await fetchBody(), "one");
    assert.equal(
      (await port.inspect(UID)).executions.find((row) => row.generation === 2)?.physicallyPresent,
      false,
    );
    start = performance.now();
    const updated = await target.execute(job("update", 3, "three"), {});
    assert.equal(updated.status, "succeeded", JSON.stringify(updated));
    metrics.healthyUpdateMillis = Math.round(performance.now() - start);
    assert.equal((await port.inspect(UID)).serving?.generation, 3);
    assert.equal(await fetchBody(), "three");
    assert.equal(
      (await port.inspect(UID)).executions.find((row) => row.generation === 1)?.physicallyPresent,
      false,
    );
    start = performance.now();
    const deleted = await target.execute(job("delete", 4, "three"), {});
    assert.equal(deleted.status, "succeeded", JSON.stringify(deleted));
    metrics.deleteMillis = Math.round(performance.now() - start);
    const native = await port.inspect(UID);
    assert.equal(native.route, "closed");
    assert.equal(native.serving, null);
    assert.ok(native.executions.every((row) => !row.physicallyPresent));
    await assert.rejects(fetchBody(), { code: "backend_unavailable" });
    metrics.localIngressBytes = [...executions.values()].reduce((sum, row) => sum + row.inbound, 0);
    metrics.localEgressBytes = [...executions.values()].reduce((sum, row) => sum + row.outbound, 0);
  } catch (error) {
    scenarioError = error;
  }
  let cleanupError: unknown;
  try {
    await cleanup();
  } catch (error) {
    cleanupError = error;
  }
  if (scenarioError && cleanupError)
    throw new AggregateError([scenarioError, cleanupError], "Exercise and cleanup failed");
  if (scenarioError) throw scenarioError;
  if (cleanupError) throw cleanupError;
  console.log(JSON.stringify({ result: "local_container_pass", imageId: IMAGE_ID, metrics }));
}

await main();
