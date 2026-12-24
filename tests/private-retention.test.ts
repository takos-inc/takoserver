import { describe, expect, test } from "bun:test";
import { Host } from "../src/core/host.ts";
import { HostKeys, type Sealed } from "../src/core/keys.ts";
import type { Form, Mutation, Operation, Result, Target } from "../src/core/model.ts";
import { invalidSpec } from "../src/core/problem.ts";
import { get, put } from "../src/storage/transaction.ts";
import { memoryStore } from "./memory.ts";

const formUrl = "https://fixtures.example/private-retention/1.0.0/";
const allowedNames = new Set(["alpha", "beta", "gamma"]);
const valueA = "synthetic-alpha-only-45";
const valueB = "synthetic-beta-only-67";
const valueC = "synthetic-gamma-only-89";
type Stored = { secrets: Sealed | null; staged: Sealed | null };

function operation(result: Result): Operation {
  if (result.status === 204) throw new Error("Expected operation");
  return result.body;
}
const spec = (revision: number, keep: string[]) => ({ revision, keep });
const create = (privateInputs: Record<string, string>): Mutation => ({
  action: "create",
  body: {
    form: formUrl,
    name: "synthetic-private",
    spec: spec(1, Object.keys(privateInputs)),
    privateInputs,
  },
});
const update = (
  uid: string,
  generation: number,
  revision: number,
  keep: string[],
  privateInputs?: Record<string, string>,
): Mutation => ({
  action: "update",
  uid,
  generation,
  body: { spec: spec(revision, keep), ...(privateInputs === undefined ? {} : { privateInputs }) },
});
const key = (suffix: string) => `private-retention-${suffix}-0000001`;

async function fixture(temporaryInputSeconds?: number) {
  const store = memoryStore();
  const keys = await HostKeys.fromBytes(new Uint8Array(32).fill(31), new Uint8Array(32).fill(32));
  const principal = { organization: "synthetic-org", actor: "test", sessionId: null };
  let now = 1_000;
  let failNext = false;
  const deliveries: Record<string, string>[] = [];
  const validated: Record<string, string>[] = [];
  const form: Form = {
    form: formUrl,
    listed: true,
    update: true,
    privateInputs: true,
    interfaces: [],
    validate(input, names, _prior, present) {
      if (
        Object.keys(input).sort().join(",") !== "keep,revision" ||
        !Number.isSafeInteger(input.revision) ||
        !Array.isArray(input.keep) ||
        input.keep.some((name) => typeof name !== "string" || !allowedNames.has(name)) ||
        names.some((name) => !allowedNames.has(name))
      )
        invalidSpec();
      return {
        spec: input,
        references: [],
        ...(present ? {} : { retainedPrivateNames: input.keep as string[] }),
      };
    },
    validatePrivateInputs(_input, values) {
      validated.push({ ...values });
      if (
        Object.entries(values).some(
          ([name, value]) => !allowedNames.has(name) || !/^synthetic-[a-z-]+-[0-9]+$/.test(value),
        )
      )
        invalidSpec();
    },
  };
  const target: Target = {
    async execute(_job, inputs) {
      deliveries.push({ ...inputs });
      if (failNext) {
        failNext = false;
        return { status: "failed", effect: "none", fenced: true };
      }
      return {
        status: "succeeded",
        observation: {
          observed: { ready: true },
          output: { ready: true },
          observedAt: new Date(now).toISOString(),
        },
      };
    },
    async reconcile() {
      return { status: "unknown" };
    },
    async observe() {
      throw new Error("unused");
    },
  };
  const host = new Host({
    store,
    keys,
    forms: [form],
    capacity: 10,
    temporaryInputSeconds,
    clock: () => now,
    authorize: function* () {
      yield* get("test", "noop");
      return { write: true, billing: false };
    },
  });
  const stored = (uid: string) =>
    store.transact(principal.organization, () => get<Stored>("resource", uid));
  const settle = (op: Operation) => host.dispatch(principal.organization, op.id, target);
  return {
    host,
    keys,
    store,
    principal,
    deliveries,
    validated,
    stored,
    settle,
    target,
    advance(ms: number) {
      now += ms;
    },
    fail() {
      failNext = true;
    },
  };
}

