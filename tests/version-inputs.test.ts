import { expect, test } from "bun:test";
import { HostKeys, type Operation } from "../src/index.ts";
import type { RecordState } from "../src/core/records.ts";
import { get, put } from "../src/storage/transaction.ts";
import type { Document } from "../src/core/json.ts";
import { createApplicationCatalog, versionInputVault, type FetchPlan } from "../src/edge/index.ts";
import { WORKER_VERSION_FORM } from "../src/edge/static-forms.ts";
import {
  applicationFixture,
  compiler,
  ref,
  organization,
  principal,
} from "./application-fixture.ts";
import { memoryStore } from "./memory.ts";

const vars = { SECOND: "synthetic-opaque-0209", FIRST: "synthetic-needle-0108" };
const invalid = { status: 422, code: "invalid-spec" };
const id = () => crypto.randomUUID();
const key = () =>
  HostKeys.fromBytes(
    crypto.getRandomValues(new Uint8Array(32)),
    crypto.getRandomValues(new Uint8Array(32)),
  );
function op(result: { status: 204 } | { status: 200 | 202; body: Operation }) {
  if (result.status === 204) throw new Error("Expected a reconciliation operation");
  return result.body;
}
async function fixture(temporaryInputSeconds?: number) {
  const storage = memoryStore();
  const keys = await key();
  const vault = versionInputVault(storage, keys);
  const prepared: FetchPlan[] = [];
  let retires = 0,
    complete = false,
    inspections = 0;
  const f = await applicationFixture(
    () => ({
      async prepared(plan) {
        prepared.push(structuredClone(plan));
        return compiler(plan);
      },
      lifecycle: {
        inputs: vault,
        async inspect(plan) {
          inspections++;
          return compiler(plan);
        },
        async retire(plan) {
          expect(prepared[0]?.fingerprint).toBe(plan.fingerprint);
          retires++;
          return complete;
        },
      },
    }),
    { sensitive: true, temporaryInputSeconds, operationTimeoutSeconds: 60 },
  );
  const worker = await f.newWorker();
  const spec = {
    worker: ref(worker),
    bundle: ref(f.module),
    handlers: ["fetch"],
    requiredSensitiveVars: ["SECOND", "FIRST"],
  };
  const create = (
    privateInputs?: Record<string, string>,
    version: Document = spec,
    requestId = id(),
    name = id(),
  ) =>
    f.host.mutate(principal, requestId, {
      action: "create",
      body: {
        form: WORKER_VERSION_FORM,
        name,
        spec: version,
        ...(privateInputs === undefined ? {} : { privateInputs }),
      },
    });
  const update = (
    uid: string,
    generation: number,
    privateInputs?: Record<string, string>,
    version: Document = spec,
    force = false,
  ) =>
    f.host.mutate(principal, id(), {
      action: "update",
      uid,
      generation,
      body: { spec: version, ...(privateInputs === undefined ? {} : { privateInputs }), force },
    });
  return {
    ...f,
    vault,
    spec,
    create,
    update,
    prepared,
    worker,
    storage,
    keys,
    counts: () => ({ retires, inspections }),
    finish: () => {
      complete = true;
    },
  };
}

