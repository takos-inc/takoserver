import { expect, test } from "bun:test";
import { type ResourceLimit, resourceLimitReached } from "../src/core/capacity.ts";
import { Host } from "../src/core/host.ts";
import { HostKeys } from "../src/core/keys.ts";
import type { Form, Operation } from "../src/core/model.ts";
import { Problem } from "../src/core/problem.ts";
import { createApi } from "../src/http/api.ts";
import { get, type Query } from "../src/storage/transaction.ts";
import { memoryStore } from "./memory.ts";
import { form, key, operation, target } from "./host-contract.ts";

const organization = "limited-org";
const principal = { organization, actor: "member", sessionId: null };
const worker: Form = { ...form, form: "https://example.com/forms/worker/1/" };
const limits: ResourceLimit[] = [{ label: "Workers", forms: [worker.form], limit: 1 }];

async function fixture(capacity: number, resourceLimits?: ResourceLimit[], forms = [form, worker]) {
  const store = memoryStore();
  const options = {
    store,
    keys: await HostKeys.fromBytes(new Uint8Array(32).fill(2), new Uint8Array(32).fill(3)),
    forms,
    capacity,
    resourceLimits,
    authorize: function* () {
      yield* get("test", "authorize");
      return { write: true, billing: false };
    },
  };
  const api = createApi({
    ...options,
    baseUrl: "https://host.example/takoform/v1",
    target,
    authenticate: async () => principal,
  });
  const post = (id: string, name: string, url = form.form) =>
    api.fetch(
      new Request("https://host.example/takoform/v1/resources", {
        method: "POST",
        headers: {
          Authorization: "Bearer member-token",
          "Content-Type": "application/json",
          "Idempotency-Key": key(id),
        },
        body: JSON.stringify({ form: url, name, spec: { value: name } }),
      }),
    );
  return { store, options, host: api.host, post };
}

test("a full account is refused once, truthfully and without any effect", async () => {
  const { store, host, post } = await fixture(1, limits);
  const first = await post("first", "first");
  expect(first.status).toBe(202);
  const op = (await first.json()) as Operation;

  const refused = await post("second", "second");
  // Clients retry 429 and 503, and a limit does not pass with time.
  expect(refused.status).toBe(409);
  expect(refused.headers.get("Retry-After")).toBeNull();
  expect(refused.headers.get("Content-Type")).toBe("application/problem+json");
  expect((await refused.json()) as unknown).toEqual({
    type: "https://takoserver.com/problems/resource-limit-reached",
    title: "Resource limit reached",
    status: 409,
    detail:
      "This account has reached its limit: 1 of 1 resources are in use. " +
      "Nothing was created. Delete what you no longer use, then try again.",
  });
  await store.transact(organization, function* () {
    expect(yield* get<string>("name", "second")).toBeNull();
    expect(yield* get<object>("replay", key("second"))).toBeNull();
    expect(yield* get<number>("metadata", "live")).toBe(1);
  });

  // An existing resource still accepts changes, and an accepted key replays.
  expect((await post("first", "first")).status).toBe(202);
  await host.dispatch(organization, op.id, target);
  const update = operation(
    await host.mutate(principal, key("update"), {
      action: "update",
      uid: op.resourceUid,
      generation: 1,
      body: { spec: { value: "changed" } },
    }),
  );
  await host.dispatch(organization, update.id, target);

  // A deletion makes room, and the refused key was never registered.
  const removal = operation(
    await host.mutate(principal, key("remove"), {
      action: "delete",
      uid: op.resourceUid,
      generation: 2,
    }),
  );
  await host.dispatch(organization, removal.id, target);
  expect((await post("second", "second")).status).toBe(202);
});

test("a spec that this Host does not support is refused with the reason", async () => {
  const picky: Form = {
    ...form,
    *admit() {
      yield* get("test", "admit");
      throw new Problem(422, "invalid-spec", undefined, 'mode "b" is not supported here.');
    },
  };
  const { post } = await fixture(1, undefined, [picky, worker]);
  const refused = await post("first", "first");
  expect(refused.status).toBe(422);
  expect((await refused.json()) as unknown).toEqual({
    type: "https://takoform.com/v1/problems/invalid-spec",
    title: "Invalid content",
    status: 422,
    detail: 'mode "b" is not supported here.',
  });
});

test("a kind with its own limit is refused while other kinds still fit", async () => {
  const { host, post } = await fixture(3, limits);
  const first = await post("w1", "w1", worker.form);
  expect(first.status).toBe(202);
  const refused = await post("w2", "w2", worker.form);
  expect(refused.status).toBe(409);
  expect(((await refused.json()) as { detail: string }).detail).toBe(
    "This account has reached its limit: 1 of 1 Workers are in use. " +
      "Nothing was created. Delete what you no longer use, then try again.",
  );
  expect((await post("o1", "o1")).status).toBe(202);

  const op = (await first.json()) as Operation;
  await host.dispatch(organization, op.id, target);
  const removal = operation(
    await host.mutate(principal, key("remove"), {
      action: "delete",
      uid: op.resourceUid,
      generation: 1,
    }),
  );
  await host.dispatch(organization, removal.id, target);
  expect((await post("w2", "w2", worker.form)).status).toBe(202);
});

test("concurrent creates cannot pass a kind limit together", async () => {
  const { post } = await fixture(40, [{ ...limits[0]!, limit: 3 }]);
  const statuses = await Promise.all(
    Array.from({ length: 12 }, async (_, i) => (await post(`r${i}`, `r${i}`, worker.form)).status),
  );
  expect(statuses.filter((status) => status === 202)).toHaveLength(3);
  expect(statuses.filter((status) => status === 409)).toHaveLength(9);
});

test("a kind limit counts every page, and a create without one reads no list", async () => {
  const { store, options } = await fixture(1_000);
  const scans: Query[] = [];
  const host = new Host({
    ...options,
    resourceLimits: [{ label: "Workers", forms: [worker.form], limit: 300 }],
    store: {
      transact: (org, run) =>
        store.transact(org, function* () {
          const work = run();
          let step = work.next();
          while (!step.done) {
            if (step.value.op === "scan" && step.value.bucket === "resource")
              scans.push(step.value);
            step = work.next(yield step.value);
          }
          return step.value;
        }),
    },
  });
  const add = (name: string, url: string) =>
    host.mutate(principal, key(name), {
      action: "create",
      body: { form: url, name, spec: { value: name } },
    });
  for (let i = 0; i < 300; i++) await add(`p${i}`, worker.form);
  await expect(add("over", worker.form)).rejects.toMatchObject({
    code: "resource-limit-reached",
  });
  scans.length = 0;
  await add("other", form.form);
  expect(scans).toHaveLength(0);
});

test("invalid limits are refused when the Host starts", async () => {
  const { options } = await fixture(4);
  for (const bad of [
    { label: "", forms: [worker.form], limit: 1 },
    { label: "Workers", forms: [], limit: 1 },
    { label: "Workers", forms: [worker.form], limit: 0 },
    { label: "Workers", forms: [worker.form], limit: 1.5 },
  ])
    expect(() => new Host({ ...options, resourceLimits: [bad] })).toThrow(
      "Invalid Host configuration",
    );
  expect(resourceLimitReached("Workers", 2, 1).status).toBe(409);
});