describe("private input subset retention", () => {
  test("explicit map is validated and omitted subset retains only selected ciphertext", async () => {
    const f = await fixture();
    const first = operation(
      await f.host.mutate(f.principal, key("create"), create({ alpha: valueA, beta: valueB })),
    );
    const uid = first.resourceUid;
    const initial = await f.stored(uid);
    expect(initial?.staged?.names).toEqual(["alpha", "beta"]);
    expect(JSON.stringify(initial)).not.toContain(valueA);
    expect(JSON.stringify(initial)).not.toContain(valueB);
    await f.settle(first);
    expect(f.deliveries).toEqual([{ alpha: valueA, beta: valueB }]);
    const before = await f.stored(uid);
    const narrowRequest = update(uid, 1, 2, ["alpha"]);
    const narrowed = operation(await f.host.mutate(f.principal, key("narrow"), narrowRequest));
    expect(operation(await f.host.mutate(f.principal, key("narrow"), narrowRequest)).id).toBe(
      narrowed.id,
    );
    const staged = await f.stored(uid);
    expect(staged?.staged?.names).toEqual(["alpha"]);
    await f.settle(narrowed);
    expect(await f.host.mutate(f.principal, key("narrow"), narrowRequest)).toMatchObject({
      status: 200,
      body: { id: narrowed.id },
    });
    expect(f.deliveries.at(-1)).toEqual({ alpha: valueA });
    const committed = await f.stored(uid);
    expect(committed?.secrets?.names).toEqual(["alpha"]);
    if (!before?.secrets || !("values" in before.secrets)) throw new Error("Missing member seal");
    const betaCipher = before.secrets.values[1]?.data;
    if (!betaCipher) throw new Error("Missing beta cipher");
    expect(JSON.stringify(committed)).not.toContain(betaCipher);
    expect(await f.keys.open(f.principal.organization, uid, committed?.secrets as Sealed)).toEqual({
      alpha: valueA,
    });
    await expect(
      f.host.mutate(f.principal, key("narrow-widen"), update(uid, 2, 3, ["beta"])),
    ).rejects.toMatchObject({ status: 422, code: "invalid-spec" });
    expect(JSON.stringify(await f.host.read(f.principal, uid))).not.toContain(valueA);
    expect(JSON.stringify(await f.host.operation(f.principal, narrowed.id))).not.toContain(valueA);
    expect(JSON.stringify(await f.host.resources(f.principal, {}, null, 10))).not.toContain(valueA);
    expect(JSON.stringify(await f.host.operations(f.principal, {}, null, 10))).not.toContain(
      valueA,
    );
    expect(f.validated).toEqual([{ alpha: valueA, beta: valueB }]);
  });

  test("explicit replacement, explicit empty, omitted empty, and replay stay distinct", async () => {
    const f = await fixture();
    const first = operation(
      await f.host.mutate(f.principal, key("create"), create({ alpha: valueA })),
    );
    await f.settle(first);
    const uid = first.resourceUid;
    const replacement = operation(
      await f.host.mutate(
        f.principal,
        key("replace"),
        update(uid, 1, 2, ["gamma"], { gamma: valueC }),
      ),
    );
    await f.settle(replacement);
    expect(f.deliveries.at(-1)).toEqual({ gamma: valueC });
    await expect(
      f.host.mutate(
        f.principal,
        key("bad-value"),
        update(uid, 2, 3, ["alpha"], { alpha: "not-allowed" }),
      ),
    ).rejects.toMatchObject({ status: 422, code: "invalid-spec" });
    await expect(
      f.host.mutate(
        f.principal,
        key("bad-name"),
        update(uid, 2, 3, ["alpha"], { unknown: valueA }),
      ),
    ).rejects.toMatchObject({ status: 422, code: "invalid-spec" });
    const clear = update(uid, 2, 3, [], {});
    const cleared = operation(await f.host.mutate(f.principal, key("clear"), clear));
    expect(operation(await f.host.mutate(f.principal, key("clear"), clear)).id).toBe(cleared.id);
    await expect(
      f.host.mutate(f.principal, key("clear"), update(uid, 2, 3, [])),
    ).rejects.toMatchObject({ status: 409, code: "idempotency-conflict" });
    await f.settle(cleared);
    expect(f.deliveries.at(-1)).toEqual({});
    const omitted = operation(
      await f.host.mutate(f.principal, key("omit-empty"), update(uid, 3, 4, [])),
    );
    await f.settle(omitted);
    expect((await f.stored(uid))?.secrets).toBeNull();
    await expect(
      f.host.mutate(f.principal, key("widen"), update(uid, 4, 5, ["alpha"])),
    ).rejects.toMatchObject({ status: 422, code: "invalid-spec" });
  });

  test("failed replacement preserves the prior committed map for the next omitted update", async () => {
    const f = await fixture();
    const first = operation(
      await f.host.mutate(f.principal, key("create"), create({ alpha: valueA })),
    );
    await f.settle(first);
    const uid = first.resourceUid;
    f.fail();
    const failed = operation(
      await f.host.mutate(
        f.principal,
        key("failure"),
        update(uid, 1, 2, ["beta"], { beta: valueB }),
      ),
    );
    await f.settle(failed);
    expect(await f.host.operation(f.principal, failed.id)).toMatchObject({
      status: "failed",
      effect: "none",
    });
    expect((await f.stored(uid))?.secrets?.names).toEqual(["alpha"]);
    const retry = operation(
      await f.host.mutate(f.principal, key("retry"), update(uid, 2, 3, ["alpha"])),
    );
    await f.settle(retry);
    expect(f.deliveries.at(-1)).toEqual({ alpha: valueA });
    expect((await f.stored(uid))?.secrets?.names).toEqual(["alpha"]);
  });

  test("sealed members reject organization, UID, name, snapshot, and ciphertext tampering", async () => {
    const f = await fixture();
    const first = operation(
      await f.host.mutate(f.principal, key("create"), create({ alpha: valueA, beta: valueB })),
    );
    const uid = first.resourceUid;
    const sealed = (await f.stored(uid))?.staged;
    if (!sealed || !("values" in sealed)) throw new Error("Missing member seal");
    expect(await f.keys.open(f.principal.organization, uid, sealed)).toEqual({
      alpha: valueA,
      beta: valueB,
    });
    await expect(f.keys.open("different-org", uid, sealed)).rejects.toThrow();
    await expect(
      f.host.read({ ...f.principal, organization: "different-org" }, uid),
    ).rejects.toMatchObject({ status: 404, code: "not-found" });
    await expect(f.keys.open(f.principal.organization, "different-uid", sealed)).rejects.toThrow();
    await expect(
      f.keys.open(f.principal.organization, uid, { ...sealed, names: ["beta", "alpha"] }),
    ).rejects.toThrow();
    await expect(
      f.keys.open(f.principal.organization, uid, { ...sealed, snapshot: crypto.randomUUID() }),
    ).rejects.toThrow();
    const firstCipher = sealed.values[0],
      secondCipher = sealed.values[1];
    if (!firstCipher || !secondCipher) throw new Error("Missing member cipher");
    await expect(
      f.keys.open(f.principal.organization, uid, {
        ...sealed,
        values: [{ ...firstCipher, data: "AA" }, secondCipher],
      }),
    ).rejects.toThrow();
  });

  test("tampered temporary snapshot fails before Host delivery and requires fresh input", async () => {
    const f = await fixture();
    const first = operation(
      await f.host.mutate(f.principal, key("tamper"), create({ alpha: valueA })),
    );
    const state = await f.stored(first.resourceUid);
    if (!state?.staged || !("values" in state.staged)) throw new Error("Missing member seal");
    state.staged = { ...state.staged, snapshot: crypto.randomUUID() };
    await f.store.transact(f.principal.organization, () =>
      put("resource", first.resourceUid, state),
    );
    await f.settle(first);
    expect(f.deliveries).toEqual([]);
    expect(await f.host.operation(f.principal, first.id)).toMatchObject({
      status: "failed",
      reconciling: false,
      effect: "none",
      error: { code: "private_inputs_expired" },
    });
    expect(await f.host.read(f.principal, first.resourceUid)).toMatchObject({
      phase: "error",
      lastError: { code: "private_inputs_expired", effect: "none" },
    });
    expect((await f.stored(first.resourceUid))?.staged).toBeNull();
    expect((await f.stored(first.resourceUid))?.secrets).toBeNull();
    expect(await f.host.pending(f.principal.organization)).toEqual([]);
  });

  test("a lost target reply remains uncertain even if temporary inputs subsequently disappear", async () => {
    const f = await fixture();
    const first = operation(
      await f.host.mutate(f.principal, key("uncertain"), create({ alpha: valueA })),
    );
    await f.host.dispatch(f.principal.organization, first.id, {
      ...f.target,
      async execute(job, inputs) {
        await f.target.execute(job, inputs);
        throw new Error("lost receipt");
      },
    });
    const state = await f.stored(first.resourceUid);
    if (!state) throw new Error("No stored operation");
    await f.store.transact(f.principal.organization, () =>
      put("resource", first.resourceUid, { ...state, staged: null }),
    );
    await f.settle(first);
    expect(f.deliveries).toEqual([{ alpha: valueA }]);
    expect(await f.host.pending(f.principal.organization)).toEqual([first.id]);
    expect(await f.host.operation(f.principal, first.id)).toMatchObject({
      status: "pending",
      reconciling: true,
      effect: "unknown",
    });
  });

  test("delete removes stored private inputs and expiry never delivers or commits them", async () => {
    const f = await fixture();
    const first = operation(
      await f.host.mutate(f.principal, key("create"), create({ alpha: valueA })),
    );
    await f.settle(first);
    const uid = first.resourceUid;
    const deletion = operation(
      await f.host.mutate(f.principal, key("delete"), { action: "delete", uid, generation: 1 }),
    );
    await f.settle(deletion);
    expect(await f.stored(uid)).toBeNull();
    await expect(f.host.read(f.principal, uid)).rejects.toMatchObject({
      status: 404,
      code: "not-found",
    });

    const expiring = await fixture(1);
    const late = operation(
      await expiring.host.mutate(expiring.principal, key("late"), create({ alpha: valueA })),
    );
    expiring.advance(1_001);
    await expiring.settle(late);
    expect(expiring.deliveries).toEqual([]);
    expect(await expiring.host.operation(expiring.principal, late.id)).toMatchObject({
      status: "failed",
      effect: "none",
      error: { code: "private_inputs_expired" },
    });
    expect((await expiring.stored(late.resourceUid))?.secrets).toBeNull();
  });
});
