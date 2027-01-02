import { beforeEach, expect, spyOn, test } from "bun:test";
import type { Principal } from "../src/core/access.ts";
import { Host, type HostOptions } from "../src/core/host.ts";
import { HostKeys } from "../src/core/keys.ts";
import type { Evidence, Job, Mutation, Target } from "../src/core/model.ts";
import { BillingLedger, type Offering, type PaymentMethod, Settlement } from "../src/index.ts";
import { get, scan } from "../src/storage/transaction.ts";
import { create, form, key, observed, operation, rejectCode } from "./host-contract.ts";
import { memoryStore } from "./memory.ts";

const ORG = "repeats";
const PRIVATE = "synthetic-private-value-1";
const LEASE_MS = 30_000;
const TIMEOUT_SECONDS = 900;
const owner: Principal = { organization: ORG, actor: "member", sessionId: "session-of-the-owner" };

const log = spyOn(console, "error").mockImplementation(() => undefined);
beforeEach(() => {
  log.mockClear();
});
const lines = () => log.mock.calls.map(([text]) => JSON.parse(String(text)));

const LOST: Evidence = {
  status: "failed",
  effect: "none",
  fenced: true,
  code: "target_unavailable",
};
/** What an attempt does: it dies with its object, or it ends. */
type Attempt = "dies" | "succeeds" | (() => Promise<Evidence>);

/** A target whose attempts die, and whose records prove what they changed. */
function fakeTarget(attempts: Attempt[]) {
  const executed: { job: Job; inputs: Record<string, string> }[] = [];
  const asked: string[] = [];
  const records = { untouched: true, evidence: LOST as Evidence };
  const target = {
    async execute(job, inputs) {
      executed.push({ job, inputs });
      const attempt = attempts.shift();
      if (attempt === "dies") return new Promise<never>(() => undefined);
      if (typeof attempt === "function") return attempt();
      return { status: "succeeded", observation: observed(job.spec.value) };
    },
    async mayRepeat() {
      asked.push("mayRepeat");
      return records.untouched;
    },
    async reconcile() {
      asked.push("reconcile");
      return records.evidence;
    },
    async fence() {
      asked.push("fence");
      return { ...LOST, effect: "unknown" };
    },
    async observe(_organization, resource) {
      return observed(resource.spec.value);
    },
  } satisfies Target;
  return { target: target as Target, executed, asked, records };
}

/** Every attempt went on as far as it can. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 5));

async function started(options: Partial<HostOptions> = {}) {
  const keys = await HostKeys.fromBytes(new Uint8Array(32).fill(2), new Uint8Array(32).fill(3));
  const store = memoryStore();
  const now = { at: Date.parse("2027-01-02T00:00:00Z") };
  const build = () =>
    new Host({
      store,
      keys,
      forms: [form],
      capacity: 8,
      clock: () => now.at,
      operationTimeoutSeconds: TIMEOUT_SECONDS,
      authorize: function* () {
        yield* get("test", "none");
        return { write: true, billing: true };
      },
      ...options,
    });
  let host = build();
  let keyed = 0;
  const accept = async (mutation: Mutation) => {
    keyed += 1;
    return operation(await host.mutate(owner, key(`repeat-${keyed}`), mutation));
  };
  const install = (name = "app") =>
    accept({
      action: "create",
      body: {
        form: form.form,
        name,
        spec: { value: "first" },
        privateInputs: { key: PRIVATE },
      },
    });
  const deliver = (id: string, target: Target) => host.dispatch(ORG, id, target);
  return {
    store,
    now,
    accept,
    install,
    deliver,
    read: (id: string) => host.operation(owner, id),
    resource: (uid: string) => host.read(owner, uid),
    open: () => host.pending(ORG),
    maintain: () => host.maintain(ORG),
    /** The object dies during this attempt, and another one comes after its lease. */
    async dies(id: string, target: Target) {
      void deliver(id, target);
      await settled();
      host = build();
      now.at += LEASE_MS;
    },
  };
}

