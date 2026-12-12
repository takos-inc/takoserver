import { expect, test } from "bun:test";
import { Host, HostKeys, type Job, type Operation } from "../src/index.ts";
import { localKvTarget } from "../src/edge/kv-target.ts";
import { EDGE_KV_NAMESPACE_FORM as form, storageForms } from "../src/edge/storage-forms.ts";
import { fetchKvCatalog, fetchCatalog } from "../src/edge/fetch-forms.ts";
import { WORKER_VERSION_FORM } from "../src/edge/static-forms.ts";
import { get, remove, scan } from "../src/storage/transaction.ts";
import { memoryStore } from "./memory.ts";

const owner = { organization: "kv-tenant", actor: "owner", sessionId: null };
const { organization } = owner;

async function fixture() {
  const data = memoryStore();
  const open = () => localKvTarget({ store: data, organization, cleanupRows: 2 });
  const target = open();
  const host = new Host({
    store: memoryStore(),
    keys: await HostKeys.fromBytes(new Uint8Array(32).fill(3), new Uint8Array(32).fill(4)),
    forms: storageForms.filter((f) => f.form === form).map((f) => ({ ...f, listed: true })),
    capacity: 12,
    authorize: function* () {
      yield* get("fixture", "active");
      return { write: true, billing: true };
    },
  });
  async function create(name: string) {
    const result = await host.mutate(owner, crypto.randomUUID(), {
      action: "create",
      body: { form, name, spec: {} },
    });
    if (result.status === 204) throw new Error("Missing creation");
    expect((await host.dispatch(organization, result.body.id, target))?.status).toBe("succeeded");
    return result.body.resourceUid;
  }
  return { host, open, target, data, create };
}

test("KV keeps values on forced checks, rejects a missing namespace without recreation, and records absence", async () => {
  const { host, target, data, create } = await fixture();
  const uid = await create("cache");
  const binding = target.binding(organization, uid, () => {});
  await binding.put("saved", "bytes");
  const check = async (generation: number, force: boolean) => {
    const result = await host.mutate(owner, crypto.randomUUID(), {
      action: "update",
      uid,
      generation,
      body: { spec: {}, force },
    });
    if (result.status === 204) return 204;
    return host.dispatch(organization, result.body.id, target);
  };
  expect(await check(1, false)).toBe(204);
  expect(await check(1, true)).toMatchObject({ status: "succeeded" });
  expect(new TextDecoder().decode((await binding.get("saved"))!)).toBe("bytes");
  await data.transact(organization, () => remove("edge-kv-namespace", uid));
  expect(await check(2, true)).toMatchObject({
    status: "failed",
    effect: "none",
    error: { code: "backend_unavailable" },
  });
  expect(await host.read(owner, uid)).toMatchObject({
    phase: "error",
    confirmed: { generation: 2 },
    observed: { namespaceExists: false },
  });
  expect(await check(3, true)).toMatchObject({ status: "failed", effect: "none" });
  expect((await host.read(owner, uid, target)).observed.namespaceExists).toBe(false);
  await expect(binding.get("saved")).rejects.toMatchObject({ name: "backend_unavailable" });
});

test("KV fences reads and writes during paged deletion, resumes on a new target, and isolates the other namespace", async () => {
  const { host, target, data, create, open } = await fixture();
  const uid = await create("records"),
    otherUid = await create("other");
  let stopped = false;
  const binding = target.binding(organization, uid, (access) => {
    if (stopped && access === "write") throw new Error("writes paused");
  });
  const other = target.binding(organization, otherUid, () => {});
  expect(() => target.binding("other", uid, () => {})).toThrow();
  for (let i = 0; i < 5; i++) await binding.put("k" + i, "hello");
  await other.put("k0", "retained");
  await binding.list({ limit: 1 });
  stopped = true;
  expect(await binding.get("k0")).not.toBeNull();
  await expect(binding.put("new", "x")).rejects.toMatchObject({ name: "backend_unavailable" });
  const result = await host.mutate(owner, crypto.randomUUID(), {
    action: "delete",
    uid,
    generation: 1,
  });
  if (result.status === 204) throw new Error("Missing deletion");
  let status: Operation | undefined = await host.dispatch(organization, result.body.id, target);
  expect(status?.status).toBe("pending");
  stopped = false;
  await expect(binding.put("new", "x")).rejects.toMatchObject({ name: "backend_unavailable" });
  await expect(binding.get("k4")).rejects.toMatchObject({ name: "backend_unavailable" });
  for (let i = 0; i < 16 && status?.status === "pending"; i++)
    status = await host.dispatch(organization, result.body.id, open());
  expect(status?.status).toBe("succeeded");
  expect(
    await data.transact(organization, () => scan("edge-kv-v1:" + uid, "", null, 1)),
  ).toHaveLength(0);
  await expect(host.read(owner, uid)).rejects.toMatchObject({ code: "not-found" });
  expect(new TextDecoder().decode((await other.get("k0"))!)).toBe("retained");
  await expect(binding.put("late", "x")).rejects.toMatchObject({ name: "backend_unavailable" });
  expect(await create("records")).not.toBe(uid);
});

