import { describe, expect, test } from "bun:test";
import {
  type AccountPageOptions,
  type AccountPageSession,
  createAccountPage,
} from "../src/billing/account-page.ts";
import {
  type CheckoutCatalog,
  type CheckoutTerms,
  SubscriptionCheckout,
} from "../src/billing/checkout.ts";
import { type AccountAuthentication, createAccountApi } from "../src/billing/http.ts";
import { BillingLedger } from "../src/billing/ledger.ts";
import type { Authorize, Grants, Principal } from "../src/core/access.ts";
import { Problem } from "../src/core/problem.ts";
import {
  EDGE_V2_KV_NAMESPACE_FORM,
  EDGE_V2_OBJECT_BUCKET_FORM,
  EDGE_V2_QUEUE_CONSUMER_FORM,
  EDGE_V2_QUEUE_FORM,
  EDGE_V2_SQLITE_DATABASE_FORM,
  EDGE_V2_SQLITE_MIGRATION_FORM,
  EDGE_V2_WORKER_FORM,
} from "../src/edge-v2/catalog.ts";
import {
  COMPUTE_CPU_MS_METER,
  EDGE_REQUESTS_METER,
  STORAGE_BYTE_SECONDS_METER,
  STORAGE_READS_METER,
  STORAGE_WRITES_METER,
} from "../src/edge-v2/meters.ts";
import { get, put } from "../src/storage/transaction.ts";
import { memoryStore } from "./memory.ts";

const pageUrl = "https://host.example/account";
const apiBaseUrl = "https://host.example/api/v1";
const csrfToken = "server-session-csrf-token-0123456789";
const start = "2026-12-12T10:00:00.000Z";
const principal: Principal = { organization: "acme", actor: "owner", sessionId: null };
const terms: CheckoutCatalog = {
  currency: "USD",
  taxMode: "inclusive",
  minimumMicros: 2_000_000,
  priceVersion: "mock-1",
  billingPeriod: "utc-monthly-anniversary",
};
const authorize: Authorize = function* (p) {
  const rights = yield* get<Grants>("test-grants", p.actor);
  if (!rights) throw new Problem(403, "forbidden");
  return rights;
};