test("WorkerVersion enforces exact declared names, scalar/byte limits, and uniqueness across the full execution environment", async () => {
  const f = await fixture();
  const rejectedInputs: Array<Record<string, string> | undefined> = [
    undefined,
    {},
    { FIRST: vars.FIRST },
    { ...vars, EXTRA: "x" },
    { ...vars, FIRST: "" },
    { ...vars, FIRST: "bad\0value" },
    { ...vars, FIRST: "x".repeat(16385) },
    { ...vars, FIRST: "🦑".repeat(16384) },
  ];
  for (const inputs of rejectedInputs)
    await expect(f.create(inputs)).rejects.toMatchObject(invalid);
  for (const version of [
    { ...f.spec, vars: { FIRST: true } },
    { ...f.spec, kvBindings: [{ name: "FIRST", resource: ref("missing") }] },
    { ...f.spec, requiredSensitiveVars: ["SECOND", "FIRST", "FIRST"] },
    { ...f.spec, requiredSensitiveVars: ["second", "FIRST"] },
    {
      worker: f.spec.worker,
      handlers: [],
      assets: { bundle: ref(f.assets), runWorkerFirst: false, notFoundHandling: "none" },
    },
  ])
    await expect(f.create(vars, version)).rejects.toMatchObject(invalid);
  expect(f.prepared).toHaveLength(0);
  const version = { ...f.spec, requiredSensitiveVars: ["FIRST"] };
  const exact = await f.create({ FIRST: "🦑".repeat(16384) }, version);
  await f.settle(op(exact));
  expect(f.prepared).toHaveLength(1);
  expect(
    createApplicationCatalog().find((form) => form.form === WORKER_VERSION_FORM)?.privateInputs,
  ).toBe(false);
});

test("only an exact key/value replay can repair an expired Version, and no comparison material reaches public records", async () => {
  const f = await fixture(1);
  const requestId = id(),
    name = id();
  const first = op(await f.create(vars, f.spec, requestId, name));
  const uid = first.resourceUid;
  expect(op(await f.create(vars, f.spec, requestId, name)).id).toBe(first.id);
  await expect(
    f.create({ ...vars, FIRST: "changed" }, f.spec, requestId, name),
  ).rejects.toMatchObject({ status: 409, code: "idempotency-conflict" });
  f.advance(1001);
  expect((await f.dispatch(first))?.error?.code).toBe("private_inputs_expired");
  expect(f.prepared).toHaveLength(0);
  await expect(f.update(uid, 1)).rejects.toMatchObject(invalid);
  await expect(f.update(uid, 1, { ...vars, FIRST: "different" })).rejects.toMatchObject(invalid);
  const next = op(
    await f.update(
      uid,
      1,
      { FIRST: vars.FIRST, SECOND: vars.SECOND },
      { ...f.spec, requiredSensitiveVars: ["FIRST", "SECOND"] },
    ),
  );
  await f.settle(next);
  expect((await f.update(uid, 2)).status).toBe(204);
  await expect(f.update(uid, 2, { ...vars, FIRST: "different" })).rejects.toMatchObject(invalid);
  await f.settle(op(await f.update(uid, 2, vars)));
  await f.settle(op(await f.update(uid, 3, undefined, f.spec, true)));
  const version = await f.host.read(principal, uid, f.target);
  expect(version.observed.ready).toBe(true);
  expect(version.spec.requiredSensitiveVars).toEqual(["FIRST", "SECOND"]);
  const serialized = JSON.stringify([
    version,
    await f.host.operation(principal, next.id),
    f.prepared,
  ]);
  expect(serialized).not.toContain(vars.FIRST);
  expect(serialized).not.toContain("privateCommitment");
  const state = await f.management.transact(organization, () =>
    get<{ privateCommitment: string }>("resource", uid),
  );
  expect(state?.privateCommitment).toBeTruthy();
  expect(serialized).not.toContain(state!.privateCommitment);
  expect(JSON.stringify(state)).not.toContain(vars.SECOND);
  const current = versionInputVault(f.storage, f.keys);
  const plan = f.prepared[0]!;
  expect(await current.open(plan, async () => true)).toEqual(vars);
  await expect(
    current.open({ ...plan, organization: "foreign" }, async () => true),
  ).rejects.toThrow();
  let checks = 0;
  await expect(current.open(plan, async () => ++checks === 1)).rejects.toThrow();
  await expect(current.seal(plan, { ...vars, SECOND: "different" })).rejects.toThrow();
  expect(await versionInputVault(f.storage, await key()).ready(plan)).toBe(false);
});

