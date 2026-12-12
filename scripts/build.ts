import { readFile } from "node:fs/promises";

const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
for (const [entry, target] of [
  ["src/index.ts", "browser"],
  ["src/selfhost.ts", "bun"],
  ["src/sqlite/native.ts", "node"],
  ["src/sqlite/target.ts", "node"],
  ["src/edge/index.ts", "browser"],
  ["src/edge/actor-runtime.ts", "node"],
  ["src/edge/actor-service.ts", "node"],
  ["src/edge/files.ts", "bun"],
  ["tests/durable-worker.ts", "browser"],
  ["tests/probe-worker.ts", "browser"],
] as const) {
  const build = await Bun.build({
    entrypoints: [entry],
    target,
    external: target === "bun" ? Object.keys(pkg.dependencies) : ["cloudflare:workers"],
  });
  if (!build.success || !build.outputs.length || build.outputs.some((output) => output.size === 0))
    throw new AggregateError(build.logs, "Build failed for " + entry);
  console.log(
    "built",
    entry,
    target,
    build.outputs.reduce((n, o) => n + o.size, 0),
    "bytes",
  );
}