async function fixture(runnerOnly = false, paymentSandbox = false, dataKeptDays?: number) {
  const store = memoryStore();
  await store.transact("acme", function* () {
    yield* put("test-grants", "owner", { write: true, billing: true });
  });
  let now = start;
  let catalog: CheckoutCatalog = { ...terms };
  let runnerUnitMicros = 10_000;
  let orderId = 0;
  let eligible = true;
  let failContext = false;
  let session: AccountPageSession | null = {
    audience: "web",
    organizationLabel: "Acme <研究>",
    csrfToken,
    paymentMethod: { id: "mock-pm", label: "カード **** 4242 <安全>" },
  };
  const checkout = new SubscriptionCheckout(store, authorize, {
    management: () => {
      const runner = {
        priceVersion: catalog.priceVersion,
        runnerUnit: "Runner-minute",
        runnerUnitMicros,
      };
      return runnerOnly ? runner : { ...runner, stateUnit: "MiB-hour", stateUnitMicros: 20_000 };
    },
    terms: () => catalog,
    get collection() {
      return catalog.collectionMode === "threshold-v1"
        ? { maximumUncollectedMicros: 15_000_000 }
        : undefined;
    },
    paymentMethodUsable: function* (_p, _org, id) {
      yield* get("test-payment", id);
      return eligible && id === "mock-pm";
    },
    now: () => now,
    newOrderId: () => `order-${++orderId}`,
  });
  const ledger = new BillingLedger(store, authorize);
  const seen: string[] = [];
  let decorateOrder:
    | "allowance"
    | "runtime"
    | "grouped"
    | "legacy"
    | "tampered"
    | "edge"
    | "edge-units"
    | "edge-unaligned"
    | "edge-revisions"
    | "custom-unit"
    | null = null;
  let rateDescription: AccountPageOptions["rateDescription"];
  let decorateUsage = false;
  const api = createAccountApi({
    baseUrl: apiBaseUrl,
    checkout,
    ledger,
    now: () => now,
    authenticate: async (): Promise<AccountAuthentication | null> =>
      session?.audience === "web"
        ? { principal, audience: "web", credential: "cookie", csrfToken: session.csrfToken }
        : session?.audience === "mobile-read"
          ? { principal, audience: "mobile-read", credential: "bearer" }
          : null,
  });
  const page = createAccountPage({
    paymentSandbox,
    pageUrl,
    apiBaseUrl,
    authenticate: async () => session,
    rateDescription: (offer, component) => rateDescription?.(offer, component),
    ...(dataKeptDays ? { dataKeptDays } : {}),
    apiFetch: async (apiRequest) => {
      const headers = new Headers(apiRequest.headers);
      if (session?.audience === "web") headers.set("Cookie", "session=trusted");
      else headers.set("Authorization", `Bearer ${"a".repeat(43)}`);
      const request = new Request(apiRequest, { headers });
      seen.push(`${request.method} ${new URL(request.url).pathname}`);
      if (failContext && new URL(request.url).pathname.endsWith("/checkout-context"))
        throw new Error("fixture unavailable");
      const result = await api(request);
      if (
        decorateUsage &&
        request.method === "GET" &&
        new URL(request.url).pathname.endsWith("/usage") &&
        result.ok
      ) {
        const value = (await result.json()) as { byApp: Record<string, unknown> };
        value.byApp["<img src=x onerror=alert(1)>"] = {
          usageMicros: 0,
          reservedMicros: 0,
        };
        return Response.json(value);
      }
      if (
        decorateOrder &&
        request.method === "GET" &&
        new URL(request.url).pathname.includes("/orders/") &&
        result.ok
      ) {
        const value = (await result.json()) as {
          order: { terms: CheckoutTerms };
          state: "pending" | "expired" | "approved";
        };
        if (decorateOrder === "allowance") {
          value.order.terms.runtimeAllowance = {
            method: "https://method.example/postpaid?x=<tag>",
            asset: "USD",
            maximumAmount: "10.00000000",
          };
        } else if (decorateOrder === "legacy") {
          const { rates: _rates, ...base } = value.order.terms as CheckoutTerms & {
            rates: unknown;
          };
          value.order.terms = {
            ...base,
            prices: {
              management: { unit: "Runner", unitMicros: 10_000 },
              runtime: { unit: "Resource", unitMicros: 20_000 },
            },
          } as CheckoutTerms;
          if (value.state === "pending") value.state = "expired";
        } else if (
          (decorateOrder === "edge-units" || decorateOrder === "edge-unaligned") &&
          "rates" in value.order.terms
        ) {
          const metered = (id: string, meter: string, unitQuantity = "1000000") => ({
            id,
            kind: "metered" as const,
            meter,
            unitQuantity,
            unitPrice: "0.10000000",
          });
          value.order.terms.rates.runtime = [
            {
              id: "db",
              revision: "r1",
              form: EDGE_V2_SQLITE_DATABASE_FORM,
              billingPrecision: 6 as const,
              components: [
                metered("read", STORAGE_READS_METER),
                metered(
                  "storage",
                  STORAGE_BYTE_SECONDS_METER,
                  decorateOrder === "edge-unaligned" ? "2592000000000001" : "2592000000000000",
                ),
                metered("write", STORAGE_WRITES_METER),
              ],
            },
            {
              id: "migration",
              revision: "r1",
              form: EDGE_V2_SQLITE_MIGRATION_FORM,
              billingPrecision: 6 as const,
              components: [metered("write", STORAGE_WRITES_METER)],
            },
            {
              id: "kv",
              revision: "r1",
              form: EDGE_V2_KV_NAMESPACE_FORM,
              billingPrecision: 6 as const,
              components: [metered("read", STORAGE_READS_METER)],
            },
            {
              id: "queue",
              revision: "r1",
              form: EDGE_V2_QUEUE_FORM,
              billingPrecision: 6 as const,
              components: [metered("write", STORAGE_WRITES_METER)],
            },
            {
              id: "consumer",
              revision: "r1",
              form: EDGE_V2_QUEUE_CONSUMER_FORM,
              billingPrecision: 6 as const,
              components: [metered("read", STORAGE_READS_METER)],
            },
            {
              id: "bucket",
              revision: "r1",
              form: EDGE_V2_OBJECT_BUCKET_FORM,
              billingPrecision: 6 as const,
              components: [metered("read", STORAGE_READS_METER)],
            },
          ].sort((a, b) => a.id.localeCompare(b.id));
        } else if (decorateOrder === "edge-revisions" && "rates" in value.order.terms) {
          value.order.terms.rates.runtime = ["r1", "r2", "r3"].map((revision) => ({
            id: `kv-${revision}`,
            revision,
            form: EDGE_V2_KV_NAMESPACE_FORM,
            billingPrecision: 6 as const,
            components: [
              {
                id: "read",
                kind: "metered" as const,
                meter: STORAGE_READS_METER,
                unitQuantity: "1000000",
                unitPrice: "0.10000000",
              },
            ],
          }));
        } else if (decorateOrder === "custom-unit" && "rates" in value.order.terms) {
          value.order.terms.rates.runtime = [
            {
              id: "custom",
              revision: "r1",
              form: "https://example.com/forms/custom",
              billingPrecision: 6,
              components: [
                {
                  id: "read",
                  kind: "metered",
                  meter: STORAGE_READS_METER,
                  unitQuantity: "1000000",
                  unitPrice: "0.10000000",
                },
              ],
            },
          ];
        } else if (decorateOrder === "edge" && "rates" in value.order.terms) {
          value.order.terms.rates.runtime = [
            {
              id: "worker-offer",
              revision: "revision-edge-2",
              form: EDGE_V2_WORKER_FORM,
              billingPrecision: 6,
              components: [
                {
                  id: "m1",
                  kind: "metered",
                  meter: EDGE_REQUESTS_METER,
                  unitQuantity: "1000000",
                  unitPrice: "0.75000000",
                },
                {
                  id: "m2",
                  kind: "metered",
                  meter: COMPUTE_CPU_MS_METER,
                  unitQuantity: "1000000",
                  unitPrice: "0.12500000",
                },
              ],
            },
          ];
        } else if (decorateOrder === "runtime" && "rates" in value.order.terms) {
          value.order.terms.rates.runtime = [
            {
              id: "runtime-offer",
              revision: "revision-2",
              form: "Form <img>",
              billingPrecision: 6,
              components: [
                {
                  id: "cpu",
                  kind: "metered",
                  meter: "CPU <tag>",
                  unitQuantity: "3",
                  unitPrice: "0.12345678",
                },
                { id: "create", kind: "action", action: "create", price: "2.12345678" },
              ],
            },
          ];
        } else if (decorateOrder === "grouped" && "rates" in value.order.terms) {
          value.order.terms.rates.runtime = Array.from({ length: 4 }, (_, i) => ({
            id: `offer-${i}`,
            revision: `r${i}`,
            form: i === 3 ? "other" : "worker",
            billingPrecision: 6,
            components: [
              {
                id: "fetch",
                kind: "metered",
                meter: "requests",
                unitQuantity: i === 2 ? "100" : "10",
                unitPrice: "0.00000017",
              },
            ],
          }));
        } else if (decorateOrder === "tampered" && "rates" in value.order.terms) {
          value.order.terms.rates.runtime = [
            {
              id: "runtime-offer",
              revision: "revision-2",
              form: "Form",
              billingPrecision: 6,
              components: [
                {
                  id: "cpu",
                  kind: "metered",
                  meter: "CPU",
                  unitQuantity: "0",
                  unitPrice: "0.12345678",
                },
              ],
            },
          ];
        }
        return Response.json(value);
      }
      return result;
    },
  });
  const getPage = (url = pageUrl) =>
    page(new Request(url, { headers: { Cookie: "session=trusted" } }));
  const post = (fields: [string, string][], url = pageUrl, origin = "https://host.example") =>
    page(
      new Request(url, {
        method: "POST",
        headers: { Cookie: "session=trusted", Origin: origin },
        body: new URLSearchParams(fields),
      }),
    );
  const setSession = (value: AccountPageSession | null) => {
    session = value;
  };
  const setNow = (value: string) => {
    now = value;
  };
  return {
    checkout,
    ledger,
    page,
    get: getPage,
    post,
    setSession,
    setNow,
    revokeMethod() {
      eligible = false;
    },
    breakContext() {
      failContext = true;
    },
    readOnly: () =>
      store.transact("acme", function* () {
        yield* put("test-grants", "owner", { write: false, billing: true });
      }),
    sellCard() {
      catalog = {
        currency: "USD",
        taxMode: "inclusive",
        billingPeriod: "utc-monthly-anniversary",
        priceVersion: "usd-card-1",
        collectionMode: "threshold-v1",
        minimumMicros: 0,
        monthlyBaseMicros: 2_000_000,
        thresholdMicros: 10_000_000,
        cardMinimumMicros: 500_000,
      };
    },
    sellYen() {
      catalog = {
        currency: "JPY",
        minimumMicros: 0,
        monthlyBaseMicros: 100_000_000,
        taxMode: "inclusive",
        billingPeriod: "utc-monthly-anniversary",
        priceVersion: "yen-v1",
      };
    },
    changePrices() {
      catalog.priceVersion = "mock-2";
      runnerUnitMicros = 12_345;
    },
    seen,
    setRateDescription: (value: AccountPageOptions["rateDescription"]) => {
      rateDescription = value;
    },
    setDecorateOrder: (
      value:
        | "allowance"
        | "runtime"
        | "grouped"
        | "legacy"
        | "tampered"
        | "edge"
        | "edge-units"
        | "edge-unaligned"
        | "edge-revisions"
        | "custom-unit"
        | null,
    ) => {
      decorateOrder = value;
    },
    setDecorateUsage: (value: boolean) => {
      decorateUsage = value;
    },
  };
}
function form(html: string, action: string, service?: string): string {
  const found = [...html.matchAll(/<form[^>]*>([\s\S]*?)<\/form>/g)]
    .map((match) => match[1] ?? "")
    .find(
      (part) =>
        part.includes(`name="action" value="${action}"`) &&
        (!service || part.includes(`name="service" value="${service}"`)),
    );
  if (!found) throw new Error(`missing ${action} form`);
  return found;
}
function hidden(html: string, key: string): string {
  const value = new RegExp(`name="${key}" value="([^"]+)"`).exec(html)?.[1];
  if (!value) throw new Error(`missing ${key}`);
  return value;
}
async function quote(f: Awaited<ReturnType<typeof fixture>>, services = ["management", "runtime"]) {
  const html = await (await f.get()).text();
  const q = form(html, "quote");
  const fields: [string, string][] = [
    ["action", "quote"],
    ["csrf", hidden(q, "csrf")],
    ["requestId", hidden(q, "requestId")],
    ["maximum", "10.00"],
    ...services.map((s) => ["service", s] as [string, string]),
  ];
  const response = await f.post(fields);
  expect(response.status).toBe(303);
  const url = response.headers.get("location");
  if (!url) throw new Error("missing quote location");
  return { response, url, fields };
}
async function approve(f: Awaited<ReturnType<typeof fixture>>, url: string) {
  const screen = await (await f.get(url)).text();
  const a = form(screen, "approve");
  const fields: [string, string][] = [
    ["action", "approve"],
    ["csrf", hidden(a, "csrf")],
    ["orderId", hidden(a, "orderId")],
    ["confirm", "yes"],
  ];
  return { screen, fields, response: await f.post(fields) };
}

