import { DurableObject } from "cloudflare:workers";
import { restoreUsage } from "./restore-usage.ts";
import { restoreWallet } from "./restore-wallet.ts";
import {
  buyer as walletBuyer,
  organization as walletOrganization,
  renewalFixture,
} from "./runtime-renewal-fixture.ts";
import { BillingLedger, type Invoice } from "../src/billing/ledger.ts";
import { collectPostpaidInvoice, type PaymentReceipt } from "../src/billing/payment.ts";
import { Host } from "../src/core/host.ts";
import { HostKeys, type Sealed } from "../src/core/keys.ts";
import type { Evidence, Target } from "../src/core/model.ts";
import { Settlement } from "../src/settlement/domain.ts";
import type { Offering, PaymentMethod } from "../src/settlement/model.ts";
import { durableStore } from "../src/storage/durable.ts";
import { get, put } from "../src/storage/transaction.ts";
import { create, form, key, operation, target } from "./host-contract.ts";

interface Env {
  STORE: DurableObjectNamespace<RestoreHarness>;
  EFFECT: Fetcher;
  KEY_MATERIAL: string;
  ARTIFACT_TEXT: string;
}
const organization = "restore-fixture";
const period = "2026-01-31T12:30:00.000Z";
const intent = "restore-checkpoint-payment";
const allowanceId = "checkpoint-allowance";
const methodId = "https://example.test/restore-postpaid/1.0.0";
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
  id: "checkpoint-metered",
  revision: "r1",
  form: form.form,
  pricing: "metered",
  asset: "USD",
  taxMode: "inclusive",
  billingPrecision: 6,
  components: [{ id: "create", kind: "action", action: "create", price: "0" }],
  exitGraceSeconds: 60,
  acceptedMethods: [methodId],
  termsUrl: "https://example.test/terms",
};
const settlement = new Settlement({
  offerings: [offering],
  active: [{ id: offering.id, revision: offering.revision }],
  methods: [method],
  taxMode: "inclusive",
  reconcileLimitSeconds: 60,
  usageDelayLimitSeconds: 60,
});

