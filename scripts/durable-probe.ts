import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { probeTokens, runProbe } from "./probe-runner.ts";

const [repo, profileArg = "core", ...extra] = process.argv.slice(2);
if (!repo || extra.length > 0 || !["core", "settlement"].includes(profileArg)) {
  throw new Error(
    "Expected a local Takoform checkout path and optional core or settlement profile",
  );
}
const profile = profileArg as "core" | "settlement";

const temporary = await mkdtemp(join(tmpdir(), "takoserver-durable-probe-"));
const workerPath = join(temporary, "probe-worker.mjs");
const tokens = probeTokens();
const confirmSecret = randomUUID();
let runtime: Miniflare | undefined;

try {
  await build({
    entryPoints: [resolve("tests/probe-worker.ts")],
    outfile: workerPath,
    bundle: true,
    platform: "browser",
    format: "esm",
    target: "es2022",
    external: ["cloudflare:workers"],
  });

  runtime = new Miniflare(
    convertV4MiniflareOptions({
      rootPath: temporary,
      host: "127.0.0.1",
      port: 0,
      scriptPath: workerPath,
      modules: true,
      name: "takoserver-durable-core-probe",
      compatibilityDate: "2026-12-08",
      unsafeDirectSockets: [{ host: "127.0.0.1", port: 0 }],
      durableObjects: { API: { className: "OrganizationProbe", useSQLite: true } },
      bindings: {
        token: tokens.token,
        secondaryToken: tokens.secondaryToken,
        readOnlyToken: tokens.readOnlyToken,
        profile,
        confirmSecret,
      },
      resourcePersistencePath: join(temporary, "state"),
      logRequests: false,
    }),
  );
  await runtime.ready;
  const origin = (await runtime.unsafeGetDirectURL()).origin;
  const activeRuntime = runtime;
  const confirmCheckout = async (allowance: {
    id: string;
    nextAction?: { url?: string } | null;
  }) => {
    const ns = await activeRuntime.getDurableObjectNamespace("API");
    for (const organization of ["primary", "secondary"]) {
      const response = await ns
        .get(ns.idFromName(organization))
        .fetch("https://probe.internal/confirm", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Probe-Confirm-Secret": confirmSecret,
          },
          body: JSON.stringify({ organization, allowance }),
        });
      if (response.status === 200) return;
      if (response.status !== 404) {
        throw new Error(`Durable probe checkout confirmation failed: ${response.status}`);
      }
    }
    throw new Error(`Pending checkout not found for allowance ${allowance.id}`);
  };

  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      runProbe(resolve(repo), "durable", origin, tokens, profile, {
        absentRevision: "r-absent-probe",
        confirmCheckout,
      }),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error("Durable Core probe exceeded 180 seconds")),
          180_000,
        );
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
} finally {
  try {
    if (runtime) await runtime.dispose();
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