describe("server-rendered account page", () => {
  test("ending Takoserver execution leaves free management available", async () => {
    const f = await fixture(true);
    f.sellCard();
    const signup = await (await f.get()).text();
    expect(signup).toContain('value="management">Takoserver での実行');
    expect(signup).toContain("Takosumi のアプリ管理は無料です");
    expect(signup).toContain("基本料は選んだTakoserverサービス全体で組織あたり月に一度です");
    expect(signup).toContain("実行先とアプリの配備先は別々に選べます");
    const approved = await approve(f, (await quote(f, ["management"])).url);
    expect(approved.screen).toContain('<h2 id="order-title">Takoserver での実行</h2>');
    expect(approved.screen).toContain("Takosumi のアプリ管理は無料です");
    expect(approved.screen).toContain("別の実行先の利用料金は各提供元から請求されます");
    expect(approved.screen).not.toContain("Runner の実行");
    expect(approved.screen).toContain('<details class="price-details" open>');
    expect(approved.screen).toContain("<h3>Takoserver での実行</h3>");
    expect(approved.screen).toContain("実行時間 · 1分あたり");
    expect(approved.screen).toContain("契約単位 Runner-minute");
    expect(approved.response.status).toBe(303);
    await f.checkout.advanceCollection("acme", {
      async lookup() {
        return null;
      },
      async collect(request) {
        return { ...request, eventId: crypto.randomUUID(), outcome: "paid" };
      },
    });
    const active = await (await f.get()).text();
    expect(active).toContain("Takoserver での実行を終了");
    expect(active).toContain("配備済みのアプリは停止しません");
    expect(active).toContain("別の実行先を利用する場合は、その提供元の契約と料金が適用されます");
    expect(active).not.toContain("Takosumi の管理機能を終了します");
  });

  test("a dashboard GET recovers a lost quote redirect in a new browser session", async () => {
    const f = await fixture();
    const original = await quote(f);
    f.setSession({
      audience: "web",
      organizationLabel: "Acme",
      csrfToken: "x".repeat(48),
      paymentMethod: { id: "mock-pm", label: "Eligible" },
    });
    const recovered = form(await (await f.get()).text(), "approve");
    expect(hidden(recovered, "orderId")).toBe(
      new URL(original.url).searchParams.get("order") ?? "",
    );
    expect(hidden(recovered, "csrf")).toBe("x".repeat(48));
    expect(f.seen.filter((entry) => entry.endsWith("/quotes"))).toHaveLength(1);
    expect((await f.checkout.current(principal, "acme")).active.runtime).toBe(false);
    f.changePrices();
    expect(await (await f.get()).text()).not.toContain('name="action" value="approve"');
  });

  test("an unavailable retained method never presents a stale approval", async () => {
    const f = await fixture();
    await approve(f, (await quote(f, ["management"])).url);
    const next = await quote(f, ["runtime"]);
    f.revokeMethod();
    for (const response of [await f.get(), await f.get(next.url)]) {
      const body = await response.text();
      expect(body).toContain("前の支払い方法を現在利用できません");
      expect(body).not.toContain('name="action" value="approve"');
      expect(body).not.toContain('name="action" value="quote"');
    }
  });

  test("a read-only billing member keeps usage access if checkout is forbidden", async () => {
    const f = await fixture();
    await quote(f);
    await f.readOnly();
    const read = await f.get();
    expect(read.status).toBe(200);
    const html = await read.text();
    expect(html).toContain("製品別の内訳");
    expect(html).not.toContain("<form");
    expect(html).not.toContain("mock-pm");
  });

  test("a failed method lookup cannot leak an exception or submit a quote", async () => {
    const f = await fixture();
    const page = form(await (await f.get()).text(), "quote");
    f.breakContext();
    const attempt = await f.post([
      ["action", "quote"],
      ["csrf", hidden(page, "csrf")],
      ["requestId", hidden(page, "requestId")],
      ["service", "management"],
      ["maximum", "10.00"],
    ]);
    expect(attempt.status).toBe(503);
    expect(f.seen.some((entry) => entry.endsWith("/quotes"))).toBe(false);
  });
  test("an existing agreement does not offer or submit the wrong session payment method", async () => {
    const f = await fixture();
    const first = await quote(f, ["management"]);
    expect((await approve(f, first.url)).response.status).toBe(303);
    f.setSession({
      audience: "web",
      organizationLabel: "Acme",
      csrfToken,
      paymentMethod: { id: "other-pm", label: "Other card" },
    });
    const html = await (await f.get()).text();
    expect(html).toContain("前の支払い方法を現在利用できません");
    expect(html).not.toContain('name="action" value="quote"');
    const attempt = await f.post([
      ["action", "quote"],
      ["csrf", csrfToken],
      ["requestId", "wrong-method-000001"],
      ["service", "runtime"],
      ["maximum", "10.00"],
    ]);
    expect(attempt.status).toBe(409);
    expect((await f.checkout.current(principal, "acme")).active.runtime).toBe(false);
  });
  test("one responsive screen escapes trusted labels and shows no raw credentials", async () => {
    const f = await fixture();
    f.setDecorateUsage(true);
    const response = await f.get();
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(html).toContain('lang="ja"');
    expect(html).toContain('name="viewport"');
    expect(html).toContain("Acme &lt;研究&gt;");
    expect(html).toContain("カード **** 4242 &lt;安全&gt;");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).not.toContain("<img src=x onerror=alert(1)>");
    expect(html).toContain("製品別の内訳");
    expect(html).toContain("アプリ別の内訳");
    expect(html).not.toContain("<script");
    expect(html).not.toContain("session=trusted");
    expect(html).not.toContain("mock-pm");
    expect(response.headers.get("referrer-policy")).toBe("same-origin");
    expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(response.headers.get("cache-control")).toContain("no-store");
  });

  test("a dollar account can still cancel and open receipts when only JPY plans are offered", async () => {
    const f = await fixture();
    const order = await quote(f, ["management"]);
    const approved = await approve(f, order.url);
    expect(approved.response.status).toBe(303);
    f.sellYen();
    const status = await f.get();
    expect(status.status).toBe(200);
    const html = await status.text();
    expect(html).toContain("現在の料金表");
    expect(html).not.toContain('name="action" value="quote"');
    expect(html).not.toContain("円建て");
    expect(html).not.toContain("共通ウォレット");
    const receipt = await (await f.get(order.url)).text();
    expect(receipt).toContain("この注文は承認済みです。");
    expect(receipt).toContain("$2.00");
    expect((await f.post(approved.fields)).status).toBe(303);
    const cancel = form(html, "cancel", "management");
    f.setNow("2026-12-12T10:01:00.000Z");
    const result = await f.post([
      ["action", "cancel"],
      ["csrf", hidden(cancel, "csrf")],
      ["service", "management"],
      ["requestId", hidden(cancel, "requestId")],
      ["confirm", "yes"],
    ]);
    expect(result.status).toBe(303);
    expect(await f.checkout.current(principal, "acme")).toMatchObject({
      consent: { currency: "USD" },
      active: { management: false, runtime: false },
      quoteUnavailable: true,
    });
  });

  for (const legacyServices of [["management"], ["management", "runtime"]])
    test(`a card-enabled operator preserves approved minimum invoices, replay and cancellation for ${legacyServices.join("+")}`, async () => {
      const f = await fixture();
      const quoted = await quote(f, legacyServices);
      const approved = await approve(f, quoted.url);
      f.sellCard();
      f.setSession({
        audience: "web",
        organizationLabel: "Acme",
        csrfToken,
        paymentMethod: { id: "mock-pm", label: "Previous method" },
        paymentMethodPath: "/account/payment-method",
      });
      const status = await f.get();
      expect(status.status).toBe(200);
      const html = await status.text();
      if (legacyServices.length === 1) expect(html).toContain("現在の料金表");
      expect(html).not.toContain('href="/account/payment-method"');
      expect(html).not.toContain('name="action" value="quote"');
      const receipt = await (await f.get(quoted.url)).text();
      expect(receipt).toContain("この注文は承認済みです。");
      expect(receipt).toContain("$2.00");
      expect((await f.post(approved.fields)).status).toBe(303);
      const cancel = form(html, "cancel", "management");
      f.setNow("2026-12-12T10:01:00.000Z");
      const response = await f.post([
        ["action", "cancel"],
        ["csrf", hidden(cancel, "csrf")],
        ["service", "management"],
        ["requestId", hidden(cancel, "requestId")],
        ["confirm", "yes"],
      ]);
      expect(response.status).toBe(303);
      expect(await f.checkout.current(principal, "acme")).toMatchObject({
        consent: { currency: "USD", minimumMicros: 2_000_000, priceVersion: "mock-1" },
        active: { management: false, runtime: legacyServices.includes("runtime") },
        quoteUnavailable: true,
      });
    });

  test("review, approval and cancellation forms never POST to the order URL", async () => {
    const f = await fixture(false, true);
    const signup = await (await f.get()).text();
    expect(signup).toContain('id="signup-title"');
    expect(signup).toContain("テスト環境です");
    const live = await fixture();
    expect(await (await live.get()).text()).not.toContain("テスト環境です");
    const quoted = await quote(f);
    const review = await (await f.get(quoted.url)).text();
    const fields: [string, string][] = [
      ["action", "approve"],
      ["csrf", hidden(form(review, "approve"), "csrf")],
      ["orderId", hidden(form(review, "approve"), "orderId")],
      ["confirm", "yes"],
    ];
    expect((await f.post(fields, quoted.url)).status).toBe(403);
    const postTarget = (html: string) => {
      const targets = [...html.matchAll(/<form method="post" action="([^"]+)"/g)];
      expect(targets.length).toBeGreaterThan(0);
      expect(targets.length).toBe(html.split("<form ").length - 1);
      for (const [, url] of targets) expect(url).toBe(pageUrl);
      const url = targets[0]?.[1];
      if (!url) throw new Error("Missing form action");
      return url;
    };
    postTarget(signup);
    const approved = await f.post(fields, postTarget(review));
    expect(approved.status).toBe(303);
    const location = approved.headers.get("location");
    if (!location) throw new Error("Missing order redirect");
    const after = await (await f.get(location)).text();
    expect(after).toContain('name="action" value="cancel"');
    postTarget(after);
  });

  test("collecting payment is neutral and refreshes by bounded GET without resubmitting forms", async () => {
    const f = await fixture(true);
    f.sellCard();
    const quoted = await quote(f, ["management"]);
    await approve(f, quoted.url);
    const first = await f.get(quoted.url);
    const screen = await first.text();
    expect(screen).toContain("基本料の決済を処理中です");
    expect(screen).toContain("支払い状況を更新");
    expect(screen).not.toContain('class="notice error">基本料の決済を処理中');
    expect(screen).not.toContain('role="alert">支払いの確認が必要です');
    expect(screen).toContain(
      'http-equiv="refresh" content="5;url=https://host.example/account?order=order-1&amp;refresh=1"',
    );
    const final = await (await f.get(`${quoted.url}&refresh=6`)).text();
    expect(final).toContain("支払い状況を更新");
    expect(final).not.toContain('http-equiv="refresh"');
    expect((await f.post([["action", "cancel"]], `${quoted.url}&refresh=1`)).status).toBe(403);
    for (const [, target] of screen.matchAll(/<form method="post" action="([^"]+)"/g))
      expect(target).toBe(pageUrl);
  });

  test("a failed payment remains actionable and does not auto refresh", async () => {
    const f = await fixture(true);
    f.sellCard();
    const quoted = await quote(f, ["management"]);
    await approve(f, quoted.url);
    await f.checkout.advanceCollection("acme", {
      async lookup() {
        return null;
      },
      async collect(request) {
        return { ...request, eventId: "declined-test", outcome: "failed" as const };
      },
    });
    const screen = await (await f.get(quoted.url)).text();
    expect(screen).toContain("支払いに失敗しました。支払い方法を確認してください");
    expect(screen).toContain('class="notice error"');
    expect(screen).not.toContain('http-equiv="refresh"');
  });

  test("quote is inert, resume shows terms, explicit POST approves and replay is safe", async () => {
    const f = await fixture();
    const quoted = await quote(f);
    expect((await f.checkout.current(principal, "acme")).active).toEqual({
      management: false,
      runtime: false,
    });
    const viewed = await approve(f, quoted.url);
    expect(viewed.screen).toContain("$2.00");
    expect(viewed.screen).toContain("$10.00");
    expect(viewed.screen).toContain("選んだサービスを有効にする");
    expect(viewed.response.status).toBe(303);
    const orderUrl = viewed.response.headers.get("location") ?? "";
    expect(orderUrl).toContain("order=");
    expect((await f.checkout.current(principal, "acme")).active).toEqual({
      management: true,
      runtime: true,
    });
    const replay = await f.post(viewed.fields);
    expect(replay.status).toBe(303);
    expect(await (await f.get(orderUrl)).text()).toContain("この注文は承認済みです");
  });

  test("restart keeps the old cap, discloses new prices and waits for a new approval", async () => {
    const f = await fixture();
    const first = await approve(f, (await quote(f)).url);
    expect(first.response.status).toBe(303);
    f.setNow("2026-12-12T10:01:00.000Z");
    for (const service of ["management", "runtime"] as const)
      await f.checkout.cancel(principal, "acme", { service, operationId: `stop-${service}` });
    f.changePrices();
    const home = await (await f.get()).text();
    expect(home).toContain("サービスの再開");
    expect(home).toContain("これまでの利用分には当時の単価");
    expect(form(home, "quote")).toContain('value="10.00" readonly');
    const next = await quote(f, ["management"]);
    const review = await (await f.get(next.url)).text();
    expect(review).toContain("料金のバージョン mock-2");
    expect(review).toContain("$0.012345");
    expect(review).toContain("$0.02");
    expect(review).toContain("カード **** 4242");
    expect(review).not.toContain("mock-pm");
    expect(form(review, "approve")).toContain('name="confirm" value="yes" required');
    expect((await f.post(first.fields)).status).toBe(303);
    expect(await f.checkout.current(principal, "acme")).toMatchObject({
      active: { management: false, runtime: false },
      consent: { priceVersion: "mock-1" },
    });
    expect((await approve(f, next.url)).response.status).toBe(303);
    expect(await f.checkout.current(principal, "acme")).toMatchObject({
      active: { management: true, runtime: false },
      anchor: start,
      consent: {
        priceVersion: "mock-2",
        maximumMicros: 10_000_000,
        minimumMicros: 2_000_000,
        paymentMethodId: "mock-pm",
      },
    });
    expect(await (await f.get()).text()).not.toContain("稼働契約は続きます");
    f.setSession({ audience: "web", organizationLabel: "Acme", csrfToken, paymentMethod: null });
    const historical = await (await f.get(next.url)).text();
    expect(historical).toContain("登録時の支払い方法");
    expect(historical).not.toContain("mock-pm");
  });

  test("runtime cancellation explains delivery stop and restart requirements", async () => {
    const f = await fixture();
    expect((await approve(f, (await quote(f)).url)).response.status).toBe(303);

    const activePage = await (await f.get()).text();
    expect(activePage).toContain("稼働契約を終了するとアプリの配信も停止します");
    expect(activePage).toContain("データの取り出しや削除は別の操作です");

    f.setNow("2026-12-12T10:00:01.000Z");
    await f.checkout.cancel(principal, "acme", {
      service: "runtime",
      operationId: "runtime-stop-for-restart-test",
    });
    const restartPage = await (await f.get()).text();
    expect(restartPage).toContain("再契約しても、以前のアプリは自動では再開しません");
    expect(restartPage).toContain("再開するアプリを選んでください");
    expect(restartPage).toContain("Takosumi の管理");
    // Without a period of the Host the page promises none.
    expect(restartPage).not.toContain("日間残します");
  });

  test("after the end of a runtime agreement the page still states how long its data stays", async () => {
    const f = await fixture(false, false, 45);
    expect((await approve(f, (await quote(f)).url)).response.status).toBe(303);
    f.setNow("2026-12-12T10:00:01.000Z");
    await f.checkout.cancel(principal, "acme", {
      service: "runtime",
      operationId: "runtime-stop-for-kept-data-test",
    });
    expect(await (await f.get()).text()).toContain(
      "前の稼働契約で保存したデータは、その終了から少なくとも45日間残します。その後は削除し、元に戻せません。",
    );
  });

  test("the end of a runtime agreement states when its data is deleted", async () => {
    const f = await fixture(false, false, 45);
    expect((await approve(f, (await quote(f)).url)).response.status).toBe(303);
    const [, management, runtime] = (await (await f.get()).text()).split('<h3 id="cancel-');
    expect(runtime).toContain("終了から少なくとも45日間残します。その後は削除し、元に戻せません");
    expect(runtime).not.toContain("データ削除は行いません");
    expect(management).toContain("接続解除やデータ削除は行いません");
    expect(management).not.toContain("45日間");
  });

  test("runtime allowance cap and method appear inside the total before approval", async () => {
    const f = await fixture();
    const quoted = await quote(f);
    f.setDecorateOrder("allowance");
    const html = await (await f.get(quoted.url)).text();
    expect(html).toContain("アプリ稼働の利用枠");
    expect(html).toContain("USD 10.00000000");
    expect(html).toContain("https://method.example/postpaid?x=&lt;tag&gt;");
    expect(html).toContain("別の料金は加算されません");
    expect(html).not.toContain("/runtime-authorization");
  });

  test("v2 quote shows every selected management and runtime rate without losing decimal digits", async () => {
    const f = await fixture();
    const quoted = await quote(f);
    f.setDecorateOrder("runtime");
    const html = await (await f.get(quoted.url)).text();
    expect(html).toContain('<details class="price-details" open>');
    expect(html).toContain("実行時間 · 1分あたり");
    expect(html).toContain("契約単位 Runner-minute");
    expect(html).toContain("管理データの保存 · 1 MiB-hourあたり");
    expect(html).toContain("<strong>runtime-offer</strong>");
    expect(html).toContain("リビジョン revision-2");
    expect(html).toContain("Form &lt;img&gt;");
    expect(html).not.toContain("Form <img>");
    expect(html).toContain("USD 2.12345678");
    expect(html).toContain("計測項目 CPU &lt;tag&gt;");
    expect(html).not.toContain("CPU <tag>");
    expect(html).toContain("3単位ごと");
    expect(html).toContain("USD 0.12345678");
    expect(html).toContain("小数点以下6桁に切り上げ");
    expect(html).toContain("選んだサービスを有効にする");
  });

  test("known Edge v2 meters use readable exact units and retain original contract identifiers", async () => {
    const f = await fixture();
    const quoted = await quote(f);
    f.setDecorateOrder("edge");
    const screen = await (await f.get(quoted.url)).text();
    expect(screen).toContain("Worker（アプリ）");
    expect(screen).toContain("リクエスト · 100万回ごと");
    expect(screen).toContain("CPU 使用時間 · 100万ミリ秒ごと");
    expect(screen).toContain("USD 0.75000000");
    expect(screen).toContain("USD 0.12500000");
    for (const exact of [
      "worker-offer",
      "revision-edge-2",
      EDGE_V2_WORKER_FORM,
      EDGE_REQUESTS_METER,
      COMPUTE_CPU_MS_METER,
      "項目 m1",
      "項目 m2",
      "契約単位 1000000",
    ])
      expect(screen).toContain(exact);
    expect(screen).toContain("<summary>計測と契約単位の詳細</summary>");
  });

  test("Edge v2 storage units follow the Form, and only exact byte-seconds become GB over 30 days", async () => {
    const f = await fixture();
    const quoted = await quote(f);
    f.setDecorateOrder("edge-units");
    const screen = await (await f.get(quoted.url)).text();
    expect(screen).toContain("読み取った行 · 100万行ごと");
    expect(screen).toContain("書き込んだ行 · 100万行ごと");
    expect(screen).toContain("保存容量と時間 · 1 GB・30日ごと");
    expect(screen).toContain("契約単位 2592000000000000");
    expect(screen).toContain("マイグレーションの書込 · 100万単位ごと");
    expect(screen).toContain("KV データの読取 · 100万単位（各4 KiB）ごと");
    expect(screen).toContain("キューデータの書込 · 100万単位（各64 KiB）ごと");
    expect(screen).toContain("キューデータの読取 · 100万単位（各64 KiB）ごと");
    expect(screen).toContain("ストレージ読取 · 100万回ごと");
    expect(screen).toContain("料金と計測条件は連携先ごとの契約で異なります");
    for (const original of [
      EDGE_V2_SQLITE_DATABASE_FORM,
      EDGE_V2_SQLITE_MIGRATION_FORM,
      STORAGE_BYTE_SECONDS_METER,
      STORAGE_READS_METER,
      STORAGE_WRITES_METER,
    ])
      expect(screen).toContain(original);
    f.setDecorateOrder("edge-unaligned");
    const unaligned = await (await f.get(quoted.url)).text();
    expect(unaligned).toContain("2,592,000,000,000,001バイト秒ごと");
    expect(unaligned).not.toContain("1 GB・30日ごと");
  });

  test("a Host can state the unit and minimum its Offering revision sells", async () => {
    const f = await fixture();
    const quoted = await quote(f);
    f.setDecorateOrder("edge-revisions");
    f.setRateDescription(({ revision }, { unitQuantity }) =>
      revision === "r1"
        ? undefined
        : {
            label: "KV <読取>",
            unit: `${unitQuantity}単位（各64 KiB）`,
            minimum: `最低60行 & ${revision}`,
          },
    );
    const screen = await (await f.get(quoted.url)).text();
    // The same price for a different unit is not the same tariff.
    expect(screen).not.toContain("件に共通の単価");
    expect(screen).toContain("KV データの読取 · 100万単位（各4 KiB）ごと</span>");
    for (const revision of ["r2", "r3"])
      expect(screen).toContain(
        `KV &lt;読取&gt; · 1000000単位（各64 KiB）ごと<br><span class="small muted">最低60行 &amp; ${revision}</span>`,
      );
    expect(screen).toContain("契約単位 1000000");
  });

  test("an unknown Host Form retains the generic unit and raw meter URL", async () => {
    const f = await fixture();
    const quoted = await quote(f);
    f.setDecorateOrder("custom-unit");
    const screen = await (await f.get(quoted.url)).text();
    expect(screen).toContain("read · 1000000単位ごと");
    expect(screen).toContain(`計測項目 ${STORAGE_READS_METER}`);
    expect(screen).not.toContain("読み取った行");
    expect(screen).not.toContain("単位（各4 KiB）ごと");
  });

  test("review groups only identical tariffs and keeps every Offering and revision visible", async () => {
    const f = await fixture();
    const quoted = await quote(f);
    f.setDecorateOrder("grouped");
    const html = await (await f.get(quoted.url)).text();
    expect(html).toContain("2 件に共通の単価");
    for (const name of ["offer-0 (r0)", "offer-1 (r1)", "offer-2", "offer-3"])
      expect(html).toContain(name);
    expect(html.match(/USD 0\.00000017/g)).toHaveLength(3);
    expect(html).toContain("100単位ごと");
    expect(html).toContain("Form other");
  });

  test("tampered v2 rates are rejected before the account screen renders", async () => {
    const f = await fixture();
    const quoted = await quote(f);
    f.setDecorateOrder("tampered");
    const response = await f.get(quoted.url);
    expect(response.status).toBe(503);
    expect(await response.text()).toContain("現在の利用状況を確認できません");
  });

  test("legacy pending quote remains visible but requires a fresh quote", async () => {
    const f = await fixture();
    const quoted = await quote(f);
    f.setDecorateOrder("legacy");
    const html = await (await f.get(quoted.url)).text();
    expect(html).toContain("$0.01");
    expect(html).toContain("この旧見積もりは承認できません");
    expect(html).toContain("新しい見積もりを作成してください");
    expect(html).not.toContain('name="action" value="approve"');
  });

  test("legacy approved quote keeps its history and does not offer a second approval", async () => {
    const f = await fixture();
    const quoted = await quote(f);
    const approved = await approve(f, quoted.url);
    expect(approved.response.status).toBe(303);
    const orderUrl = approved.response.headers.get("location") ?? "";
    f.setDecorateOrder("legacy");
    const html = await (await f.get(orderUrl)).text();
    expect(html).toContain("この注文は承認済みです。");
    expect(html).toContain("$0.01");
    expect(html).not.toContain('name="action" value="approve"');
    expect((await f.post(approved.fields)).status).toBe(303);
  });

  test("usage breakdown and per-service cancellation warn and replay without stopping the other", async () => {
    const f = await fixture();
    const quoted = await quote(f);
    await approve(f, quoted.url);
    await f.ledger.reserve(principal, "acme", {
      id: "use-1",
      service: "runtime",
      meter: "resource",
      appId: "app-1",
      at: start,
      priceVersion: "mock-1",
      amountMicros: 500_000,
    });
    await f.ledger.settle(principal, "acme", "use-1", 500_000, start);
    f.setNow("2026-12-12T10:01:00.000Z");
    const screen = await (await f.get()).text();
    expect(screen).toContain("app-1");
    expect(screen).toContain("$0.50");
    expect(screen).toContain("Takoserver 上のアプリとデータは残り");
    const c = form(screen, "cancel", "management");
    const fields: [string, string][] = [
      ["action", "cancel"],
      ["csrf", hidden(c, "csrf")],
      ["service", "management"],
      ["requestId", hidden(c, "requestId")],
      ["confirm", "yes"],
    ];
    expect((await f.post(fields)).status).toBe(303);
    expect((await f.post(fields)).status).toBe(303);
    expect((await f.checkout.current(principal, "acme")).active).toEqual({
      management: false,
      runtime: true,
    });
    expect(await (await f.get()).text()).toContain(
      'Takoserver の稼働 <span class="pill ">利用中</span>',
    );
  });

  test("mobile-read is a pure status and usage screen without purchase controls", async () => {
    const f = await fixture();
    f.setSession({ audience: "mobile-read", organizationLabel: "Acme" });
    const html = await (await f.get(`${pageUrl}?order=order-unknown`)).text();
    expect(html).toContain("製品別の内訳");
    expect(html).not.toContain("<form");
    expect(html).not.toContain("/quotes");
    expect(html).not.toContain("有効にする");
    expect(html).not.toContain("支払い方法");
    expect(html).not.toContain("<script");
    expect(f.seen.some((route) => route.includes("/orders/"))).toBe(false);
    expect(
      (
        await f.post([
          ["action", "quote"],
          ["csrf", csrfToken],
        ])
      ).status,
    ).toBe(403);
  });

  test("invalid input, untrusted action and missing confirmation do not mutate", async () => {
    const f = await fixture();
    const pageHtml = await (await f.get()).text();
    const q = form(pageHtml, "quote");
    const base: [string, string][] = [
      ["action", "quote"],
      ["csrf", hidden(q, "csrf")],
      ["requestId", hidden(q, "requestId")],
      ["maximum", "10.00"],
      ["service", "runtime"],
    ];
    expect((await f.post(base, pageUrl, "https://evil.example")).status).toBe(403);
    expect((await f.post(base, pageUrl, "null")).status).toBe(403);
    expect((await f.post(base.map(([k, v]) => [k, k === "csrf" ? "wrong" : v]))).status).toBe(403);
    expect(
      (await f.post(base.map(([k, v]) => [k, k === "csrf" ? "x".repeat(300) : v]))).status,
    ).toBe(403);
    for (const bad of ["1e6", "0", "-5"]) {
      const invalidUsd = await f.post(base.map(([k, v]) => [k, k === "maximum" ? bad : v]));
      expect(invalidUsd.status).toBe(400);
      const invalidUsdHtml = await invalidUsd.text();
      expect(invalidUsdHtml).toContain("USD");
      expect(invalidUsdHtml).not.toContain("整数円");
      expect(invalidUsdHtml).not.toContain("基本料");
    }
    expect((await f.post([...base, ["audience", "web"]])).status).toBe(400);
    expect((await f.post([...base, ["service", "runtime"]])).status).toBe(400);
    expect((await f.checkout.current(principal, "acme")).active).toEqual({
      management: false,
      runtime: false,
    });
    const quoted = await quote(f, ["runtime"]);
    const approveForm = form(await (await f.get(quoted.url)).text(), "approve");
    expect(
      (
        await f.post([
          ["action", "approve"],
          ["csrf", hidden(approveForm, "csrf")],
          ["orderId", hidden(approveForm, "orderId")],
        ])
      ).status,
    ).toBe(400);
    expect((await f.checkout.current(principal, "acme")).active.runtime).toBe(false);
  });

  test("unauthenticated and service audiences cannot see purchase UI", async () => {
    const f = await fixture();
    f.setSession(null);
    expect((await f.get()).status).toBe(401);
    f.setSession({
      audience: "service",
      organizationLabel: "Acme",
    } as unknown as AccountPageSession);
    expect((await f.get()).status).toBe(403);
  });
});
