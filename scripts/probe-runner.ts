// Use only this process's disposable server. No external Host URL or credential is accepted.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export function probeTokens() {
  return { token: randomUUID(), secondaryToken: randomUUID(), readOnlyToken: randomUUID() };
}
export type ProbeRunOptions = {
  absentRevision?: string;
  confirmCheckout?: (allowance: {
    id: string;
    nextAction?: { url?: string } | null;
  }) => Promise<void>;
};

export async function runProbe(
  repo: string,
  backend: string,
  origin: string,
  tokens: ReturnType<typeof probeTokens>,
  profile: "core" | "settlement" = "core",
  options: ProbeRunOptions = {},
) {
  if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin))
    throw new Error("Only an ephemeral IPv4 loopback origin is allowed");
  const source = "5fac681ad4e6090c26222b190bf5064755d4c26b:conformance/v1/";
  const dir = await mkdtemp(join(tmpdir(), "takoserver-core-"));
  try {
    for (const [file, pin] of Object.entries({
      "probe.mjs": "5e437ee48b81d1b64bb351207d54fec35c81af8a8dc4b8337ea5e693c19fea80",
      "requirements.json": "478b42b8d7c026bf3488b937ae35da298ccaa17dd6d9b766e52d2956ce4f73b1",
    })) {
      const content = execFileSync("git", ["-C", repo, "show", source + file]);
      if (createHash("sha256").update(content).digest("hex") !== pin)
        throw new Error("Unexpected probe digest");
      await writeFile(join(dir, file), content, { flag: "wx" });
    }
    const probes = await import(pathToFileURL(join(dir, "probe.mjs")).href);
    const { results, cleanupFailures, requirements, passed, failed, skipped, complete } =
      await (profile === "core" ? probes.runCoreConformance : probes.runSettlementConformance)({
        origin,
        ...tokens,
        allowLocalHttp: true,
        disposable: true,
        corsOrigin: "https://browser.example",
        maxPollDelayMs: 10,
        ...(profile === "settlement"
          ? { absentRevision: options.absentRevision ?? "r-absent-probe" }
          : {}),
        ...(options.confirmCheckout ? { confirmCheckout: options.confirmCheckout } : {}),
      });
    console.log(
      JSON.stringify({
        backend,
        passed,
        failed,
        skipped,
        complete,
        executed: requirements.executed.length,
        executedIds: requirements.executed,
        failedIds: requirements.failed,
        partial: requirements.partial,
        untested: requirements.untested,
        cleanupFailures: cleanupFailures.length,
      }),
    );
    for (const r of results)
      if (r.status !== "pass") {
        const detail =
          String(r.error ?? r.detail)
            .split("\n")[0]
            ?.slice(0, 180) ?? "";
        console.log(
          r.status,
          r.id,
          Object.values(tokens).reduce((s, t) => s.replaceAll(t, "[redacted]"), detail),
        );
      }
    if (!complete) process.exitCode = 1;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
