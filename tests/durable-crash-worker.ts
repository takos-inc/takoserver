import { DurableObject } from "cloudflare:workers";
import { RuntimeMeterAllocator } from "../src/billing/allocation.ts";
import { BillingLedger } from "../src/billing/ledger.ts";
import { collectPostpaidInvoice, type PaymentReceipt } from "../src/billing/payment.ts";
import type { Evidence, Job, Target } from "../src/core/model.ts";
import { Settlement } from "../src/settlement/domain.ts";
import type { Offering, PaymentMethod } from "../src/settlement/model.ts";
import { durableStore } from "../src/storage/durable.ts";
import { get, put } from "../src/storage/transaction.ts";
import { create, fixture, key, operation, target } from "./host-contract.ts";

interface Env {
  STORE: DurableObjectNamespace<CrashHarness>;
  EFFECT: Fetcher;
}
const organization = "crash-fixture";
const stages = ["accepted", "in-flight", "applied", "lost-effect"] as const;
const firstPeriod = "2026-01-31T12:30:00.000Z";
const secondPeriod = "2026-02-28T12:30:00.000Z";
const resourceUid = "standing-metered-resource";
const allowanceId = "standing-metered-allowance";
const methodId = "https://example.test/postpaid/1.0.0";
const formId = "https://example.test/standing-form/1.0.0";
const method: PaymentMethod = {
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
const offering: Offering = {
  id: "standing-metered",
  revision: "r1",
  form: formId,
  pricing: "metered",
  asset: "USD",
  taxMode: "exclusive",
  billingPrecision: 6,
  components: [
    {
      id: "units",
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
const settlement = new Settlement({
  offerings: [offering],
  active: [{ id: offering.id, revision: offering.revision }],
  methods: [method],
  taxMode: "exclusive",
  reconcileLimitSeconds: 60,
  usageDelayLimitSeconds: 60,
});

export class CrashHarness extends DurableObject<Env> {
  async run(action: string) {
    // Use a fixed Host clock so an overloaded test machine cannot move the
    // in-flight operation past its deadline until the explicit fence step.
    let instant = Date.parse("2026-12-12T00:00:00Z");
    const store = durableStore(this.ctx);
    const { host, principal } = await fixture(store, organization, 4, {
      operationTimeoutSeconds: 30,
      clock: () => instant,
    });
    const external = async (method: string, job: Job): Promise<Evidence> => {
      const result = await this.env.EFFECT.fetch(`https://fixture.invalid/${method}`, {
        method: "POST",
        body: JSON.stringify(job),
      });
      if (!result.ok) throw new Error("Test effect failed");
      return result.json<Evidence>();
    };
    const execution: Target = {
      ...target,
      execute: (job) => external("execute", job),
      reconcile: (job) => external("reconcile", job),
      fence: (job) => external("fence", job),
    };
    const pending = () => host.pending(organization);
    const read = async () =>
      Promise.all((await pending()).map((id) => host.operation(principal, id)));
    const accept = async () =>
      Promise.all(
        stages.map(async (stage) =>
          operation(await host.mutate(principal, key(stage), create(stage))),
        ),
      );
    const ledger = new BillingLedger(
      store,
      function* () {
        yield* get("fixture", "purchase");
        return { write: true, billing: true };
      },
      (_organization, period) => `https://billing.example/receipt/${Date.parse(period)}`,
    );
    const allocator = new RuntimeMeterAllocator(
      store,
      ledger,
      settlement,
      "test",
      () => "test-app",
    );
    const meterCycle = async (id: string, at: string, quantity: number, period: string) => {
      const end = new Date(Date.parse(at) + 60_000).toISOString();
      const reservation = await allocator.reserve(principal, organization, {
        id: `grant_${id}`,
        resourceUid,
        allowanceId,
        offering: { id: offering.id, revision: offering.revision },
        componentId: "units",
        maxQuantity: String(quantity),
        periodStart: at,
        periodEnd: end,
        reservedAt: at,
      });
      const measured = await allocator.record(
        organization,
        `grant_${id}`,
        {
          measurementId: `measurement_${id}`,
          resourceUid,
          componentId: "units",
          quantity: String(quantity),
          periodStart: at,
          periodEnd: end,
          recordedAt: end,
        },
        end,
      );
      if (
        reservation.periodStart !== period ||
        reservation.reservedMicros !== quantity ||
        measured.reservation.settledMicros !== quantity
      )
        throw new Error("Metered Resource usage did not settle in its anniversary period");
    };
    const payment = async (method: string, externalKey: string, total?: number) => {
      const response = await this.env.EFFECT.fetch(`https://fixture.invalid/${method}`, {
        method: "POST",
        body: JSON.stringify({ externalKey, total }),
      });
      if (!response.ok) throw new Error("Test receipt missing");
      return response.json<PaymentReceipt | null>();
    };
    const collect = (period: string, intent: string) =>
      collectPostpaidInvoice(ledger, principal, organization, period, intent, {
        lookup: (externalKey) => payment("lookup", externalKey),
        async collect(invoice, externalKey) {
          const result = await payment("collect", externalKey, invoice.totalMicros);
          if (!result) throw new Error("Expected a payment result");
          return result;
        },
      });
    if (action === "accept") {
      await ledger.consent(principal, organization, "test-consent", {
        currency: "USD",
        taxMode: "inclusive",
        minimumMicros: 1000000,
        maximumMicros: 2000000,
        priceVersion: "test",
        paymentMethodId: "test-payment",
      });
      await ledger.start(principal, organization, "test-start", "runtime", firstPeriod);
      await store.transact(organization, () =>
        settlement.open(
          true,
          "key_for_open_crash_standing",
          "crash-standing-digest",
          allowanceId,
          { method: methodId, asset: "USD", maxAmount: "10" },
          firstPeriod,
          true,
        ),
      );
      await store.transact(organization, () =>
        put("resource", resourceUid, {
          resource: {
            uid: resourceUid,
            createdAt: firstPeriod,
            confirmed: { generation: 1, spec: {} },
          },
        }),
      );
      await store.transact(organization, () =>
        settlement.switchBinding(
          organization,
          resourceUid,
          formId,
          { offering: { id: offering.id, revision: offering.revision }, allowanceId },
          firstPeriod,
        ),
      );
      await meterCycle("one", "2026-02-01T00:00:00.000Z", 1_000_000, firstPeriod);
      await ledger.close(principal, organization, firstPeriod, secondPeriod);
      return accept();
    }
    if (action === "interrupt") {
      const work = await accept();
      // The accepted-only operation stays untouched in the outbox.
      await Promise.all([
        collect(firstPeriod, "test-invoice-one"),
        ...work.slice(1).map((op) => host.dispatch(organization, op.id, execution)),
      ]);
      throw new Error("Interruption barrier returned early");
    }
    if (action === "read")
      return {
        ops: await read(),
        invoice: await ledger.invoice(principal, organization, firstPeriod),
      };
    if (action === "recover") {
      const originals = await accept();
      const lost = originals[3];
      if (!lost) throw new Error("Missing lost-effect operation");
      // Before leaseUntil (T0 + 15_000 for 30s timeout), the 3 interrupted operations remain leased
      // while the unclaimed accepted operation executes immediately.
      for (const op of originals) await host.dispatch(organization, op.id, execution);
      const leased = await read();
      if (leased.length !== 3)
        throw new Error(`Expected 3 leased operations before lease expiry, got ${leased.length}`);
      if ((await host.nextMaintenance(organization)) !== instant + 15_000)
        throw new Error("Expected nextMaintenance to report the outbox lease deadline");
      // Advance past the 15s delivery lease while remaining well before the 30s operation deadline.
      instant += 15_000;
      for (const op of leased) await host.dispatch(organization, op.id, execution);
      // A lost target effect has no definitive receipt. Reconciliation stays
      // pending until the explicit operation deadline, across repeated polls.
      await host.dispatch(organization, lost.id, execution);
      const stillUnknown = await host.operation(principal, lost.id);
      if (
        stillUnknown.status !== "pending" ||
        !stillUnknown.reconciling ||
        stillUnknown.effect !== "unknown"
      )
        throw new Error("Unknown target effect settled before deadline");
      const remaining = await read();
      instant += 15_000;
      for (const op of remaining) await host.dispatch(organization, op.id, execution);
      await host.dispatch(organization, lost.id, execution);
      const paid = await collect(firstPeriod, "test-invoice-one");
      const replay = await collect(firstPeriod, "test-invoice-one");
      const firstAllowance = await store.transact(organization, () =>
        settlement.allowance(true, allowanceId),
      );
      await meterCycle("two", "2026-03-01T00:00:00.000Z", 1_200_000, secondPeriod);
      const secondBefore = await ledger.close(
        principal,
        organization,
        secondPeriod,
        "2026-03-31T12:30:00.000Z",
      );
      const secondPaid = await collect(secondPeriod, "test-invoice-two");
      const secondReplay = await collect(secondPeriod, "test-invoice-two");
      const secondAllowance = await store.transact(organization, () =>
        settlement.allowance(true, allowanceId),
      );
      const summary = await store.transact(organization, () =>
        settlement.summary(true, organization, "2026-03-31T12:31:00.000Z"),
      );
      const resource = await store.transact(organization, () =>
        get<{ resource: { confirmed: { generation: number } | null } }>("resource", resourceUid),
      );
      const binding = await store.transact(organization, () =>
        get<{ current: { allowanceId: string } }>("settlement_binding", resourceUid),
      );
      const runtime = await ledger.view(principal, organization, "2026-03-31T12:31:00.000Z");
      return {
        remaining,
        terminal: await accept(),
        outbox: await pending(),
        paid,
        replay,
        firstAllowance,
        secondBefore,
        secondPaid,
        secondReplay,
        secondAllowance,
        summary,
        resourceConfirmed: resource?.resource.confirmed?.generation === 1,
        resourceBound: binding?.current.allowanceId === allowanceId,
        runtimeActive: runtime.active.runtime,
      };
    }
    throw new Error("Unknown fixture step");
  }
}
export default {
  async fetch(request: Request, env: Env) {
    const step = new URL(request.url).pathname.slice(1);
    return Response.json(await env.STORE.getByName(organization).run(step));
  },
};