test("KV cannot publish after a fence and replays the same receipt after losing a reply", async () => {
  const { target, open } = await fixture();
  const job: Job = {
    organization,
    resourceUid: "one",
    operationId: "create",
    generation: 1,
    form,
    spec: {},
    action: "create",
  };
  const aborted = await target.fence!(job);
  expect(aborted).toMatchObject({ status: "failed", effect: "none" });
  expect(await target.execute(job, {})).toEqual(aborted);
  const updated: Job = { ...job, action: "update", operationId: "recover", generation: 2 };
  const success = await target.execute(updated, {});
  expect(success.status).toBe("succeeded");
  expect(await open().reconcile(updated)).toEqual(success);
  await expect(target.execute({ ...updated, resourceUid: "two" }, {})).rejects.toThrow();
  await expect(target.execute({ ...updated, organization: "other" }, {})).rejects.toThrow();
});

test("KV binding validation is opt-in, checks exact Form readiness and shares names with vars and SQLite", async () => {
  const { host, create } = await fixture();
  const uid = await create("cache");
  const resource = await host.read(owner, uid);
  const spec = {
    worker: { resourceUid: "w" },
    bundle: { resourceUid: "b" },
    handlers: ["fetch"],
    kvBindings: [{ name: "DATA", resource: { resourceUid: uid } }],
  };
  const formOf = (catalog: typeof fetchCatalog) =>
    catalog.find((f) => f.form === WORKER_VERSION_FORM)!;
  expect(() => formOf(fetchCatalog).validate(spec, [], null)).toThrow();
  expect(fetchKvCatalog.every((f) => !f.listed)).toBe(true);
  const version = formOf(fetchKvCatalog);
  const result = version.validate(spec, [], null);
  const ref = result.references.find((x) => x.uid === uid)!;
  expect(ref.forms).toEqual([form]);
  expect(ref.ready!(resource)).toBe(true);
  expect(
    ref.ready!({ ...resource, observed: { ...resource.observed, namespaceExists: false } }),
  ).toBe(false);
  expect(() => version.validate({ ...spec, vars: { DATA: 1 } }, [], null)).toThrow();
  expect(() => version.validate({ ...spec, sqliteBindings: spec.kvBindings }, [], null)).toThrow();
});

test("a failed KV check cannot replace the last observation with a non-contract result", async () => {
  const { host, create, target } = await fixture();
  const uid = await create("safe");
  const update = await host.mutate(owner, crypto.randomUUID(), {
    action: "update",
    uid,
    generation: 1,
    body: { force: true, spec: {} },
  });
  if (update.status === 204) throw new Error("Missing refresh operation");
  const invalid = {
    status: "failed" as const,
    effect: "none" as const,
    fenced: true as const,
    code: "backend_unavailable" as const,
    observation: {
      observed: { namespaceExists: false, arbitrary: true },
      output: {},
      observedAt: new Date().toISOString(),
    },
  };
  await expect(
    host.dispatch(organization, update.body.id, {
      ...target,
      execute: async () => invalid,
    }),
  ).rejects.toThrow("Unexpected failure observation");
  expect((await host.read(owner, uid)).observed.namespaceExists).toBe(true);
  expect((await host.operation(owner, update.body.id)).status).toBe("pending");
  expect((await host.dispatch(organization, update.body.id, target))?.effect).toBe("none");
  expect((await host.read(owner, uid)).observed.namespaceExists).toBe(true);
});