function bytes(hex: string): Uint8Array<ArrayBuffer> {
  if (!/^[a-f0-9]{64}$/u.test(hex)) throw new Error("Invalid backed key material");
  const result = new Uint8Array(32);
  for (let i = 0; i < 32; i++) result[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return result;
}
async function digest(value: string): Promise<string> {
  const hash = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
  );
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export class RestoreHarness extends DurableObject<Env> {
  async wallet(action: Parameters<typeof restoreWallet>[1]) {
    return restoreWallet(durableStore(this.ctx), action);
  }

  async walletAdmission() {
    // Read the same funded-service decision used by the account API. A copied
    // checkpoint alone cannot know about later cancellations at the source.
    const f = renewalFixture(durableStore(this.ctx));
    const at = "2026-02-14T00:00:04.000Z";
    return {
      management: await f.ledger.serviceFunded(walletBuyer, walletOrganization, "management", at),
      runtime: await f.ledger.serviceFunded(walletBuyer, walletOrganization, "runtime", at),
    };
  }

  async run(action: string, pendingId?: string) {
    const store = durableStore(this.ctx);
    const material = JSON.parse(this.env.KEY_MATERIAL) as {
      comparison: string;
      encryption: string;
    };
    const keys = await HostKeys.fromBytes(bytes(material.comparison), bytes(material.encryption));
    const principal = { organization, actor: "owner", sessionId: null };
    const authorize = function* () {
      yield* get("restore-test", "authorize");
      return { write: true, billing: true };
    };
    const host = new Host({ store, keys, forms: [form], capacity: 4, authorize });
    const ledger = new BillingLedger(store, authorize);
    const usage = restoreUsage(ledger, principal);
    const external = async (path: string, body: unknown) => {
      const response = await this.env.EFFECT.fetch(`https://fixture.invalid/${path}`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error("Synthetic witness unavailable");
      return response.json();
    };
    const reconciliation: Target = {
      ...target,
      async execute() {
        throw new Error("Checkpoint restore must not execute an uncertain operation");
      },
      reconcile: (job) =>
        external("operation/lookup", { operationId: job.operationId }) as Promise<Evidence>,
    };
    const uncertainTarget: Target = {
      ...reconciliation,
      async execute(job) {
        await external("operation/apply", { operationId: job.operationId });
        throw new Error("Synthetic response loss after external operation effect");
      },
    };
    const rail = {
      lookup: (externalKey: string) =>
        external("payment/lookup", { externalKey }) as Promise<PaymentReceipt | null>,
      collect: (invoice: Invoice, externalKey: string) =>
        external("payment/collect", {
          externalKey,
          totalMicros: invoice.totalMicros,
        }) as Promise<PaymentReceipt>,
    };
    const snapshot = async () => {
      const confirmedId = await store.transact(organization, () =>
        get<string>("restore-test", "confirmed"),
      );
      const pendingOperationId = await store.transact(organization, () =>
        get<string>("restore-test", "pending"),
      );
      if (!confirmedId || !pendingOperationId) throw new Error("Missing checkpoint IDs");
      const completed = await host.operation(principal, confirmedId);
      const resource = await host.read(principal, completed.resourceUid);
      const pending = await host.operation(principal, pendingOperationId);
      const invoice = await ledger.invoice(principal, organization, period);
      const account = await ledger.view(principal, organization, "2026-03-01T00:00:00.000Z");
      const allowance = await store.transact(organization, () =>
        settlement.allowance(true, allowanceId),
      );
      const sealed = await store.transact(organization, () =>
        get<Sealed>("restore-test", "sealed"),
      );
      if (!sealed) throw new Error("Backed key ciphertext missing");
      const opened = await keys.open(organization, "checkpoint-secret", sealed);
      const storedDigest = await store.transact(organization, () =>
        get<string>("restore-test", "artifact-digest"),
      );
      return {
        confirmedId,
        pendingOperationId,
        completedStatus: completed.status,
        confirmedGeneration: resource.confirmed?.generation ?? null,
        pendingStatus: pending.status,
        pendingReconciling: pending.reconciling,
        pendingEffect: pending.effect,
        outbox: await host.pending(organization),
        invoicePayment: invoice.payment,
        usage: await usage.read(invoice),
        invoiceIntent: invoice.paymentIntentKey,
        runtimeActive: account.active.runtime,
        allowanceStatus: allowance.status,
        sealedToken: opened.token,
        artifactDigest: await digest(this.env.ARTIFACT_TEXT),
        storedDigest,
        laterMarker: await store.transact(organization, () => get<string>("restore-test", "later")),
      };
    };

    if (action === "seed") {
      const completed = operation(
        await host.mutate(principal, key("checkpoint-completed"), create("checkpoint-completed")),
      );
      await host.dispatch(organization, completed.id, target);
      const pending = operation(
        await host.mutate(principal, key("checkpoint-pending"), create("checkpoint-pending")),
      );
      await host.dispatch(organization, pending.id, uncertainTarget);
      await ledger.consent(principal, organization, "checkpoint-consent", {
        currency: "USD",
        taxMode: "inclusive",
        minimumMicros: 1_000_000,
        maximumMicros: 2_000_000,
        priceVersion: "checkpoint-v1",
        paymentMethodId: "synthetic-postpaid",
      });
      await ledger.start(principal, organization, "checkpoint-start", "runtime", period);
      await usage.seed("checkpoint-v1", period);
      await ledger.preparePayment(principal, organization, period, intent);
      await store.transact(organization, () =>
        settlement.open(
          true,
          "key_for_checkpoint_allowance",
          "checkpoint-allowance-digest",
          allowanceId,
          { method: methodId, asset: "USD", maxAmount: "10" },
          period,
          true,
        ),
      );
      const sealed = await keys.seal(organization, "checkpoint-secret", {
        token: "checkpoint-key-proof",
      });
      const artifactDigest = await digest(this.env.ARTIFACT_TEXT);
      await store.transact(organization, function* () {
        yield* put("restore-test", "confirmed", completed.id);
        yield* put("restore-test", "pending", pending.id);
        yield* put("restore-test", "sealed", sealed);
        yield* put("restore-test", "artifact-digest", artifactDigest);
      });
      return snapshot();
    }
    if (action === "source-later") {
      if (!pendingId) throw new Error("Missing pending operation ID");
      const uncertain = await host.operation(principal, pendingId);
      if (
        uncertain.status !== "pending" ||
        !uncertain.reconciling ||
        uncertain.effect !== "unknown"
      ) {
        throw new Error("Lost operation reply must remain pending and uncertain");
      }
      await collectPostpaidInvoice(ledger, principal, organization, period, intent, {
        ...rail,
        async collect(invoice, externalKey) {
          await rail.collect(invoice, externalKey);
          throw new Error("Synthetic response loss after external payment effect");
        },
      });
      const uncertainInvoice = await ledger.invoice(principal, organization, period);
      if (uncertainInvoice.payment !== "pending") {
        throw new Error("Lost payment reply must leave the invoice pending");
      }
      await store.transact(organization, () => put("restore-test", "later", "source-only"));
      return snapshot();
    }
    if (action === "read") return snapshot();
    if (action === "resume") {
      const state = await snapshot();
      return {
        allowed:
          state.outbox.length === 0 &&
          state.invoicePayment === "paid" &&
          state.usage.following.reservedMicros === 0,
        reason: "reconciliation-required",
      };
    }
    if (action === "reconcile") {
      if (!pendingId) throw new Error("Missing pending operation ID");
      await host.dispatch(organization, pendingId, reconciliation);
      await collectPostpaidInvoice(ledger, principal, organization, period, intent, {
        ...rail,
        async collect() {
          throw new Error("Reconciliation must not collect an unseen payment");
        },
      });
      const current = await snapshot();
      if (current.outbox.length || current.invoicePayment !== "paid")
        return { ...current, postRestoreOperationId: null, replayedOperationId: null };
      await usage.reconcile();
      const resumed = operation(
        await host.mutate(
          principal,
          key("restore-after-reconcile"),
          create("restore-after-reconcile"),
        ),
      );
      await host.dispatch(organization, resumed.id, target);
      const replayed = operation(
        await host.mutate(
          principal,
          key("restore-after-reconcile"),
          create("restore-after-reconcile"),
        ),
      );
      return {
        ...(await snapshot()),
        postRestoreOperationId: resumed.id,
        replayedOperationId: replayed.id,
      };
    }
    throw new Error("Unknown restore action");
  }
}

export default {
  async fetch(request: Request, env: Env) {
    const action = new URL(request.url).pathname.slice(1);
    if (action.startsWith("wallet/")) {
      const step = action.slice("wallet/".length);
      if (step === "admission") {
        return Response.json(await env.STORE.getByName(walletOrganization).walletAdmission());
      }
      if (step !== "seed" && step !== "read" && step !== "reconcile" && step !== "verify") {
        throw new Error("Unknown wallet action");
      }
      return Response.json(await env.STORE.getByName(walletOrganization).wallet(step));
    }
    const body = (await request.json().catch(() => ({}))) as { pendingId?: string };
    const result = await env.STORE.getByName(organization).run(action, body.pendingId);
    const denied = action === "resume" && "allowed" in result && !result.allowed;
    return Response.json(result, { status: denied ? 409 : 200 });
  },
};