test("the deployment and refresh inspect stored evidence and never recompile or regenerate a missing execution snapshot", async () => {
  const f = await fixture();
  const uid = await f.settle(op(await f.create(vars)));
  const plan = f.prepared[0]!;
  const deployment = await f.deploy(f.worker, uid);
  expect(f.counts().inspections).toBe(1);
  expect((await f.host.read(principal, uid, f.target)).observed.ready).toBe(true);
  expect(f.prepared).toHaveLength(1);
  const bucket = "worker-version-private-v1";
  const stored = await f.storage.transact(organization, () => get<Document>(bucket, uid));
  expect(JSON.stringify(stored)).not.toContain(vars.FIRST);
  await f.storage.transact(organization, () =>
    put(bucket, uid, { ...stored, comparison: "corrupt" }),
  );
  expect(await f.vault.ready(plan)).toBe(false);
  expect((await f.host.read(principal, uid, f.target)).observed.ready).toBe(false);
  expect(f.prepared).toHaveLength(1);
  await expect(f.remove(uid)).rejects.toMatchObject({ status: 409 });
  await f.remove(deployment);
});

test("Version DELETE retains sealed values through uncertain retirement and removes them only after proof", async () => {
  const f = await fixture();
  const uid = await f.settle(op(await f.create(vars)));
  const plan = f.prepared[0]!;
  const deletion = op(
    await f.host.mutate(principal, id(), { action: "delete", uid, generation: 1 }),
  );
  expect((await f.dispatch(deletion))?.status).toBe("pending");
  expect(await f.vault.ready(plan)).toBe(true);
  f.advance(60_001);
  expect((await f.dispatch(deletion))?.status).toBe("pending");
  f.finish();
  expect(await f.settle(deletion)).toBe(uid);
  expect(f.counts().retires).toBe(3);
  expect(await f.vault.ready(plan)).toBe(false);
  await expect(f.vault.seal(plan, vars)).rejects.toThrow();
  await expect(f.host.read(principal, uid)).rejects.toMatchObject({ status: 404 });
});

test("explicit empty inputs trigger reconciliation for a secret-free Version only on a capable Host", async () => {
  const f = await fixture();
  const spec = { ...f.spec, requiredSensitiveVars: [] };
  const uid = await f.settle(op(await f.create({}, spec)));
  expect((await f.update(uid, 1, undefined, spec)).status).toBe(204);
  expect(await f.settle(op(await f.update(uid, 1, {}, spec)))).toBe(uid);
});

test("missing or unreadable staged inputs fail locally, while lost retained secrets invalidate readiness", async () => {
  for (const remove of [true, false]) {
    const f = await fixture();
    const initial = op(await f.create(vars));
    const uid = initial.resourceUid;
    async function corruptStaging() {
      await f.management.transact(organization, function* () {
        const state = yield* get<RecordState>("resource", uid);
        if (!state?.staged || !("values" in state.staged)) throw new Error("Missing staged input");
        if (remove) state.staged = null;
        else state.staged.values[0]!.data = "!";
        yield* put("resource", uid, state);
      });
    }
    await corruptStaging();
    expect(await f.dispatch(initial)).toMatchObject({
      status: "failed",
      effect: "none",
      error: { code: "private_inputs_expired" },
    });
    expect(f.prepared).toHaveLength(0);
    await expect(f.update(uid, 1)).rejects.toMatchObject(invalid);
    await f.settle(op(await f.update(uid, 1, vars)));
    expect(f.prepared).toHaveLength(1);
    const forced = op(await f.update(uid, 2, undefined, f.spec, true));
    await corruptStaging();
    expect(await f.dispatch(forced)).toMatchObject({
      status: "failed",
      effect: "none",
      error: { code: "secret_unavailable" },
    });
    expect(f.prepared).toHaveLength(1);
    const state = await f.host.read(principal, uid);
    expect(state.observed.ready).toBe(false);
    expect(state.confirmed?.generation).toBe(2);
    await expect(f.update(uid, 3, { ...vars, FIRST: "wrong" })).rejects.toMatchObject(invalid);
    await f.settle(op(await f.update(uid, 3, vars)));
    expect((await f.host.read(principal, uid)).observed.ready).toBe(true);
  }
});
