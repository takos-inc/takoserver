import { HostKeys } from "../src/core/keys.ts";
import type { Job, Target } from "../src/core/model.ts";
import { Problem } from "../src/core/problem.ts";
import { createApi, type Resource } from "../src/index.ts";
import { Settlement } from "../src/settlement/domain.ts";
import type { Offering, PaymentMethod } from "../src/settlement/model.ts";
import { get, put, type Store } from "../src/storage/transaction.ts";
import { form, key, operation } from "./host-contract.ts";

function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}
function iso(value: string) {
  return Date.parse(value);
}
export async function exitContract(store: Store, organization: string): Promise<void> {
  const p = { organization, actor: "owner", sessionId: null };
  let now = iso("2026-12-12T00:00:00.000Z");
  const at = () => new Date(now).toISOString();
  const method = "https://example.test/postpaid/1.0.0";
  const priced: Offering = {
    id: "exit-priced",
    revision: "r1",
    form: form.form,
    pricing: "metered",
    asset: "USD",
    taxMode: "exclusive",
    billingPrecision: 6,
    components: [
      { id: "create", kind: "action", action: "create", price: "0" },
      {
        id: "bytes",
        kind: "metered",
        meter: "https://example.test/meter/1.0.0",
        unitQuantity: "1",
        unitPrice: "0.000001",
      },
    ],
    exitGraceSeconds: 60,
    acceptedMethods: [method],
    termsUrl: "https://example.test/terms",
  };
  const free: Offering = {
    ...priced,
    id: "exit-free",
    pricing: "free",
    components: [],
    acceptedMethods: [],
  };
  const payment: PaymentMethod = {
    method,
    asset: "USD",
    billingModel: "postpaid",
    minAmount: "0",
    maxAmount: "100",
    supportsStanding: true,
    maxWindowSeconds: null,
    supportsTopUp: true,
    refundPolicy: "none",
    autonomous: true,
  };
  const settlement = new Settlement({
    offerings: [priced, free],
    active: [
      { id: priced.id, revision: priced.revision },
      { id: free.id, revision: free.revision },
    ],
    methods: [payment],
    taxMode: "exclusive",
    reconcileLimitSeconds: 10,
    usageDelayLimitSeconds: 10,
    pausedForms: [form.form],
  });
  const keys = await HostKeys.fromBytes(new Uint8Array(32).fill(4), new Uint8Array(32).fill(5));
  const target: Target = {
    async execute(job: Job) {
      return {
        status: "succeeded",
        observation: { observed: { value: job.spec.value }, output: {}, observedAt: at() },
      };
    },
    async reconcile() {
      return { status: "unknown" };
    },
    async fence() {
      return { status: "failed", effect: "unknown", fenced: true };
    },
    async observe(_org, resource) {
      return { observed: { value: resource.spec.value }, output: {}, observedAt: at() };
    },
  };
  const baseUrl = "https://exit.example.test/takoform/v1";
  const token = crypto.randomUUID();
  const { host, fetch } = createApi({
    baseUrl,
    target,
    async authenticate(req) {
      if (req.headers.get("authorization") !== "Bearer " + token)
        throw new Problem(401, "unauthenticated");
      return p;
    },
    store,
    keys,
    forms: [form],
    capacity: 12,
    settlement: {
      domain: settlement,
      termsUrl: priced.termsUrl,
      verifyPostpaid: async () => false,
    },
    authorize: function* (actor) {
      if (actor.organization !== organization || actor.actor !== "owner")
        throw new Problem(403, "forbidden");
      yield* get("exit-contract", "authorization-check");
      return { write: true, billing: true };
    },
    clock: () => now,
    operationTimeoutSeconds: 300,
  });
  async function wire(path: string, options: RequestInit = {}) {
    const headers = new Headers(options.headers);
    headers.set("authorization", "Bearer " + token);
    const response = await fetch(new Request(baseUrl + path, { ...options, headers }));
    check(response.status === 200, `exit HTTP ${path}: ${response.status}`);
    return (await response.json()) as Resource;
  }
  async function open(id: string, maxAmount = "1") {
    await store.transact(organization, () =>
      settlement.open(
        true,
        `key_for_open_${id}`,
        `digest-open-${id}`,
        id,
        { method, asset: "USD", maxAmount },
        at(),
        true,
      ),
    );
  }
  async function create(id: string, allowanceId: string, confirm: boolean) {
    const accepted = operation(
      await host.mutate(p, key(id), {
        action: "create",
        body: {
          form: form.form,
          name: id,
          spec: { value: id },
          settlement: { offering: { id: priced.id, revision: priced.revision }, allowanceId },
        },
      }),
    );
    if (confirm) await host.dispatch(organization, accepted.id, target);
    return accepted;
  }
  async function close(id: string) {
    await store.transact(organization, () =>
      settlement.close(true, `key_for_close_${id}`, `digest-close-${id}`, id, at()),
    );
  }
  async function paused(uid: string) {
    check(
      (await host.read(p, uid)).settlement?.paused === true,
      "a stopped Allowance pauses the compute of its confirmed Resources",
    );
  }

  await open("exit-main");
  const confirmed = await create("exit-confirmed", "exit-main", true);
  const toDelete = await create("exit-delete", "exit-main", true);
  now = iso("2026-12-12T00:01:00.000Z");
  await close("exit-main");
  const stopped = await host.read(p, confirmed.resourceUid);
  check(
    stopped.confirmed?.generation === 1 &&
      stopped.settlement?.exitDeadline === "2026-12-12T00:02:00.000Z",
    "public Resource exposes a full exit grace from stoppedAt",
  );
  now = iso("2026-12-12T00:01:30.000Z");
  const beforeOutage = at();
  try {
    await host.read(p, confirmed.resourceUid, {
      ...target,
      async observe() {
        now = iso("2026-12-12T00:01:45.000Z");
        throw new Error("synthetic Host observation outage");
      },
    });
    throw new Error("failed refresh unexpectedly succeeded");
  } catch (error) {
    check(error instanceof Problem && error.status === 503, "failed refresh returns 503");
  }
  const extended = await host.read(p, confirmed.resourceUid);
  check(
    extended.settlement?.exitDeadline === "2026-12-12T00:02:45.000Z",
    "an authorized timely failed refresh durably grants full grace after Host unavailability",
  );
  const replay = await store.transact(organization, () =>
    settlement.extendHostDelay(
      confirmed.resourceUid,
      "exit-main",
      extended.generation,
      beforeOutage,
      at(),
    ),
  );
  check(replay?.exitDeadline === extended.settlement.exitDeadline, "outage replay is idempotent");
  const wrongGeneration = await store.transact(organization, () =>
    settlement.extendHostDelay(
      confirmed.resourceUid,
      "exit-main",
      extended.generation + 1,
      beforeOutage,
      "2026-12-12T00:02:30.000Z",
    ),
  );
  check(
    wrongGeneration?.exitDeadline === extended.settlement.exitDeadline,
    "a stale generation cannot gain more grace",
  );
  const expiredRequest = await store.transact(organization, () =>
    settlement.extendHostDelay(
      confirmed.resourceUid,
      "exit-main",
      extended.generation,
      "2026-12-12T00:02:46.000Z",
      "2026-12-12T00:03:00.000Z",
    ),
  );
  check(
    expiredRequest?.exitDeadline === extended.settlement.exitDeadline,
    "a request begun after the deadline cannot revive exit",
  );
  now = iso("2026-12-12T00:01:50.000Z");
  const refreshed = await wire("/resources/" + confirmed.resourceUid + "?refresh=true");
  check(
    refreshed.settlement?.exitDeadline === extended.settlement.exitDeadline,
    "refresh remains usable during the extended window",
  );
  const deleted = operation(
    await host.mutate(p, key("exit-delete-op"), {
      action: "delete",
      uid: toDelete.resourceUid,
      generation: 1,
    }),
  );
  check(
    deleted.settlement === undefined,
    "DELETE on a stopped Allowance has no new financial hold",
  );
  await host.dispatch(organization, deleted.id, target);
  check((await host.operation(p, deleted.id)).status === "succeeded", "free exit DELETE succeeds");
  // Compute pausing is optional for a Form; seed a billing-imposed pause to
  // verify the required automatic resume if this Host elects to use it.
  await paused(confirmed.resourceUid);
  const move = () =>
    wire("/resources/" + confirmed.resourceUid + "/billing", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "idempotency-key": key("exit-switch-free"),
        "expected-generation": String(refreshed.generation),
      },
      body: JSON.stringify({ offering: { id: free.id, revision: free.revision } }),
    });
  const moved = await move();
  const movedAgain = await move();
  check(
    movedAgain.uid === moved.uid && movedAgain.generation === moved.generation,
    "replay of exit switch preserves generation",
  );
  check(
    moved.settlement?.allowanceId === null &&
      moved.settlement.exitDeadline === null &&
      !moved.settlement.paused,
    "billing switch moves the Resource to a free active binding",
  );
  const staleBinding = await store.transact(organization, () =>
    settlement.extendHostDelay(
      confirmed.resourceUid,
      "exit-main",
      refreshed.generation,
      beforeOutage,
      "2026-12-12T00:03:00.000Z",
    ),
  );
  check(staleBinding?.allowanceId === null, "old-billing outage cannot extend a new binding");

  await open("exit-pending");
  const pending = await create("exit-pending-create", "exit-pending", false);
  now = iso("2026-12-12T00:03:00.000Z");
  await close("exit-pending");
  check(
    (await host.read(p, pending.resourceUid)).settlement?.paused === false,
    "an unconfirmed Resource has no compute to pause",
  );
  check(
    (await host.read(p, pending.resourceUid)).settlement?.exitDeadline === null,
    "unconfirmed Resource gets no exit deadline while create is pending",
  );
  now = iso("2026-12-12T00:03:05.000Z");
  await host.dispatch(organization, pending.id, target);
  check(
    (await host.read(p, pending.resourceUid)).settlement?.exitDeadline ===
      "2026-12-12T00:04:05.000Z",
    "create accepted before stop receives full grace when confirmed afterward",
  );

  await paused(pending.resourceUid);

  await open("exit-block");
  const blocked = await create("exit-blocked", "exit-block", true);
  const update = operation(
    await host.mutate(p, key("exit-block-update"), {
      action: "update",
      uid: blocked.resourceUid,
      generation: 1,
      body: { spec: { value: "updated" } },
    }),
  );
  now = iso("2026-12-12T00:04:00.000Z");
  await close("exit-block");
  try {
    await host.read(p, blocked.resourceUid, target);
    throw new Error("pending refresh unexpectedly succeeded");
  } catch (error) {
    check(
      error instanceof Problem && error.code === "resource-busy" && error.operationId === update.id,
      "pending non-delete Operation blocks refresh with its Operation ID",
    );
  }
  now = iso("2026-12-12T00:04:40.000Z");
  await host.dispatch(organization, update.id, target);
  check(
    (await host.read(p, blocked.resourceUid)).settlement?.exitDeadline ===
      "2026-12-12T00:05:40.000Z",
    "a non-delete Operation unblocks with a fresh full grace interval",
  );

  await open("exit-fund", "0.000001");
  const funded = await create("exit-fundable", "exit-fund", true);
  now = iso("2026-12-12T00:05:00.000Z");
  await store.transact(organization, () =>
    settlement.recordMetered(
      {
        measurementId: "exit-exhaust",
        resourceUid: funded.resourceUid,
        componentId: "bytes",
        quantity: "2",
        periodStart: "2026-12-12T00:04:50.000Z",
        periodEnd: at(),
        recordedAt: at(),
      },
      at(),
    ),
  );
  check(
    (await host.read(p, funded.resourceUid)).settlement?.exitDeadline ===
      "2026-12-12T00:06:00.000Z",
    "exhaustion grants exit protection",
  );
  await paused(funded.resourceUid);
  now = iso("2026-12-12T00:05:30.000Z");
  await store.transact(organization, () =>
    settlement.fund(
      true,
      "key_for_fund_exit",
      "digest-fund-exit",
      "exit-fund",
      { addAmount: "1" },
      "2026-12-12T00:05:30.000Z",
      true,
    ),
  );
  const resumed = await host.read(p, funded.resourceUid);
  check(
    resumed.settlement?.exitDeadline === null &&
      resumed.settlement.paused === false &&
      (await store.transact(organization, () => settlement.allowance(true, "exit-fund"))).status ===
        "active",
    "funding resumes active billing and clears exit state",
  );
  const stored = await store.transact(organization, () =>
    get("settlement_binding", funded.resourceUid),
  );
  check(stored !== null, "exit state remains durable in the adapter");
}
