import { BillingLedger } from "../src/billing/ledger.ts";
import { collectPostpaidInvoice, type PaymentReceipt } from "../src/billing/payment.ts";
import { get } from "../src/storage/transaction.ts";
import { DurableObject } from "cloudflare:workers";
import type { Evidence, Job, Target } from "../src/core/model.ts";
import { durableStore } from "../src/storage/durable.ts";
import { create, fixture, key, operation, target } from "./host-contract.ts";

interface Env {
  STORE: DurableObjectNamespace<CrashHarness>;
  EFFECT: Fetcher;
}
const organization = "crash-fixture";
const stages = ["accepted", "in-flight", "applied"] as const;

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
      const result = await this.env.EFFECT.fetch("https://fixture.invalid/" + method, {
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
    const ledger = new BillingLedger(store, function* () {
      yield* get("fixture", "purchase");
      return { write: true, billing: true };
    });
    const period = "2026-01-31T12:30:00.000Z";
    const payment = async (method: string, externalKey: string, total?: number) => {
      const response = await this.env.EFFECT.fetch("https://fixture.invalid/" + method, {
        method: "POST",
        body: JSON.stringify({ externalKey, total }),
      });
      if (!response.ok) throw new Error("Test receipt missing");
      return response.json<PaymentReceipt | null>();
    };
    const collect = () =>
      collectPostpaidInvoice(ledger, principal, organization, period, "test-invoice", {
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
      await ledger.start(principal, organization, "test-start", "runtime", period);
      await ledger.close(principal, organization, period, "2026-02-28T12:30:00.000Z");
      return accept();
    }
    if (action === "interrupt") {
      const work = await accept();
      // The accepted-only operation stays untouched in the outbox.
      await Promise.all([
        collect(),
        ...work.slice(1).map((op) => host.dispatch(organization, op.id, execution)),
      ]);
      throw new Error("Interruption barrier returned early");
    }
    if (action === "read")
      return { ops: await read(), invoice: await ledger.invoice(principal, organization, period) };
    if (action === "recover") {
      const originals = await accept();
      for (const op of originals) await host.dispatch(organization, op.id, execution);
      const remaining = await read();
      instant += 30_000;
      for (const op of remaining) await host.dispatch(organization, op.id, execution);
      return {
        remaining,
        terminal: await accept(),
        outbox: await pending(),
        paid: await collect(),
        replay: await collect(),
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
