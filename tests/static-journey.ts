import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BillingLedger,
  Host,
  HostKeys,
  Settlement,
  SubscriptionCheckout,
  type Authorize,
  type Mutation,
  type Offering,
  type PaymentMethod,
  type Principal,
  type Store,
} from "../src/index.ts";
import { FileAssets } from "../src/edge/files.ts";
import { removeAssetFixture } from "./file-asset-fixture.ts";
import { staticCatalog } from "../src/edge/slots.ts";
import { createStaticTarget, staticIngress } from "../src/edge/static-runtime.ts";
import {
  MODULE_WORKER_FORM,
  STATIC_ASSET_BUNDLE_FORM,
  WORKER_DEPLOYMENT_FORM,
  WORKER_ENDPOINT_FORM,
  WORKER_VERSION_FORM,
} from "../src/edge/static-forms.ts";
import { key, operation, rejectCode } from "./host-contract.ts";
import { get } from "../src/storage/transaction.ts";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const ref = (resourceUid: string) => ({ resourceUid });

export async function staticJourney(backend: Store, restart: () => Promise<Store>) {
  const root = await mkdtemp(join(tmpdir(), "takoserver-site-"));
  try {
    const organization = "site-owner";
    const p: Principal = { organization, actor: "buyer", sessionId: null };
    let now = "2026-01-01T00:00:00.000Z";
    const clock = () => Date.parse(now);
    const keys = await HostKeys.fromBytes(new Uint8Array(32).fill(4), new Uint8Array(32).fill(5));
    const authorize: Authorize = function* () {
      yield* get("test", "rights");
      return { write: true, billing: true };
    };
    const method: PaymentMethod = {
      method: "https://example.test/postpaid/1.0.0",
      asset: "USD",
      billingModel: "postpaid",
      minAmount: "0.01",
      maxAmount: "10",
      supportsStanding: true,
      maxWindowSeconds: 86400,
      supportsTopUp: true,
      refundPolicy: "none",
      autonomous: true,
    };
    // Only a closed test Host opts in. There is no discovery handler for the incomplete catalog.
    const forms = staticCatalog.map((f) => ({ ...f, listed: true }));
    const offers: Offering[] = forms.map((f, i) => {
      const paid = f.form === WORKER_DEPLOYMENT_FORM;
      return {
        id: `test-${i}`,
        revision: "one",
        form: f.form,
        pricing: paid ? "metered" : "free",
        asset: "USD",
        taxMode: "inclusive",
        billingPrecision: 6,
        components: paid
          ? [
              { id: "create", kind: "action", action: "create", price: "0.75" },
              { id: "update", kind: "action", action: "update", price: "1" },
            ]
          : [],
        exitGraceSeconds: 86400,
        acceptedMethods: paid ? [method.method] : [],
        termsUrl: "https://example.test/terms",
      };
    });
    const profile = new Settlement({
      offerings: offers,
      active: offers.map(({ id, revision }) => ({ id, revision })),
      methods: [method],
      taxMode: "inclusive",
      reconcileLimitSeconds: 60,
      usageDelayLimitSeconds: 60,
    });
    const checkout = new SubscriptionCheckout(backend, authorize, {
      now: () => now,
      management: () => ({
        priceVersion: "test-prices",
        runnerUnit: "run",
        stateUnit: "MiB-hour",
        runnerUnitMicros: 500000,
        stateUnitMicros: 25,
      }),
      terms: () => ({
        currency: "USD",
        taxMode: "inclusive",
        minimumMicros: 2_000_000,
        priceVersion: "test-prices",
        billingPeriod: "utc-monthly-anniversary",
      }),
      runtime: {
        domain: profile,
        method: method.method,
        hostOrigin: "https://host.example",
        backingConfirmed: function* () {
          yield* get("test", "payment");
          return true;
        },
      },
      paymentMethodUsable: function* () {
        yield* get("test", "payment");
        return true;
      },
    });
    const order = await checkout.quote(p, organization, {
      services: ["management", "runtime"],
      paymentMethodId: "test-method",
      maximumMicros: 3000000,
    });
    const approval = {
      orderId: order.id,
      accepted: true as const,
      services: order.services,
      terms: order.terms,
      consent: order.consent,
    };
    await checkout.approve(p, organization, approval);
    await checkout.approve(p, organization, approval);
    const allowance = await checkout.runtimeAuthorization(p, organization);
    assert.equal(allowance.maximumAmount, "3");
    const sourceData = new Map<string, string>();
    let fetches = 0;
    function bundle(version: string, corrupt = false) {
      const url = `https://assets.example/${version}/manifest.json`;
      const file = `https://assets.example/${version}/index.html`;
      const content = JSON.stringify({
        files: [{ path: "index.html", mediaType: "text/html", url: file, sha256: hash(version) }],
      });
      sourceData.set(url, content);
      sourceData.set(file, corrupt ? "corrupt" : version);
      return { artifact: { url, sha256: hash(content) } };
    }
    const source = {
      async admit() {
        return "public" as const;
      },
      async request(url: URL) {
        fetches++;
        return new Response(sourceData.get(url.href) ?? null, {
          status: sourceData.has(url.href) ? 200 : 404,
        });
      },
    };
    let managementAllowed = true;
    async function compose(db: Store) {
      const storage = await FileAssets.open(root);
      // This wrapper is disconnected while testing the serving path.
      const control: Store = {
        transact(owner, run) {
          if (!managementAllowed) throw new Error("management is offline");
          return db.transact(owner, run);
        },
      };
      const ledger = new BillingLedger(control, authorize);
      const host = new Host({
        keys,
        store: control,
        forms,
        capacity: 32,
        profile,
        authorize,
        clock,
        accounting: { ledger, priceVersion: "test-prices", appFor: () => "site" },
      });
      const plane = { selector: db, partition: "site-selector", storage };
      const target = createStaticTarget({
        ...plane,
        source,
        organization,
        suffix: "apps.example",
        ready: async () => true,
        now: clock,
      });
      return { host, ledger, target, serve: staticIngress(plane) };
    }
    let runtime = await compose(backend);
    const charge = {
      service: "management",
      meter: "hosted-runner",
      id: "first-run",
      appId: "site",
      priceVersion: "test-prices",
      amountMicros: 500000,
      at: now,
    } as const;
    await runtime.ledger.reserve(p, organization, charge);
    await runtime.ledger.settle(p, organization, charge.id, charge.amountMicros, now);
    function create(name: string, form: string, spec: Record<string, unknown>) {
      const offer = offers.find((o) => o.form === form);
      assert(offer);
      const settlement = {
        offering: { id: offer.id, revision: offer.revision },
        allowanceId: offer.pricing === "free" ? null : allowance.id,
      };
      return runtime.host
        .mutate(p, key(name), { action: "create", body: { name, form, spec, settlement } })
        .then(operation);
    }
    async function apply(name: string, form: string, spec: Record<string, unknown>) {
      const op = await create(name, form, spec);
      await runtime.host.dispatch(organization, op.id, runtime.target);
      assert.equal((await runtime.host.operation(p, op.id)).status, "succeeded", name);
      return op.resourceUid;
    }
    const worker = ref(await apply("site", MODULE_WORKER_FORM, {}));
    async function version(id: string) {
      const uid = await apply("assets-" + id, STATIC_ASSET_BUNDLE_FORM, bundle(id));
      return apply("version-" + id, WORKER_VERSION_FORM, {
        worker,
        handlers: [],
        assets: { bundle: ref(uid), runWorkerFirst: false, notFoundHandling: "none" },
      });
    }
    const first = await version("first");
    const deploy = (uid: string) => ({
      worker,
      versions: [{ workerVersion: ref(uid), weight: 10000 }],
    });
    const deployment = await apply("deploy", WORKER_DEPLOYMENT_FORM, deploy(first));
    await rejectCode(
      create("duplicate", WORKER_DEPLOYMENT_FORM, deploy(first)),
      "dependency-conflict",
    );
    const endpoint = await apply("entry", WORKER_ENDPOINT_FORM, { worker });
    await rejectCode(
      create("duplicate-route", WORKER_ENDPOINT_FORM, { worker }),
      "dependency-conflict",
    );
    const url = (await runtime.host.read(p, endpoint)).output.url;
    assert.equal(typeof url, "string");
    const request = () => new Request(String(url));
    assert.equal(await (await runtime.serve(request())).text(), "first");
    assert.equal((await runtime.serve(new Request(`${url}missing`))).status, 404);
    await rejectCode(
      runtime.host.mutate(p, key("early-delete"), {
        action: "delete",
        uid: deployment,
        generation: 1,
      }),
      "dependency-conflict",
    );
    const invalid = await create("bad", STATIC_ASSET_BUNDLE_FORM, bundle("bad", true));
    await runtime.host.dispatch(organization, invalid.id, runtime.target);
    assert.equal((await runtime.host.operation(p, invalid.id)).status, "failed");
    assert.equal(await (await runtime.serve(request())).text(), "first");
    const second = await version("second");
    const next: Mutation = {
      action: "update",
      uid: deployment,
      generation: 1,
      body: { spec: deploy(second) },
    };
    const op = operation(await runtime.host.mutate(p, key("upgrade"), next));
    assert.equal(await (await runtime.serve(request())).text(), "first");
    await runtime.host.dispatch(organization, op.id, {
      ...runtime.target,
      async execute(job, inputs) {
        await runtime.target.execute(job, inputs);
        throw new Error("lost selector acknowledgement");
      },
    });
    assert.equal((await runtime.host.operation(p, op.id)).status, "pending");
    assert.equal(await (await runtime.serve(request())).text(), "second");
    const after = await restart();
    runtime = await compose(after);
    await runtime.host.dispatch(organization, op.id, runtime.target);
    assert.equal((await runtime.host.operation(p, op.id)).status, "succeeded");
    assert.equal(operation(await runtime.host.mutate(p, key("upgrade"), next)).id, op.id);
    now = "2026-01-01T00:00:10.000Z";
    await runtime.ledger.stop(p, organization, "stop-management", "management", now);
    managementAllowed = false;
    sourceData.clear();
    const before = fetches;
    assert.equal(await (await runtime.serve(request())).text(), "second");
    assert.equal(fetches, before);
    managementAllowed = true;
    now = "2026-02-01T00:00:00.000Z";
    const invoice = await runtime.ledger.close(p, organization, "2026-01-01T00:00:00.000Z", now);
    assert.equal(invoice.totalMicros, 2250000);
    assert.equal(invoice.lines.length, 3);
    assert.equal((await runtime.ledger.view(p, organization, now)).active.management, false);
    assert.equal(await (await runtime.serve(request())).text(), "second");
    const del = operation(
      await runtime.host.mutate(p, key("delete-route"), {
        action: "delete",
        uid: endpoint,
        generation: 1,
      }),
    );
    await runtime.host.dispatch(organization, del.id, runtime.target);
    assert.equal((await runtime.serve(request())).status, 404);
    const remove = operation(
      await runtime.host.mutate(p, key("delete-deploy"), {
        action: "delete",
        uid: deployment,
        generation: 2,
      }),
    );
    await runtime.host.dispatch(organization, remove.id, runtime.target);
    assert.equal(
      (await runtime.host.read(p, worker.resourceUid, runtime.target)).observed.ready,
      false,
    );
  } finally {
    await removeAssetFixture(root);
  }
}
