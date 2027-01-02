import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostKeys } from "../src/core/keys.ts";
import type { Job, Target } from "../src/core/model.ts";
import {
  createArtifactFetcher,
  EDGE_V2_WORKER_FORM,
  edgeV2Forms,
  resolveWorkerCode,
  sha256Hex,
} from "../src/edge-v2/index.ts";
import { createSelfHostWorkerPort } from "../src/edge-v2/selfhost/workerd-worker.ts";
import { createApi } from "../src/http/api.ts";
import { get } from "../src/storage/transaction.ts";
import { memoryStore } from "./memory.ts";

const utf8 = new TextEncoder();
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type File = { path: string; body?: string; moduleType?: unknown };
async function published(files: readonly File[], entrypoint?: unknown) {
  const blobs = new Map<string, Uint8Array>();
  const entries = [];
  for (const { path, body = "", moduleType } of files) {
    const bytes = utf8.encode(body);
    const sha256 = await sha256Hex(bytes);
    const url = `https://artifacts.cloudflare.net/${sha256}/${path}`;
    blobs.set(url, bytes);
    entries.push({ path, url, sha256, ...(moduleType === undefined ? {} : { moduleType }) });
  }
  const manifest = utf8.encode(
    JSON.stringify({ ...(entrypoint === undefined ? {} : { entrypoint }), files: entries }),
  );
  const ref = {
    url: "https://artifacts.cloudflare.net/manifest.json",
    sha256: await sha256Hex(manifest),
  };
  blobs.set(ref.url, manifest);
  const artifacts = createArtifactFetcher({
    checkHost: async () => {},
    fetch: (async (input: string) => {
      const bytes = blobs.get(input);
      return new Response(bytes ? new Uint8Array(bytes) : null, { status: bytes ? 200 : 404 });
    }) as unknown as typeof fetch,
  });
  return { ref, artifacts };
}
const code = async (files: readonly File[], entrypoint?: unknown) => {
  const { ref, artifacts } = await published(files, entrypoint);
  return resolveWorkerCode(await artifacts.fetchManifest(ref));
};
const main = { path: "index.js", body: "export default {}" };

test("an artifact can be taken file by file without keeping its bytes", async () => {
  const { ref, artifacts } = await published([
    { path: "index.html", body: "home" },
    { path: "app.css", body: "style" },
  ]);
  const taken: string[] = [];
  const manifest = await artifacts.fetchManifest(ref, async (file) => {
    taken.push(`${file.path}=${new TextDecoder().decode(file.bytes)}`);
  });
  expect(taken.sort()).toEqual(["app.css=style", "index.html=home"]);
  expect(manifest.files.map((file) => [file.path, file.bytes.byteLength])).toEqual([
    ["index.html", 0],
    ["app.css", 0],
  ]);
  const refused = artifacts.fetchManifest(ref, async () => {
    throw new Error("storage is full");
  });
  await expect(refused).rejects.toThrow("storage is full");
});

