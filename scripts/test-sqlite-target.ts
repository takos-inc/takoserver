import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";

// Core uses TypeScript parameter properties. Run the complete Host and target
// in Node, with node:sqlite external and no TypeScript loader in the service.
const root = await mkdtemp(join(tmpdir(), "ts-next-sqlite-runner-"));
try {
  const suites = ["sqlite-target", "fetch-sqlite", "actor-runtime"];
  const selected = process.argv[2] ? suites.filter((s) => s === process.argv[2]) : suites;
  if (!selected.length) throw new Error("Unknown SQLite test suite");
  if (selected.includes("sqlite-target"))
    await build({
      entryPoints: ["tests/sqlite-interrupt.ts"],
      bundle: true,
      outfile: join(root, "interrupt.mjs"),
      format: "esm",
      platform: "node",
      target: "node26",
    });
  for (const suite of selected) {
    const outfile = join(root, suite + ".mjs");
    await build({
      entryPoints: ["tests/" + suite + ".ts"],
      bundle: true,
      outfile,
      format: "esm",
      platform: "node",
      target: "node26",
      sourcemap: "inline",
    });
    const child = Bun.spawn(["node", "--enable-source-maps", "--test", outfile], {
      stdout: "inherit",
      stderr: "inherit",
    });
    if ((await child.exited) !== 0) throw new Error("SQLite target tests failed");
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
