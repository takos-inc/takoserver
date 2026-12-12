import { expect, test } from "bun:test";
import { HostKeys } from "../src/index.ts";
import { fetchIdentity, type FetchPlan } from "../src/edge/fetch-plan.ts";
import { validateFetchWorkerVersion } from "../src/edge/version-spec.ts";
import {
  prepareWorkerEnvironment,
  versionInputVault,
  type WorkerBindingFactories,
} from "../src/edge/index.ts";
import { memoryStore } from "./memory.ts";

const ref = (resourceUid: string) => ({ resourceUid });
const binding = (name: string) => [{ name, resource: ref("item-" + name) }];
const spec = validateFetchWorkerVersion(
  {
    worker: ref("worker"),
    bundle: ref("bundle"),
    handlers: ["fetch"],
    vars: { DATA: { items: ["original"] }, NULL: null, constructor: "no-prototype" },
    requiredSensitiveVars: ["FIRST"],
    kvBindings: binding("KV"),
    sqliteBindings: binding("SQL"),
    bucketBindings: binding("FILES"),
    queueProducerBindings: binding("QUEUE"),
    serviceBindings: binding("SERVICE"),
    actorBindings: binding("ACTOR"),
    workflowBindings: binding("WORKFLOW"),
    containerBindings: binding("__proto__"),
  },
  ["FIRST"],
  null,
  { application: true, sensitive: true, container: true, kv: true, bucket: true },
).spec;
const plan: FetchPlan = { ...fetchIdentity("account", "version", spec, "e".repeat(64)), spec };
async function fixture() {
  const keys = await HostKeys.fromBytes(new Uint8Array(32).fill(2), new Uint8Array(32).fill(3));
  const vault = versionInputVault(memoryStore(), keys);
  await vault.seal(plan, { FIRST: "synthetic-private-value" });
  const compiled = prepareWorkerEnvironment(plan, vault);
  const controller = new AbortController();
  let allowed = true;
  const current = async () => allowed;
  const effects: string[] = [];
  const service = {
    authority: "internal-only",
    fetch: async () => new Response("ok"),
    async get() {
      effects.push("get");
      return null;
    },
    async getWithMetadata() {
      return null;
    },
    async put() {
      effects.push("put");
    },
    async delete() {},
    async list() {},
    async head() {},
    async createMultipartUpload() {},
    async uploadPart() {},
    async completeMultipartUpload() {},
    async abortMultipartUpload() {},
    async query() {},
    async execute() {},
    async transaction() {},
    async send() {
      effects.push("send");
    },
    async sendBatch() {},
    async acknowledge() {},
  };
  const workflow = {
    id: "instance",
    internal: true,
    status: async () => "ready",
    sendEvent: async () => {},
    terminate: async () => {},
  };
  const built: string[] = [];
  const resolve = ({
    identity,
    name,
    resourceUid,
  }: {
    identity: unknown;
    name: string;
    resourceUid: string;
  }) => {
    expect(resourceUid).toBe("item-" + name);
    expect(identity).toMatchObject({
      organization: "account",
      versionUid: "version",
      fingerprint: plan.fingerprint,
    });
    built.push(name);
    return service;
  };
  const factories = {
    kvBindings: resolve,
    sqliteBindings: resolve,
    bucketBindings: resolve,
    queueProducerBindings: resolve,
    serviceBindings: resolve,
    containerBindings: resolve,
    actorBindings: () => ({
      idFromName: () => "named",
      newUniqueId: () => "generated",
      get: () => service,
      runAlarm: () => {},
    }),
    workflowBindings: () => ({
      create: async () => workflow,
      get: async () => workflow,
      admin: true,
    }),
  } as unknown as WorkerBindingFactories;
  const open = (ports = factories) => compiled(plan, current, controller.signal, ports);
  return {
    vault,
    controller,
    open,
    compiled,
    factories,
    current,
    built,
    effects,
    stop: () => {
      allowed = false;
    },
  };
}
test("all eight binding families project exact capabilities and fresh data into each invocation", async () => {
  const f = await fixture();
  const env = await f.open();
  expect(Object.getPrototypeOf(env)).toBeNull();
  expect(Object.isFrozen(env)).toBe(true);
  expect(Object.keys(env).sort()).toEqual(
    [
      "__proto__",
      "ACTOR",
      "DATA",
      "FILES",
      "FIRST",
      "KV",
      "NULL",
      "QUEUE",
      "SERVICE",
      "SQL",
      "WORKFLOW",
      "constructor",
    ].sort(),
  );
  expect(env.FIRST).toBe("synthetic-private-value");
  expect(env.NULL).toBeNull();
  expect(Reflect.get(env, "constructor") as unknown).toBe("no-prototype");
  const methods: Record<string, string[]> = {
    KV: ["get", "getWithMetadata", "put", "delete", "list"],
    SQL: ["query", "execute", "transaction"],
    FILES: [
      "head",
      "get",
      "put",
      "delete",
      "list",
      "createMultipartUpload",
      "uploadPart",
      "completeMultipartUpload",
      "abortMultipartUpload",
    ],
    QUEUE: ["send", "sendBatch"],
    SERVICE: ["fetch"],
    ACTOR: ["newUniqueId", "idFromName", "get"],
    WORKFLOW: ["create", "get"],
    ["__proto__"]: ["fetch"],
  };
  for (const [key, names] of Object.entries(methods)) {
    const binding = env[key] as object;
    expect(Object.getPrototypeOf(binding)).toBeNull();
    expect(Object.keys(binding).sort()).toEqual(names.sort());
    expect(Object.isFrozen(binding)).toBe(true);
  }
  (env.DATA as { items: string[] }).items.push("other");
  const next = await f.open();
  expect(next.DATA).toEqual({ items: ["original"] });
  expect(next.KV).not.toBe(env.KV);
  expect(f.built).toHaveLength(12);
});
test("retained stubs and nested handles cannot act after loss of invocation authority", async () => {
  const f = await fixture();
  const env = await f.open();
  const actor = env.ACTOR as {
    idFromName: (s: string) => string;
    get: (s: string) => { fetch: () => Promise<Response> };
  };
  const workflow = env.WORKFLOW as {
    create: () => Promise<{ id: string; status: () => Promise<string> }>;
  };
  expect(actor.idFromName("example")).toBe("named");
  const stub = actor.get("named");
  const instance = await workflow.create();
  expect(Object.keys(stub)).toEqual(["fetch"]);
  expect(Object.keys(instance).sort()).toEqual(["id", "sendEvent", "status", "terminate"]);
  expect(instance.id).toBe("instance");
  expect(await instance.status()).toBe("ready");
  const put = (env.KV as { put: () => Promise<void> }).put;
  await put();
  f.stop();
  await expect(put()).rejects.toMatchObject({ name: "backend_unavailable" });
  await expect(stub.fetch()).rejects.toMatchObject({ name: "backend_unavailable" });
  await expect(instance.status()).rejects.toMatchObject({ name: "backend_unavailable" });
  await expect((env.__proto__ as { fetch: () => Promise<void> }).fetch()).rejects.toMatchObject({
    name: "ContainerError",
    code: "backend_unavailable",
  });
  expect(f.effects).toEqual(["put"]);
  await expect(f.open()).rejects.toThrow("unavailable");
});
test("incomplete resolution, changed Version, aborted preparation and lost snapshots fail closed", async () => {
  const f = await fixture();
  expect(() => prepareWorkerEnvironment(plan)).toThrow("unavailable");
  expect(() => prepareWorkerEnvironment({ ...plan, workerUid: "other" }, f.vault)).toThrow(
    "unavailable",
  );
  await expect(
    f.compiled({ ...plan, organization: "other" }, f.current, f.controller.signal, f.factories),
  ).rejects.toThrow("unavailable");
  expect(f.built).toEqual([]);
  await expect(f.open({ ...f.factories, kvBindings: undefined })).rejects.toThrow("unavailable");
  await expect(
    f.open({ ...f.factories, queueProducerBindings: () => ({}) as never }),
  ).rejects.toThrow("unavailable");
  const env = await f.open();
  await f.vault.retire("account", "version");
  await expect(f.open()).rejects.toThrow("unavailable");
  f.controller.abort();
  await expect((env.QUEUE as { send: () => Promise<void> }).send()).rejects.toMatchObject({
    name: "backend_unavailable",
  });
  expect(() => (env.ACTOR as { get: () => unknown }).get()).toThrow("unavailable");
  expect(f.effects).toEqual([]);
});