test("an attempt that was lost before it changed anything runs again by itself", async () => {
  const app = await started();
  const { target, executed, asked } = fakeTarget(["dies", "succeeds"]);
  const accepted = await app.install();
  await app.dies(accepted.id, target);
  expect(await app.read(accepted.id)).toMatchObject({ reconciling: true, effect: "unknown" });

  // This lookup finds that nothing happened. The next delivery executes.
  const lookedAt = new Date(app.now.at).toISOString();
  await app.deliver(accepted.id, target);
  expect(asked).toEqual(["mayRepeat"]);
  expect(await app.read(accepted.id)).toEqual({
    ...accepted,
    status: "pending",
    reconciling: false,
    effect: "none",
    updatedAt: lookedAt,
  });
  expect(await app.open()).toEqual([accepted.id]);
  expect(lines()).toEqual([
    {
      event: "operation_attempt_repeated",
      operationId: accepted.id,
      resourceUid: accepted.resourceUid,
      form: form.form,
      action: "create",
      repeat: 1,
    },
  ]);

  await app.deliver(accepted.id, target);
  expect(await app.read(accepted.id)).toMatchObject({ status: "succeeded", effect: "complete" });
  expect(executed).toHaveLength(2);
  expect(executed[1]).toEqual(executed[0]!);
  expect(executed[1]!.inputs).toEqual({ key: PRIVATE });
  expect(await app.open()).toEqual([]);
  expect(lines()).toHaveLength(1);
});

test("an attempt is repeated twice at most, and then fails as before", async () => {
  const app = await started();
  const { target, executed, asked } = fakeTarget(["dies", "dies", "dies", "dies"]);
  const accepted = await app.install();
  for (const repeat of [1, 2]) {
    await app.dies(accepted.id, target);
    await app.deliver(accepted.id, target);
    expect(await app.read(accepted.id)).toMatchObject({ status: "pending", effect: "none" });
    expect(lines().at(-1)).toMatchObject({ event: "operation_attempt_repeated", repeat });
  }
  await app.dies(accepted.id, target);
  await app.deliver(accepted.id, target);
  expect(executed).toHaveLength(3);
  expect(asked).toEqual(["mayRepeat", "mayRepeat", "reconcile"]);
  expect(await app.read(accepted.id)).toMatchObject({
    status: "failed",
    effect: "none",
    error: { code: "execution_failed" },
  });
  expect(lines().map(({ event }) => event)).toEqual([
    "operation_attempt_repeated",
    "operation_attempt_repeated",
    "operation_attempt_failed",
  ]);
});

test("without the proof, or a target that can give one, the lookup decides as before", async () => {
  for (const proof of ["refused", "absent"] as const) {
    const app = await started();
    const { target, executed, asked, records } = fakeTarget(["dies"]);
    records.untouched = false;
    records.evidence = { status: "unknown" };
    if (proof === "absent") delete (target as { mayRepeat?: unknown }).mayRepeat;
    const accepted = await app.install(proof);
    await app.dies(accepted.id, target);
    await app.deliver(accepted.id, target);
    expect(asked.at(-1)).toBe("reconcile");
    expect(await app.read(accepted.id)).toMatchObject({ reconciling: true, effect: "unknown" });
    records.evidence = { ...LOST, effect: "partial" };
    await app.deliver(accepted.id, target);
    expect(await app.read(accepted.id)).toMatchObject({ status: "failed", effect: "partial" });
    expect(executed).toHaveLength(1);
  }
  expect(lines().some(({ event }) => event === "operation_attempt_repeated")).toBe(false);
});

test("a repeat has no more time than the operation had", async () => {
  const app = await started();
  const { target, executed, asked } = fakeTarget(["dies"]);
  const accepted = await app.install();
  await app.dies(accepted.id, target);
  await app.deliver(accepted.id, target);
  app.now.at = Date.parse(accepted.createdAt) + TIMEOUT_SECONDS * 1_000;
  await app.deliver(accepted.id, target);
  expect(executed).toHaveLength(1);
  expect(asked).toEqual(["mayRepeat", "fence"]);
  expect(await app.read(accepted.id)).toMatchObject({ status: "failed", effect: "none" });
});

