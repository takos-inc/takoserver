import type { BillingLedger, Invoice, UsageBreakdown } from "../src/billing/ledger.ts";
import type { Principal } from "../src/core/access.ts";

// One closed invoice with usage above the minimum, followed by a hold
// whose final reading is available only during the recovery drill.
const at = "2026-02-01T00:00:00.000Z";
const later = "2026-03-01T00:00:00.000Z";
const measured = "2026-03-01T00:01:00.000Z";
const runtime = { service: "runtime", meter: "resource", appId: "restore-app" } as const;

function breakdown({ usageMicros, reservedMicros, byService, byApp }: UsageBreakdown) {
  return { usageMicros, reservedMicros, byService, byApp };
}
export function restoreUsage(ledger: BillingLedger, principal: Principal) {
  const org = principal.organization;
  const posted = () => ledger.settle(principal, org, "restore-posted", 1_250_000, at);
  const outstanding = () => ledger.settle(principal, org, "restore-held", 200_000, measured);
  return {
    async seed(priceVersion: string, periodStart: string) {
      await ledger.reserve(principal, org, {
        ...runtime,
        id: "restore-posted",
        priceVersion,
        at,
        amountMicros: 1_500_000,
      });
      await posted();
      await ledger.close(principal, org, periodStart, "2026-02-28T12:30:00.000Z");
      await ledger.reserve(principal, org, {
        ...runtime,
        id: "restore-held",
        priceVersion,
        at: later,
        amountMicros: 350_000,
      });
    },
    async read(invoice: Invoice) {
      const { usageMicros, totalMicros, minimumAdjustmentMicros, lines, lineCount, nextLine } =
        invoice;
      return {
        invoice: { usageMicros, totalMicros, minimumAdjustmentMicros, lines, lineCount, nextLine },
        details: await ledger.invoiceLines(principal, org, invoice.periodStart),
        closed: breakdown(await ledger.usageBreakdown(principal, org, at)),
        following: breakdown(await ledger.usageBreakdown(principal, org, later)),
      };
    },
    async reconcile() {
      // Reuse the original IDs, including the closed-period settlement.
      // Do not reserve again: a missing hold must fail recovery.
      await posted();
      await outstanding();
      await outstanding();
    },
  };
}

export function expectedUsage(reconciled: boolean) {
  const totals = (usageMicros: number, reservedMicros: number) => ({
    usageMicros,
    reservedMicros,
    byService: {
      management: { usageMicros: 0, reservedMicros: 0 },
      runtime: { usageMicros, reservedMicros },
    },
    byApp: { "restore-app": { usageMicros, reservedMicros } },
  });
  const lines = [
    {
      operationId: "restore-posted",
      service: "runtime",
      meter: "resource",
      appId: "restore-app",
      amountMicros: 1_250_000,
    },
  ];
  return {
    details: { lines, nextLine: null },
    invoice: {
      usageMicros: 1_250_000,
      totalMicros: 1_250_000,
      minimumAdjustmentMicros: 0,
      lineCount: 1,
      nextLine: null,
      lines,
    },
    closed: totals(1_250_000, 0),
    following: reconciled ? totals(200_000, 0) : totals(0, 350_000),
  };
}