describe("Worker code manifest", () => {
  test("keeps each declared module type and infers only the specified extensions", async () => {
    const { entrypoint, modules } = await code(
      [
        main,
        { path: "a.mjs" },
        { path: "b.wasm" },
        { path: "c.json" },
        { path: "schema.sql", moduleType: "text" },
        { path: "table.json", moduleType: "data" },
        { path: "notes.js", moduleType: "text" },
      ],
      "index.js",
    );
    expect(entrypoint).toBe("index.js");
    expect(modules.map((module) => [module.path, module.moduleType])).toEqual([
      ["index.js", "esm"],
      ["a.mjs", "esm"],
      ["b.wasm", "wasm"],
      ["c.json", "json"],
      ["schema.sql", "text"],
      ["table.json", "data"],
      ["notes.js", "text"],
    ]);
  });

  test("refuses unsupported modules and entrypoints as an invalid bundle", async () => {
    const refused: [readonly File[], unknown?][] = [
      [[main, { path: "schema.sql" }], "index.js"],
      [[main, { path: "noextension" }], "index.js"],
      [[main, { path: "constructor.constructor" }], "index.js"],
      [[main, { path: "old.js", moduleType: "cjs" }], "index.js"],
      [[main, { path: "old.js", moduleType: 1 }], "index.js"],
      [[main]],
      [[main], "missing.js"],
      [[main], "../index.js"],
      [[main], 7],
      [[main, { path: "data.js", moduleType: "data" }], "data.js"],
      [[main, { path: "data.json" }], "data.json"],
      [[main, { path: "main.ts", moduleType: "esm" }], "main.ts"],
    ];
    for (const [files, entrypoint] of refused)
      await expect(code(files, entrypoint)).rejects.toMatchObject({
        code: "invalid_bundle",
        effect: "none",
      });
  });

  test("self-host gives workerd each module in its declared type", async () => {
    const dir = mkdtempSync(join(tmpdir(), "takoserver-worker-code-"));
    dirs.push(dir);
    const worker = createSelfHostWorkerPort({
      rootDir: dir,
      allowTestHandlers: true,
      resolveActorClass: () => "Room",
    });
    const deploy = async (resourceUid: string, files: readonly File[]) => {
      const { ref, artifacts } = await published(files, "index.js");
      worker.registerHandler("org", resourceUid, () => new Response("ok"));
      const job: Job = {
        organization: "org",
        operationId: "op_1",
        resourceUid,
        generation: 1,
        form: EDGE_V2_WORKER_FORM,
        action: "create",
        spec: {
          compatibilityDate: "2026-12-22",
          code: { manifest: ref },
          bindings: { actors: { ROOM: { resourceUid: `${resourceUid}_actor` } } },
        },
      };
      await worker.deploy({ job, inputs: {}, artifacts, now: Date.now });
    };
    await deploy("typed", [
      { path: "index.js", body: "export class Room {} export default {}" },
      { path: "schema.sql", moduleType: "text" },
      { path: "table.bin", moduleType: "data" },
      { path: "config.json" },
    ]);
    const config = worker.capnpConfig("org", "typed") ?? "";
    expect(config).toContain('(name = "index.js", esModule = embed "index.js")');
    expect(config).toContain('(name = "schema.sql", text = embed "schema.sql")');
    expect(config).toContain('(name = "table.bin", data = embed "table.bin")');
    expect(config).toContain('(name = "config.json", json = embed "config.json")');
    await deploy("constant", [
      { path: "index.js", body: "class A {}\nexport const Other = 1, Room = A; export default {}" },
    ]);
    await expect(
      deploy("absent", [
        { path: "index.js", body: "export default {}" },
        { path: "text.txt", moduleType: "text", body: "export class Room {}" },
      ]),
    ).rejects.toMatchObject({ code: "actor_class_not_exported", effect: "none" });
  });
});

test("the largest specified vars and private inputs fit in one request", async () => {
  const baseUrl = "https://host.example.test/v1";
  let received: { spec: Job["spec"]; inputs: Readonly<Record<string, string>> | undefined } | null =
    null;
  const target: Target = {
    async execute(job, inputs) {
      received = { spec: job.spec, inputs };
      return {
        status: "succeeded",
        observation: { observed: {}, output: {}, observedAt: new Date().toISOString() },
      };
    },
    reconcile: async () => ({ status: "unknown" }),
    fence: async () => ({ status: "failed", effect: "unknown", fenced: true }),
    observe: async () => ({ observed: {}, output: {}, observedAt: new Date().toISOString() }),
  };
  const api = createApi({
    baseUrl,
    store: memoryStore(),
    domainReservations: memoryStore(),
    keys: await HostKeys.fromBytes(new Uint8Array(32).fill(7), new Uint8Array(32).fill(8)),
    forms: edgeV2Forms(),
    capacity: 10,
    authenticate: async () => ({ organization: "org", actor: "owner", sessionId: null }),
    authorize: function* () {
      yield* get("test", "noop");
      return { write: true, billing: false };
    },
    target,
  });
  const named = (prefix: string, count: number, bytes: number) =>
    Object.fromEntries(
      Array.from({ length: count }, (_, i) => [`${prefix}${100 + i}`, "v".repeat(bytes)]),
    );
  const vars = named("VAR_", 128, 5_120);
  const privateInputs = named("SECRET_", 64, 32_768);
  const post = (body: unknown, key: string) =>
    api.fetch(
      new Request(`${baseUrl}/resources`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": key },
        body: JSON.stringify(body),
      }),
    );
  const body = {
    form: EDGE_V2_WORKER_FORM,
    name: "largest",
    spec: {
      compatibilityDate: "2026-12-22",
      code: {
        manifest: { url: "https://artifacts.cloudflare.net/m.json", sha256: "a".repeat(64) },
      },
      vars,
      requiredSecrets: Object.keys(privateInputs).sort(),
    },
    privateInputs,
  };
  const accepted = await post(body, "largest-valid-request");
  expect(accepted.status).toBe(202);
  const operation = (await accepted.json()) as { id: string };
  expect((await api.host.dispatch("org", operation.id, target))?.status).toBe("succeeded");
  expect(received).toMatchObject({ spec: { vars }, inputs: privateInputs });
  const oversized = await post({ ...body, padding: "x".repeat(2_000_000) }, "oversized-request-1");
  expect(oversized.status).toBe(413);
});