test("a repeat asks for the credential and the private inputs again", async () => {
  for (const [ended, message] of [
    ["credential", "The credential that requested this operation is no longer valid."],
    ["inputs", "The private inputs expired before they were used."],
  ] as const) {
    let valid = true;
    const app = await started({
      temporaryInputSeconds: 60,
      authorizeDispatchCredential: async () => valid,
    });
    const { target, executed } = fakeTarget(["dies"]);
    const accepted = await app.install(ended);
    await app.dies(accepted.id, target);
    await app.deliver(accepted.id, target);
    if (ended === "credential") valid = false;
    else app.now.at += 60_000;
    await app.deliver(accepted.id, target);
    expect(executed).toHaveLength(1);
    const failed = await app.read(accepted.id);
    expect(failed).toMatchObject({ status: "failed", effect: "none" });
    expect(failed.error?.message).toStartWith(message);
  }
});

test("an update that is repeated keeps the confirmed version, and a deletion waits for it", async () => {
  const app = await started();
  const { target, executed } = fakeTarget(["succeeds", "dies", "succeeds", "succeeds"]);
  const uid = (await app.install()).resourceUid;
  await app.deliver((await app.open())[0]!, target);
  const before = await app.resource(uid);
  const update = await app.accept({
    action: "update",
    uid,
    generation: 1,
    body: { spec: { value: "second" } },
  });
  const remove = { action: "delete", uid, generation: 2 } as const;
  await app.dies(update.id, target);
  await rejectCode(app.accept(remove), "resource-busy");
  await app.deliver(update.id, target);
  // Given back and not yet executed: still the one open operation.
  expect(await app.read(update.id)).toMatchObject({ status: "pending", reconciling: false });
  await rejectCode(app.accept(remove), "resource-busy");
  await rejectCode(
    app.accept({ action: "update", uid, generation: 2, body: { spec: { value: "third" } } }),
    "resource-busy",
  );
  expect(await app.resource(uid)).toMatchObject({
    phase: "pending",
    confirmed: before.confirmed,
    output: before.output,
  });
  await app.deliver(update.id, target);
  expect(await app.resource(uid)).toMatchObject({
    phase: "idle",
    confirmed: { generation: 2, spec: { value: "second" } },
  });
  // The value that the installation sent is still the one that reaches the target.
  expect(executed.map(({ inputs }) => inputs.key)).toEqual([PRIVATE, PRIVATE, PRIVATE]);
  const deletion = await app.accept(remove);
  await app.deliver(deletion.id, target);
  await rejectCode(app.resource(uid), "not-found");
});

/** The first attempt is so slow to prepare that its lease runs out. */
async function slowStart(attempts: Attempt[]) {
  const held = Promise.withResolvers<boolean>();
  let checks = 0;
  const app = await started({
    authorizeDispatchCredential: () => {
      checks += 1;
      return checks === 1 ? held.promise : Promise.resolve(true);
    },
  });
  const fake = fakeTarget(attempts);
  const accepted = await app.install();
  const first = app.deliver(accepted.id, fake.target);
  await settled();
  app.now.at += LEASE_MS;
  return { ...app, ...fake, accepted, held, first };
}

test("an attempt that starts after its repeat does not run, and does not end the operation", async () => {
  for (const late of ["goes on", "fails"] as const) {
    const second = Promise.withResolvers<Evidence>();
    const app = await slowStart([() => second.promise]);
    await app.deliver(app.accepted.id, app.target);
    const repeated = app.deliver(app.accepted.id, app.target);
    await settled();
    expect(app.executed).toHaveLength(1);
    if (late === "fails") app.held.reject(new Error("The credential store did not answer"));
    else app.held.resolve(true);
    await app.first;
    expect(app.executed).toHaveLength(1);
    // "Nothing was changed" would be wrong while the other attempt runs.
    expect((await app.read(app.accepted.id)).status).toBe("pending");
    second.resolve({ status: "succeeded", observation: observed("first") });
    await repeated;
    expect((await app.read(app.accepted.id)).status).toBe("succeeded");
  }
});

test("an attempt that starts while a lookup calls it lost is not repeated", async () => {
  const proof = Promise.withResolvers<boolean>();
  const only = Promise.withResolvers<Evidence>();
  const app = await slowStart([() => only.promise]);
  app.target.mayRepeat = () => proof.promise;
  const lookup = app.deliver(app.accepted.id, app.target);
  await settled();
  app.held.resolve(true);
  await settled();
  expect(app.executed).toHaveLength(1);
  proof.resolve(true);
  await lookup;
  expect(await app.read(app.accepted.id)).toMatchObject({ reconciling: true, effect: "unknown" });
  // It has the lease again, so nobody else looks at it or runs it meanwhile.
  await app.deliver(app.accepted.id, app.target);
  expect(app.asked).toEqual([]);
  only.resolve({ status: "succeeded", observation: observed("first") });
  await app.first;
  expect((await app.read(app.accepted.id)).status).toBe("succeeded");
  expect(app.executed).toHaveLength(1);
  expect(lines().some(({ event }) => event === "operation_attempt_repeated")).toBe(false);
});

