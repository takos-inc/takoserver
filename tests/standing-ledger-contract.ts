import { Problem } from "../src/index.ts";
import { Settlement } from "../src/settlement/domain.ts";
import type { Offering, PaymentMethod } from "../src/settlement/model.ts";
import { put, type Store } from "../src/storage/transaction.ts";

function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

async function rejected(work: Promise<unknown>, status: number, message: string) {
  try {
    await work;
  } catch (error) {
    check(error instanceof Problem && error.status === status, message);
    return;
  }
  throw new Error(message);
}

// Frozen SETT-LEDGER-02: this same contract runs on the memory, PostgreSQL and
// SQLite-backed Durable Object Stores. Times and decimal expected values are
// literal protocol oracles rather than results calculated by the Host.
export async function standingLedgerContract(store: Store, organization: string): Promise<void> {
  const start = "2026-12-12T00:00:00.000Z";
  const method = "https://example.test/postpaid/1.0.0";
  const form = "https://example.test/form/1.0.0";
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
  const offer: Offering = {
    id: "ledger",
    revision: "r1",
    form,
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
        unitQuantity: "3",
        unitPrice: "0.000003",
      },
    ],
    exitGraceSeconds: 60,
    acceptedMethods: [method],
    termsUrl: "https://example.test/terms",
  };
  const settlement = new Settlement({
    offerings: [offer],
    active: [{ id: offer.id, revision: offer.revision }],
    methods: [payment],
    taxMode: "exclusive",
    reconcileLimitSeconds: 60,
    usageDelayLimitSeconds: 60,
  });
  const offering = { id: offer.id, revision: offer.revision };
  async function bound(id: string, uid: string, maxAmount: string) {
    await store.transact(organization, () =>
      settlement.open(
        true,
        `key_for_open_${id}`,
        `digest-open-${id}`,
        id,
        { method, asset: "USD", maxAmount },
        start,
        true,
      ),
    );
    const admitted = await store.transact(organization, () =>
      settlement.preflight(
        organization,
        form,
        { offering, allowanceId: id },
        null,
        "create",
        false,
        start,
      ),
    );
    await store.transact(organization, () =>
      settlement.acceptBinding(
        uid,
        admitted.settlement,
        start,
        admitted.holdAmount,
        `op_${uid}`,
        "create",
      ),
    );
    await store.transact(organization, () =>
      put("resource", uid, {
        resource: { uid, createdAt: start, confirmed: { generation: 1, spec: {} } },
      }),
    );
  }
  const reading = (
    uid: string,
    id: string,
    quantity: string,
    periodStart: string,
    periodEnd: string,
    recordedAt = periodEnd,
  ) => ({
    measurementId: id,
    resourceUid: uid,
    componentId: "bytes",
    quantity,
    periodStart,
    periodEnd,
    recordedAt,
  });

  await bound("alw_cap", "res_cap", "0.000003");
  const first = await store.transact(organization, () =>
    settlement.recordMetered(
      reading(
        "res_cap",
        "m_cap_first",
        "2",
        "2026-12-12T00:00:10.000Z",
        "2026-12-12T00:00:20.000Z",
      ),
      "2026-12-12T00:00:20.000Z",
    ),
  );
  const overflowAt = "2026-12-12T00:00:30.000Z";
  const overflow = await store.transact(organization, () =>
    settlement.recordMetered(
      reading("res_cap", "m_cap_overflow", "2", "2026-12-12T00:00:20.000Z", overflowAt),
      overflowAt,
    ),
  );
  const cap = await store.transact(organization, () => settlement.allowance(true, "alw_cap"));
  check(
    first?.amount === "0.000002" &&
      overflow?.amount === "0.000001" &&
      cap.chargedAmount === "0.000003" &&
      cap.availableAmount === "0" &&
      cap.status === "exhausted" &&
      cap.stoppedAt === overflowAt,
    "positive excess is truncated and exhausts only unheld headroom",
  );
  await rejected(
    store.transact(organization, () =>
      settlement.recordMetered(
        reading("res_cap", "m_cap_stopped", "1", overflowAt, "2026-12-12T00:00:40.000Z"),
        "2026-12-12T00:00:40.000Z",
      ),
    ),
    422,
    "a stopped interval cannot accrue",
  );

  await bound("alw_exact", "res_exact", "0.000001");
  const exact = await store.transact(organization, () =>
    settlement.recordMetered(
      reading("res_exact", "m_exact", "1", "2026-12-12T00:00:10.000Z", "2026-12-12T00:00:20.000Z"),
      "2026-12-12T00:00:20.000Z",
    ),
  );
  const zero = await store.transact(organization, () =>
    settlement.recordMetered(
      reading("res_exact", "m_zero", "0", "2026-12-12T00:00:20.000Z", "2026-12-12T00:00:30.000Z"),
      "2026-12-12T00:00:30.000Z",
    ),
  );
  const exactAllowance = await store.transact(organization, () =>
    settlement.allowance(true, "alw_exact"),
  );
  check(
    exact?.amount === "0.000001" &&
      zero?.amount === "0" &&
      exactAllowance.availableAmount === "0" &&
      exactAllowance.status === "active" &&
      exactAllowance.stoppedAt === null,
    "exact fill and zero-cost usage never exhaust",
  );

  await bound("alw_held", "res_held", "0.000002");
  await store.transact(organization, () =>
    settlement.reserveMeteredHold(
      "grant_held",
      "alw_held",
      "0.000001",
      "res_held",
      "bytes",
      offering,
      "2026-12-12T00:01:30.000Z",
      "2026-12-12T00:01:40.000Z",
      start,
    ),
  );
  const heldOverflow = await store.transact(organization, () =>
    settlement.recordMetered(
      reading("res_held", "m_held", "2", "2026-12-12T00:00:10.000Z", "2026-12-12T00:00:20.000Z"),
      "2026-12-12T00:00:20.000Z",
    ),
  );
  const held = await store.transact(organization, () => settlement.allowance(true, "alw_held"));
  check(
    heldOverflow?.amount === "0.000001" &&
      held.heldAmount === "0.000001" &&
      held.availableAmount === "0" &&
      held.status === "active" &&
      held.stoppedAt === null,
    "a positive overflow with an outstanding hold does not exhaust",
  );

  await bound("alw_cutoff", "res_cutoff", "1");
  const deleteAt = "2026-12-12T00:01:00.000Z";
  const retriedAt = "2026-12-12T00:01:30.000Z";
  const recoveredAt = "2026-12-12T00:02:00.000Z";
  const stoppedAt = "2026-12-12T00:04:00.000Z";
  await store.transact(organization, () => settlement.cutoff("res_cutoff", deleteAt));
  await store.transact(organization, () => settlement.cutoff("res_cutoff", retriedAt));
  await store.transact(organization, () => settlement.clearCutoff("res_cutoff", recoveredAt));
  await store.transact(organization, () =>
    settlement.close(true, "key_for_close_cutoff", "digest-close-cutoff", "alw_cutoff", stoppedAt),
  );
  const spans = reading(
    "res_cutoff",
    "m_cutoff_parts",
    "4",
    start,
    "2026-12-12T00:05:00.000Z",
    "2026-12-12T00:05:01.000Z",
  );
  const parts = [
    { periodStart: start, periodEnd: deleteAt, quantity: "1" },
    { periodStart: deleteAt, periodEnd: recoveredAt, quantity: "1" },
    { periodStart: recoveredAt, periodEnd: stoppedAt, quantity: "1" },
    { periodStart: stoppedAt, periodEnd: spans.periodEnd, quantity: "1" },
  ];
  const surviving = await store.transact(organization, () =>
    settlement.recordMeteredParts(spans, parts, spans.recordedAt),
  );
  const replay = await store.transact(organization, () =>
    settlement.recordMeteredParts(spans, parts, spans.recordedAt),
  );
  const cutoff = await store.transact(organization, () => settlement.allowance(true, "alw_cutoff"));
  check(
    JSON.stringify(surviving.map((row) => [row.periodStart, row.periodEnd, row.amount])) ===
      JSON.stringify([
        [start, deleteAt, "0.000001"],
        [recoveredAt, stoppedAt, "0.000001"],
      ]) &&
      JSON.stringify(replay) === JSON.stringify(surviving) &&
      cutoff.chargedAmount === "0.000002" &&
      cutoff.stoppedAt === stoppedAt,
    "earliest DELETE, recovery, and stop partition the interval exactly once",
  );
  await rejected(
    store.transact(organization, () =>
      settlement.recordMetered(
        reading("res_cutoff", "m_deleted", "1", retriedAt, recoveredAt, spans.recordedAt),
        spans.recordedAt,
      ),
    ),
    422,
    "a recovered DELETE interval rejects late readings",
  );
  await rejected(
    store.transact(organization, () =>
      settlement.recordMetered(
        reading("res_cutoff", "m_stopped", "1", stoppedAt, spans.periodEnd, spans.recordedAt),
        spans.recordedAt,
      ),
    ),
    422,
    "a stopped Allowance interval rejects late readings",
  );
}
