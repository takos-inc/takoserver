import type { Principal } from "../src/core/access.ts";
import { Host, type HostOptions } from "../src/core/host.ts";
import { HostKeys } from "../src/core/keys.ts";
import type { Form, Mutation, Operation, Target, Result } from "../src/core/model.ts";
import { invalidSpec, Problem } from "../src/core/problem.ts";
import { get, put, type Store } from "../src/storage/transaction.ts";

function assert(ok: unknown, description: string): asserts ok {
  if (!ok) throw new Error(description);
}
export const form: Form = {
  form: "https://fixtures.example/record/1.0.0/",
  interfaces: [],
  update: true,
  privateInputs: true,
  listed: true,
  validate(spec, names) {
    if (
      Object.keys(spec).some((k) => !["value", "parent"].includes(k)) ||
      typeof spec.value !== "string" ||
      names.some((n) => n !== "key")
    )
      invalidSpec();
    const references = [];
    if ("parent" in spec) {
      const parent = spec.parent;
      if (
        !parent ||
        typeof parent !== "object" ||
        !("resourceUid" in parent) ||
        typeof parent.resourceUid !== "string" ||
        Object.keys(parent).length !== 1
      )
        invalidSpec();
      references.push({ uid: parent.resourceUid, forms: [this.form] });
    }
    return { spec, references };
  },
};
export const create = (name: string, value = name): Mutation => ({
  action: "create",
  body: { form: form.form, name, spec: { value } },
});
export function operation(result: Result): Operation {
  assert(result.status !== 204, "expected operation");
  return result.body;
}
export const key = (id: string) => "idempotent-test-" + id;
export function observed(value: unknown) {
  return { observed: { value }, output: { value }, observedAt: new Date().toISOString() };
}
export const target: Target = {
  async execute(job) {
    return { status: "succeeded", observation: observed(job.spec.value) };
  },
  async reconcile(job) {
    return { status: "succeeded", observation: observed(job.spec.value) };
  },
  async observe(_organization, resource) {
    return observed(resource.spec.value);
  },
};
export async function fixture(
  store: Store,
  organization: string,
  capacity = 4,
  options: Partial<
    Pick<
      HostOptions,
      "authorizeDispatchCredential" | "clock" | "operationTimeoutSeconds" | "temporaryInputSeconds"
    >
  > = {},
) {
  const keys = await HostKeys.fromBytes(new Uint8Array(32).fill(2), new Uint8Array(32).fill(3));
  const principal: Principal = { organization, actor: "member", sessionId: null };
  const host = new Host({
    ...options,
    store,
    keys,
    forms: [form],
    capacity,
    authorize: function* (p) {
      if (p.actor !== "member") throw new Problem(401, "unauthenticated");
      return { write: !(yield* get("test", "readonly")), billing: false };
    },
  });
  return { host, principal, keys };
}
export async function rejectCode(p: Promise<unknown>, code: string) {
  try {
    await p;
  } catch (e) {
    if (e instanceof Problem && e.code === code) return;
    throw e;
  }
  throw new Error("expected " + code);
}

export async function hostContract(store: Store, organization: string) {
  const { host, principal: p } = await fixture(store, organization, 1);
  const start = () => host.mutate(p, key("a"), create("first"));
  const [first, again] = await Promise.all([start(), start()]);
  const op = operation(first);
  assert(first.status === 202 && op.id === operation(again).id, "single acceptance");
  const uid = op.resourceUid;
  await rejectCode(host.mutate(p, key("a"), create("second")), "idempotency-conflict");
  await rejectCode(host.mutate(p, key("b"), create("first")), "name-conflict");
  await rejectCode(host.mutate(p, key("b"), create("second")), "resource-limit-reached");
  await rejectCode(
    host.mutate(p, key("c"), { action: "delete", uid, generation: 1 }),
    "resource-busy",
  );
  await host.dispatch(organization, op.id, target);
  assert((await start()).status === 200, "replay latest status");
  assert((await host.read(p, uid)).confirmed?.generation === 1, "confirm on success");
  const update: Mutation = {
    action: "update",
    generation: 1,
    uid,
    body: { spec: { value: "new" } },
  };
  const unchanged: Mutation = { ...update, body: { spec: { value: "first" } } };
  assert((await host.mutate(p, key("noop"), unchanged)).status === 204, "no-op");
  const accepted = operation(await host.mutate(p, key("change"), update));
  assert((await host.mutate(p, key("noop"), unchanged)).status === 204, "no-op replay");
  assert((await host.read(p, uid)).confirmed?.generation === 1, "prior state during update");
  await host.dispatch(organization, accepted.id, target);
  await store.transact(organization, function* () {
    yield* put("test", "readonly", true);
  });
  assert((await host.mutate(p, key("change"), update)).status === 200, "read-only replay");
  await rejectCode(
    host.mutate(p, key("denied"), { action: "delete", uid, generation: 2 }),
    "forbidden",
  );
  await store.transact(organization, function* () {
    yield* put("test", "readonly", false);
  });
  const del: Mutation = { action: "delete", uid, generation: 2 };
  const deletion = operation(await host.mutate(p, key("denied"), del));
  await host.dispatch(organization, deletion.id, target);
  await rejectCode(host.read(p, uid), "not-found");
  assert((await host.mutate(p, key("denied"), del)).status === 200, "delete replay");
  await rejectCode(host.mutate(p, key("change"), update), "not-found");
  const race = await Promise.allSettled(
    ["a", "b"].map((name) => host.mutate(p, key("race" + name), create(name))),
  );
  assert(race.filter((r) => r.status === "fulfilled").length === 1, "single slot consumed");
  assert(
    race.some(
      (r) =>
        r.status === "rejected" &&
        r.reason instanceof Problem &&
        r.reason.code === "resource-limit-reached",
    ),
    "loser refused",
  );
}

export async function seedRecovery(store: Store, organization: string): Promise<string> {
  const { host, principal: p } = await fixture(store, organization);
  const { id } = operation(await host.mutate(p, key("restart"), create("recover")));
  await host.dispatch(organization, id, {
    ...target,
    async execute() {
      throw new Error("lost response");
    },
  });
  const op = await host.operation(p, id);
  assert(op.status === "pending" && op.reconciling && op.effect === "unknown", "unknown preserved");
  await host.mutate(p, key("undelivered"), create("undelivered"));
  return id;
}
export async function finishRecovery(store: Store, organization: string, operationId: string) {
  const { host, principal: p } = await fixture(store, organization);
  const receipt = operation(await host.mutate(p, key("restart"), create("recover")));
  assert(receipt.id === operationId && receipt.reconciling, "durable replay");
  let executed = 0,
    checked = 0;
  const outbox = await host.pending(organization);
  assert(outbox.length === 2, "recover both pending jobs");
  for (const id of outbox)
    await host.dispatch(organization, id, {
      ...target,
      async execute(job, inputs) {
        assert(job.operationId !== operationId, "uncertain action executed again");
        executed++;
        return target.execute(job, inputs);
      },
      async reconcile(job) {
        assert(job.operationId === operationId, "wrong receipt");
        checked++;
        return target.reconcile(job);
      },
    });
  assert(executed === 1 && checked === 1, "unreceived jobs execute, uncertain jobs reconcile");
  assert((await host.pending(organization)).length === 0, "clear after commit");
  assert((await host.operation(p, operationId)).status === "succeeded", "terminal persisted");
}