test("an attempt that still runs in this object is never called lost", async () => {
  const app = await started();
  const running = Promise.withResolvers<Evidence>();
  const { target, executed, asked, records } = fakeTarget([() => running.promise]);
  records.evidence = { status: "unknown" };
  const accepted = await app.install();
  const attempt = app.deliver(accepted.id, target);
  await settled();
  app.now.at += LEASE_MS;
  await app.deliver(accepted.id, target);
  // The records of the target cannot show what the attempt is about to do.
  expect(asked).toEqual(["reconcile"]);
  running.resolve({ status: "succeeded", observation: observed("first") });
  await attempt;
  expect((await app.read(accepted.id)).status).toBe("succeeded");
  expect(executed).toHaveLength(1);
});

const METHOD = "https://example.test/method/1.0.0";
/** A Host whose actions cost money, with one allowance. */
async function funded() {
  const payment: PaymentMethod = {
    method: METHOD,
    asset: "USD",
    billingModel: "postpaid",
    minAmount: "0.01",
    maxAmount: "100",
    supportsStanding: true,
    maxWindowSeconds: 86_400,
    supportsTopUp: true,
    refundPolicy: "none",
    autonomous: true,
  };
  const offer: Offering = {
    id: "paid",
    revision: "r1",
    form: form.form,
    pricing: "metered",
    asset: "USD",
    taxMode: "inclusive",
    billingPrecision: 6,
    components: [{ id: "create", kind: "action", action: "create", price: "0.75" }],
    exitGraceSeconds: 86_400,
    acceptedMethods: [METHOD],
    termsUrl: "https://example.test/terms",
  };
  const offering = { id: offer.id, revision: offer.revision };
  const profile = new Settlement({
    offerings: [offer],
    active: [offering],
    methods: [payment],
    taxMode: "inclusive",
    reconcileLimitSeconds: 86_400,
    usageDelayLimitSeconds: 60,
  });
  const app = await started({ profile });
  await app.store.transact(ORG, () =>
    profile.open(
      true,
      "key_for_open_0001",
      "digest-open",
      "alw_1",
      { method: METHOD, asset: "USD", maxAmount: "2" },
      new Date(app.now.at).toISOString(),
      true,
    ),
  );
  return {
    ...app,
    buy: () =>
      app.accept({
        action: "create",
        body: {
          form: form.form,
          name: "app",
          spec: { value: "first" },
          settlement: { offering, allowanceId: "alw_1" },
        },
      }),
    money: () =>
      app.store.transact(ORG, function* () {
        const allowance = yield* get<Record<string, unknown>>("allowance", "alw_1");
        const holds = yield* scan<{ status: string }>("settlement_hold", "", null, 10);
        return {
          held: allowance?.heldAmount,
          charged: allowance?.chargedAmount,
          holds: holds.map(({ value }) => value.status),
        };
      }),
  };
}

test("a repeat holds no more money, and its result is charged once or not at all", async () => {
  for (const [attempts, after] of [
    [["dies", "dies", "succeeds"], { held: "0", charged: "0.75", holds: ["captured"] }],
    [["dies", "dies", "dies"], { held: "0", charged: "0", holds: ["released"] }],
  ] as [Attempt[], object][]) {
    const app = await funded();
    const { target } = fakeTarget([...attempts]);
    const accepted = await app.buy();
    const held = { held: "0.75", charged: "0", holds: ["held"] };
    expect(await app.money()).toEqual(held);
    for (const attempt of attempts) {
      if (attempt === "dies") await app.dies(accepted.id, target);
      expect(await app.money()).toEqual(held);
      await app.maintain();
      expect(await app.money()).toEqual(held);
      await app.deliver(accepted.id, target);
    }
    expect((await app.read(accepted.id)).status).toBe(
      attempts.at(-1) === "dies" ? "failed" : "succeeded",
    );
    expect(await app.money()).toEqual(after as never);
  }
});
