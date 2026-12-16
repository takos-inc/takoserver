// This qualification needs Linux, a C compiler and sqlite3ext.h. It is
// separate from the portable Node gate. Fail if the selected engine cannot
// load or run the extension, and remove the private build on every exit.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";

const root = await mkdtemp(join(tmpdir(), "sqlite-execution-"));
const run = async (args: string[]) => {
  const child = Bun.spawn(args, { stdout: "inherit", stderr: "inherit" });
  if ((await child.exited) !== 0) throw new Error("SQLite execution qualification failed");
};
try {
  const outfile = join(root, "tests.mjs");
  await run([
    "cc",
    "-std=c11",
    "-O2",
    "-shared",
    "-fPIC",
    "-Wall",
    "-Wextra",
    "-Werror",
    "-pedantic",
    "src/sqlite/execution-budget.c",
    "-o",
    join(root, "execution-budget.so"),
  ]);
  await build({
    entryPoints: ["tests/sqlite-execution-budget.ts"],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node26",
    sourcemap: "inline",
  });
  await run(["node", "--enable-source-maps", "--test", outfile]);
} finally {
  await rm(root, { recursive: true, force: true });
}
