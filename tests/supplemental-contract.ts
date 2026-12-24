import { RuntimeMeterAllocator } from "../src/billing/allocation.ts";
import { BillingLedger } from "../src/billing/ledger.ts";
import { createApi, HostKeys, type Principal, Problem } from "../src/index.ts";
import { Settlement } from "../src/settlement/domain.ts";
import type { Offering, PaymentMethod, SettlementConfig } from "../src/settlement/model.ts";
import { get, put, type Store } from "../src/storage/transaction.ts";
import { exitContract } from "./exit-contract.ts";
import { form, target } from "./host-contract.ts";
import { standingLedgerContract } from "./standing-ledger-contract.ts";

function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

export async function supplementalContract(store: Store, organization: string): Promise<void> {
  const p: Principal = { organization, actor: "owner", sessionId: null };
  const authorize = function* (actor: Principal) {
    if (actor.organization !== organization) throw new Problem(403, "forbidden");
    yield* get("supplemental-contract", "authorization-check");
    return { write: actor.actor === "owner", billing: actor.actor === "owner" };
  };

  // SETT-ALW-05: two anniversary cycles update one standing Allowance and receipts.
  const ledger = new BillingLedger(
    store,
    authorize,
    (_org, start) => `https://billing.example/receipt/${Date.parse(start)}`,
  );
  const consent = {
    currency: "USD",
    taxMode: "inclusive",
    minimumMicros: 100_000,
    maximumMicros: 5_000_000,
    priceVersion: "supplemental-v1",
    paymentMethodId: "test-postpaid",
  } as const;
  await ledger.consent(p, organization, "supp-consent", consent);
  await ledger.start(p, organization, "supp-runtime-start", "runtime", "2026-01-31T12:30:34.567Z");
  const methodId = "https://example.test/postpaid/1.0.0";
  const recurringMethod: PaymentMethod = {
    method: methodId,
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
  const recurringOffering: Offering = {
    id: "recurring",
    revision: "r1",
    form: "https://example.test/form/1.0.0",
    pricing: "metered",
    asset: "USD",
    taxMode: "exclusive",
    billingPrecision: 6,
    components: [
      {
        id: "bytes",
        kind: "metered",
        meter: "https://example.test/meter/1.0.0",
        unitQuantity: "1",
        unitPrice: "0.000001",
      },
    ],
    exitGraceSeconds: 60,
    acceptedMethods: [methodId],
    termsUrl: "https://example.test/terms",
  };
  const recurring = new Settlement({
    offerings: [recurringOffering],
    active: [{ id: "recurring", revision: "r1" }],
    methods: [recurringMethod],
    taxMode: "exclusive",
    reconcileLimitSeconds: 60,
    usageDelayLimitSeconds: 60,
  });
  await store.transact(organization, () =>
    recurring.open(
      true,
      "key_for_open_supp_standing",
      "supp-open-standing-digest",
      "supp-standing",
      { method: methodId, asset: "USD", maxAmount: "10" },
      "2026-01-31T12:30:34.567Z",
      true,
    ),
  );
  const recurringResource = "supp-standing-resource";
  await store.transact(organization, () =>
    put("resource", recurringResource, {
      resource: {
        uid: recurringResource,
        createdAt: "2026-01-31T12:30:34.567Z",
        confirmed: { generation: 1, spec: {} },
      },
    }),
  );
  await store.transact(organization, () =>
    recurring.switchBinding(
      organization,
      recurringResource,
      recurringOffering.form,
      {
        offering: { id: recurringOffering.id, revision: recurringOffering.revision },
        allowanceId: "supp-standing",
      },
      "2026-01-31T12:30:34.567Z",
    ),
  );
  const allocator = new RuntimeMeterAllocator(
    store,
    ledger,
    recurring,
    consent.priceVersion,
    () => "test-app",
  );

  async function cycle(
    id: string,
    at: string,
    amountMicros: number,
    expectedPeriod: string,
    closeAt: string,
  ) {
    const end = new Date(Date.parse(at) + 60_000).toISOString();
    const grantId = `grant_${id}`;
    const request = {
      id: grantId,
      resourceUid: recurringResource,
      allowanceId: "supp-standing",
      offering: { id: recurringOffering.id, revision: recurringOffering.revision },
      componentId: "bytes",
      maxQuantity: String(amountMicros),
      periodStart: at,
      periodEnd: end,
      reservedAt: at,
    };
    const reservation = await allocator.reserve(p, organization, request);
    const result = await allocator.record(
      organization,
      grantId,
      {
        measurementId: `measurement_${id}`,
        resourceUid: recurringResource,
        componentId: "bytes",
        quantity: String(amountMicros),
        periodStart: at,
        periodEnd: end,
        recordedAt: end,
      },
      end,
    );
    check(
      reservation.reservedMicros === amountMicros &&
        result.reservation.settledMicros === amountMicros &&
        result.usage.amount === `${amountMicros / 1_000_000}`,
      `${id} reserves and settles genuine metered usage`,
    );
    check(reservation.periodStart === expectedPeriod, `${id} lands in the expected period`);
    const invoice = await ledger.close(p, organization, expectedPeriod, closeAt);
    return invoice;
  }
  const apiRoot = "https://fixture.example.test/takoform/v1";
  const credential = crypto.randomUUID();
  const apiKeys = await HostKeys.fromBytes(
    new Uint8Array(32).fill(32),
    new Uint8Array(32).fill(33),
  );
  async function verifyStatement(at: string, expected: string, invoiceAmount: string) {
    const api = createApi({
      keys: apiKeys,
      baseUrl: apiRoot,
      capacity: 16,
      store,
      authorize,
      target,
      clock: () => Date.parse(at),
      forms: [{ ...form, form: recurringOffering.form }],
      async authenticate(req) {
        if (req.headers.get("authorization") !== "Bearer " + credential)
          throw new Problem(401, "unauthenticated");
        return p;
      },
      settlement: {
        domain: recurring,
        termsUrl: recurringOffering.termsUrl,
        verifyPostpaid: async () => false,
      },
    });
    const read = async (path: string) => {
      const response = await api.fetch(
        new Request(apiRoot + path, { headers: { authorization: "Bearer " + credential } }),
      );
      check(response.status === 200, `HTTP standing read ${path}: ${response.status}`);
      return await response.json();
    };
    const allowance = (await read("/allowances/supp-standing")) as {
      billedAmount: string;
      status: string;
      receiptUrl: string;
    };
    const summary = (await read("/billing/summary")) as {
      principal: string;
      latestReceipts: { kind: string; total: string; url: string }[];
      currencies: { billedSpend: string }[];
    };
    check(
      allowance.status === "active" && allowance.billedAmount === expected,
      "standing Allowance stays active with cumulative billed amount",
    );
    check(
      summary.principal === organization &&
        summary.latestReceipts.some(
          (row) =>
            row.kind === "invoice" &&
            row.total === invoiceAmount &&
            row.url === allowance.receiptUrl,
        ) &&
        summary.currencies.some((row) => row.billedSpend === invoiceAmount),
      "HTTP summary and standing receipt match the current invoice",
    );
  }
  const firstInvoice = await cycle(
    "supp-cycle-one",
    "2026-02-01T00:00:00.000Z",
    700_000,
    "2026-01-31T12:30:00.000Z",
    "2026-02-28T12:30:00.000Z",
  );
  await verifyStatement("2026-02-28T12:30:01.000Z", "0.7", "0.7");
  const afterFirst = await store.transact(organization, () =>
    recurring.allowance(true, "supp-standing"),
  );
  const secondInvoice = await cycle(
    "supp-cycle-two",
    "2026-03-01T00:00:00.000Z",
    900_000,
    "2026-02-28T12:30:00.000Z",
    "2026-03-31T12:30:00.000Z",
  );
  const replay = await ledger.close(
    p,
    organization,
    "2026-02-28T12:30:00.000Z",
    "2026-03-31T12:31:00.000Z",
  );
  await verifyStatement("2026-03-31T12:31:00.000Z", "1.6", "0.9");
  const afterSecond = await store.transact(organization, () =>
    recurring.allowance(true, "supp-standing"),
  );
  const receipts = await store.transact(organization, () =>
    recurring.summary(true, organization, "2026-03-31T12:31:00.000Z"),
  );
  const runtime = await ledger.view(p, organization, "2026-03-31T12:31:00.000Z");
  check(
    firstInvoice.totalMicros === 700_000 &&
      secondInvoice.totalMicros === 900_000 &&
      replay.periodStart === secondInvoice.periodStart &&
      afterFirst.billedAmount === "0.7" &&
      afterSecond.billedAmount === "1.6" &&
      afterSecond.receiptUrl === "https://billing.example/receipt/1772281800000" &&
      receipts.latestReceipts.map((receipt) => receipt.total).includes("0.9") &&
      runtime.active.runtime,
    "two standing cycles bill incrementally, retain the latest receipt, and keep runtime active",
  );

  // SETT-LEDGER-02: exact half-open switch boundary uses the new offering and Allowance.
  const formId = "https://example.test/form/1.0.0";
  const meter = "https://example.test/meter/1.0.0";
  const makeOffering = (id: string, unitPrice: string): Offering => ({
    id,
    revision: "r1",
    form: formId,
    pricing: "metered",
    asset: "USD",
    taxMode: "exclusive",
    billingPrecision: 6,
    components: [
      { id: "create", kind: "action", action: "create", price: "0" },
      { id: "bytes", kind: "metered", meter, unitQuantity: "3", unitPrice },
    ],
    exitGraceSeconds: 60,
    acceptedMethods: [methodId],
    termsUrl: "https://example.test/terms",
  });
  const oldOffer = makeOffering("old", "0.000001");
  const newOffer = makeOffering("new", "0.000003");
  const config: SettlementConfig = {
    offerings: [oldOffer, newOffer],
    active: [
      { id: "old", revision: "r1" },
      { id: "new", revision: "r1" },
    ],
    methods: [recurringMethod],
    taxMode: "exclusive",
    reconcileLimitSeconds: 60,
    usageDelayLimitSeconds: 60,
  };
  const settlement = new Settlement(config);
  const start = "2026-12-12T00:00:00.000Z";
  await store.transact(organization, () =>
    settlement.open(
      true,
      "key_for_open_supp_old",
      "supp-open-old-digest",
      "supp-alw-old",
      {
        method: methodId,
        asset: "USD",
        maxAmount: "10",
      },
      start,
      true,
    ),
  );
  await store.transact(organization, () =>
    settlement.open(
      true,
      "key_for_open_supp_new",
      "supp-open-new-digest",
      "supp-alw-new",
      {
        method: methodId,
        asset: "USD",
        maxAmount: "10",
      },
      start,
      true,
    ),
  );
  const begin = await store.transact(organization, () =>
    settlement.preflight(
      organization,
      formId,
      { offering: { id: "old", revision: "r1" }, allowanceId: "supp-alw-old" },
      null,
      "create",
      false,
      start,
    ),
  );
  await store.transact(organization, () =>
    settlement.acceptBinding(
      "supp-resource",
      begin.settlement,
      start,
      begin.holdAmount,
      "supp-op",
      "create",
    ),
  );
  await store.transact(organization, () =>
    settlement.complete("supp-op", "supp-resource", true, start),
  );
  await store.transact(organization, () =>
    put("resource", "supp-resource", {
      resource: { createdAt: start, confirmed: { generation: 1, spec: {} } },
    }),
  );
  const boundary = "2026-12-12T00:00:30.000Z";
  await store.transact(organization, () =>
    settlement.switchBinding(
      organization,
      "supp-resource",
      formId,
      { offering: { id: "new", revision: "r1" }, allowanceId: "supp-alw-new" },
      boundary,
    ),
  );
  const measurement = {
    measurementId: "supp-boundary-reading",
    resourceUid: "supp-resource",
    componentId: "bytes",
    quantity: "6",
    periodStart: start,
    periodEnd: "2026-12-12T00:01:00.000Z",
    recordedAt: "2026-12-12T00:01:01.000Z",
  };
  const parts = [
    { periodStart: start, periodEnd: boundary, quantity: "3" },
    { periodStart: boundary, periodEnd: measurement.periodEnd, quantity: "3" },
  ];
  const split = await store.transact(organization, () =>
    settlement.recordMeteredParts(measurement, parts, measurement.recordedAt),
  );
  const point = await store.transact(organization, () =>
    settlement.recordMetered(
      {
        ...measurement,
        measurementId: "supp-boundary-point",
        quantity: "1",
        periodStart: boundary,
        periodEnd: boundary,
      },
      measurement.recordedAt,
    ),
  );
  check(
    JSON.stringify(split.map((row) => [row.allowanceId, row.offering.id, row.amount])) ===
      JSON.stringify([
        ["supp-alw-old", "old", "0.000001"],
        ["supp-alw-new", "new", "0.000003"],
      ]) &&
      point?.allowanceId === "supp-alw-new" &&
      point.amount === "0.000001",
    "meter readings split at the exact switch and the boundary point uses the new segment",
  );
  const rounded = await store.transact(organization, () =>
    settlement.recordMeteredParts(
      { ...measurement, measurementId: "supp-independent-rounding", quantity: "2" },
      [
        { periodStart: start, periodEnd: boundary, quantity: "1" },
        { periodStart: boundary, periodEnd: measurement.periodEnd, quantity: "1" },
      ],
      measurement.recordedAt,
    ),
  );
  check(
    JSON.stringify(rounded.map((row) => [row.allowanceId, row.amount])) ===
      JSON.stringify([
        ["supp-alw-old", "0.000001"],
        ["supp-alw-new", "0.000001"],
      ]),
    "each switch segment applies its own exact decimal ceiling",
  );

  // SETT-EXIT-01: a confirmed resource gets a full grace period after Allowance close.
  const stop = "2026-12-12T00:02:00.000Z";
  await store.transact(organization, () =>
    settlement.close(true, "key_for_close_supp_new", "supp-close-new-digest", "supp-alw-new", stop),
  );
  const binding = await store.transact(organization, () =>
    get<{ current: { exitDeadline: string | null } }>("settlement_binding", "supp-resource"),
  );
  check(
    binding?.current.exitDeadline === "2026-12-12T00:03:00.000Z",
    "confirmed resource gets the complete configured exit grace from close",
  );
  await standingLedgerContract(store, organization);
  await exitContract(store, organization);
}
