import type { Store } from "../src/index.ts";
import { memoryStore } from "../tests/memory.ts";
import { probeApi } from "../tests/probe-api.ts";
import { confirmProbeCheckout, probeProfile } from "../tests/probe-profile.ts";
import { withPostgres } from "./postgres-test.ts";
import { probeTokens, runProbe } from "./probe-runner.ts";

const [repo, backend, profile = "core"] = process.argv.slice(2);
if (
  (profile !== "core" && profile !== "settlement") ||
  !repo ||
  !backend ||
  !["memory", "postgres"].includes(backend)
)
  throw new Error("Expected a local Takoform checkout path followed by memory or postgres");
async function run(store: Store) {
  const tokens = probeTokens();
  const domain = probeProfile().domain;
  let fetchApi: Awaited<ReturnType<typeof probeApi>> | undefined;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => (fetchApi ? fetchApi(request) : new Response(null, { status: 503 })),
  });
  try {
    const origin = server.url.origin;
    fetchApi = await probeApi(origin, store, tokens, store, profile === "settlement");
    await runProbe(
      repo as string,
      backend as string,
      origin,
      tokens,
      profile === "settlement" ? "settlement" : "core",
      {
        absentRevision: "r-absent-probe",
        confirmCheckout: (allowance) => confirmProbeCheckout(domain, store, allowance),
      },
    );
  } finally {
    await server.stop(true);
  }
}
if (backend === "memory") await run(memoryStore());
else await withPostgres(run);
