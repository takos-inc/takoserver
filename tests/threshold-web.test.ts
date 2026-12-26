import { test, expect } from "bun:test";
import { createAccountApi, createAccountPage, type CollectionRail } from "../src/index.ts";
import { fixture, first } from "./threshold-contract.ts";
import { memoryStore } from "./memory.ts";

test("direct Web checkout reads real partial, failed, recovered and collected ledger entries", async () => {
  const f = fixture(memoryStore());
  const baseUrl = "https://account.example/v1",
    pageUrl = "https://account.example/account";
  const csrfToken = "test-csrf-0123456789-0123456789-012345";
  let paymentMethod: { id: string; label: string } | null = null;
  let salesPaused = false;
  if (!f.options.collection) throw new Error("Missing threshold fixture policy");
  f.options.collection.availableServices = () => (salesPaused ? [] : ["management"]);
  const account = createAccountApi({
    baseUrl,
    checkout: f.checkout,
    ledger: f.ledger,
    now: () => f.clock.at,
    authenticate: async () => ({
      principal: f.who,
      audience: "web",
      credential: "cookie",
      csrfToken,
    }),
  });
  const page = createAccountPage({
    pageUrl,
    apiBaseUrl: baseUrl,
    authenticate: async () => ({
      audience: "web",
      organizationLabel: "Example",
      csrfToken,
      paymentMethod,
      paymentMethodPath: "/account/payment-method",
    }),
    apiFetch: async (request) => {
      request.headers.set("Cookie", "test=fixture");
      return account(request);
    },
  });
  const get = async (url = pageUrl) => {
    const response = await page(new Request(url));
    const content = await response.text();
    expect(response.status, content.slice(-320)).toBe(200);
    return content;
  };
  salesPaused = true;
  const paused = await get();
  expect(paused).not.toContain('href="/account/payment-method"');
  expect(paused).not.toContain("従量料金の単価");
  salesPaused = false;
  const setup = await get();
  expect(setup).toContain('href="/account/payment-method">支払い方法を登録する</a>');
  expect(setup).toContain("登録だけでは請求は始まりません。");
  expect(setup).toContain("料金バージョン new-usd");
  expect(setup).toContain(
    '実行時間 · 1分あたり<br><span class="small muted">契約単位 runner-minute',
  );
  expect(setup).toContain("管理データの保存 · 1 GB・30日あたり<br>");
  expect(setup.indexOf("支払い方法を登録する")).toBeLessThan(setup.indexOf("実行時間 · 1分あたり"));
  expect(setup).not.toContain('name="orderId"');
  expect(setup).not.toContain('name="action" value="approve"');
  expect(setup).not.toContain("入金");
  expect(setup).not.toContain("アカウント管理者に確認");
  expect(setup.match(/href="\/account\/payment-method"/g)).toHaveLength(1);
  expect(await f.funded()).toBe(false);
  paymentMethod = { id: "mock", label: "test card" };
  const post = async (fields: Record<string, string>) => {
    const res = await page(
      new Request(pageUrl, {
        method: "POST",
        headers: {
          Origin: "https://account.example",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ ...fields, csrf: csrfToken }),
      }),
    );
    expect(res.status, (await res.text()).slice(-250)).toBe(303);
    const location = res.headers.get("Location");
    if (!location) throw new Error("Missing redirect");
    return new URL(location, pageUrl);
  };
  const beforeQuote = await get();
  expect(beforeQuote).toContain("$2");
  expect(beforeQuote).toContain(
    '実行時間 · 1分あたり<br><span class="small muted">契約単位 runner-minute',
  );
  expect(beforeQuote).toContain("選択したサービスの見積もりへ");
  expect(beforeQuote.indexOf("実行時間 · 1分あたり")).toBeLessThan(
    beforeQuote.indexOf("選択したサービスの見積もりへ"),
  );
  const url = await post({
    action: "quote",
    service: "management",
    requestId: "sub-0123456789-12345678",
    maximum: "25.40",
  });
  const review = await get(url.href);
  expect(review).toContain("$10");
  expect(review).not.toContain("従量料金の単価");
  expect(review.match(/実行時間 · 1分あたり/g)).toHaveLength(1);
  expect(review).not.toContain("最低月額");
  const id = url.searchParams.get("order");
  if (!id) throw new Error("Missing order");
  const approvedUrl = await post({ action: "approve", orderId: id, confirm: "yes" });
  expect(approvedUrl.href).toBe(`${pageUrl}?order=${id}`);
  // Double-submitting approve while the order is already collecting redirects idempotently.
  const duplicateUrl = await post({ action: "approve", orderId: id, confirm: "yes" });
  expect(duplicateUrl.href).toBe(`${pageUrl}?order=${id}`);
  expect(await get()).not.toContain('href="/account/payment-method"');
  expect(await get()).toContain("$2");
  let success = false;
  const rail: CollectionRail = {
    async lookup() {
      return null;
    },
    async collect(q) {
      return { ...q, eventId: crypto.randomUUID(), outcome: success ? "paid" : "failed" };
    },
  };
  await f.advance(rail);
  paymentMethod = null;
  salesPaused = true;
  expect((await f.current()).availableServices).toEqual([]);
  const failed = await get(url.href);
  expect(failed).toContain("支払い");
  expect(failed).toContain('href="/account/payment-method">支払いを確認する</a>');
  expect(failed).not.toContain("最低月額");
  expect(await f.funded()).toBe(false);
  salesPaused = false;
  const returned = await page(new Request(`${pageUrl}?return=success`));
  expect(returned.status).toBe(400);
  expect(await f.funded()).toBe(false);
  paymentMethod = { id: "mock", label: "test card" };
  success = true;
  await f.checkout.retryCollection("org", 1);
  await f.advance(rail);
  expect(await f.funded()).toBe(true);
  expect(await get(url.href)).not.toContain("最低月額");
  await f.reserve("ticket", 10_000_001);
  await f.store.transact("org", () =>
    f.ledger.settleTransaction(f.who, "org", "ticket", 10_000_000, first, 53),
  );
  await f.advance(rail);
  const content = await get();
  expect(content).toContain("$0.00000053");
  expect(content).toContain("$12.00000053");
  expect(content).toContain("$13.39999947");
  expect(content).not.toContain("collect_");

  const mobilePage = createAccountPage({
    pageUrl,
    apiBaseUrl: baseUrl,
    authenticate: async () => ({ audience: "mobile-read", organizationLabel: "Example" }),
    apiFetch: async (request) => {
      request.headers.set("Cookie", "test=fixture");
      return account(request);
    },
  });
  const mobile = await mobilePage(new Request(pageUrl));
  const mobileHtml = await mobile.text();
  expect(mobile.status).toBe(200);
  expect(mobileHtml).not.toContain("/account/payment-method");
  expect(mobileHtml).not.toContain('name="action" value="quote"');
});

test("initial rates require matching services and collection terms and are hidden on mobile", async () => {
  const f = fixture(memoryStore());
  const baseUrl = "https://account.example/v1";
  const pageUrl = "https://account.example/account";
  const csrfToken = "test-csrf-0123456789-0123456789-012345";
  const account = createAccountApi({
    baseUrl,
    checkout: f.checkout,
    ledger: f.ledger,
    now: () => f.clock.at,
    authenticate: async () => ({
      principal: f.who,
      audience: "web",
      credential: "cookie",
      csrfToken,
    }),
  });
  const read = (patch: Record<string, unknown>, mobile = false) =>
    createAccountPage({
      pageUrl,
      apiBaseUrl: baseUrl,
      authenticate: async () =>
        mobile
          ? { audience: "mobile-read", organizationLabel: "Example" }
          : {
              audience: "web",
              organizationLabel: "Example",
              csrfToken,
              paymentMethod: null,
              paymentMethodPath: "/account/payment-method",
            },
      apiFetch: async (request) => {
        request.headers.set("Cookie", "test=fixture");
        const response = await account(request);
        if (!request.url.endsWith("/status")) return response;
        const data = (await response.json()) as Record<string, unknown>;
        return Response.json({ ...data, ...patch });
      },
    })(new Request(pageUrl));
  const { rateCard, collection } = await f.checkout.current(f.who, f.organization, true);
  if (!rateCard || !collection) throw Error("Expected an initial rate card");
  const mobile = await read({}, true);
  expect(mobile.status).toBe(200);
  expect(await mobile.text()).not.toContain("Runner の実行");
  const legacy = await read({ rateCard: undefined });
  expect(legacy.status).toBe(200);
  expect(await legacy.text()).not.toContain("従量料金の単価");
  const runtime = {
    ...rateCard,
    rates: {
      runtime: [
        {
          id: "worker",
          revision: "v1",
          form: "worker",
          billingPrecision: 8,
          components: [
            {
              id: "requests",
              kind: "metered",
              meter: "requests",
              unitQuantity: "1000000",
              unitPrice: "0.50000001",
            },
          ],
        },
      ],
    },
  };
  const offered = await read({ availableServices: ["runtime"], rateCard: runtime });
  expect(offered.status).toBe(200);
  const offeredHtml = await offered.text();
  expect(offeredHtml).toContain("USD 0.50000001");
  expect(offeredHtml).not.toContain("実行サービスの利用枠");
  for (const patch of [
    {
      availableServices: ["runtime"],
      rateCard: {
        ...runtime,
        runtimeAllowance: {
          method: "https://billing.example",
          asset: "USD",
          maximumAmount: "5",
          renewal: "monthly-usage-v1",
        },
      },
    },
    { availableServices: [] },
    { availableServices: ["runtime"] },
    { collection: { ...collection, state: "pending" } },
    { rateCard: { ...rateCard, monthlyBaseMicros: 3_000_000 } },
    { rateCard: { ...rateCard, thresholdMicros: 5_000_000 } },
    { rateCard: { ...rateCard, cardMinimumMicros: 500_000 } },
    { rateCard: { ...rateCard, rates: {} } },
  ]) {
    const response = await read(patch);
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("/account/payment-method");
  }
  expect(await f.funded()).toBe(false);
});

test("payment method path rejects queries, external destinations and funding path combinations", async () => {
  const createPage = (session: Record<string, unknown>) =>
    createAccountPage({
      pageUrl: "https://account.example/account",
      apiBaseUrl: "https://account.example/v1",
      authenticate: async () => session as never,
      apiFetch: async () => {
        throw new Error("Invalid session must be rejected before API access");
      },
    });
  for (const session of [
    { paymentMethodPath: "/account/payment-method?done=1" },
    { paymentMethodPath: "/account/payment-method#done" },
    { paymentMethodPath: "https://payments.example/setup" },
    { paymentMethodPath: "/account/payment-method", fundingPath: "/account/funding" },
  ]) {
    const page = createPage({
      audience: "web",
      organizationLabel: "Example",
      csrfToken: "a".repeat(48),
      paymentMethod: null,
      ...session,
    });
    const response = await page(new Request("https://account.example/account"));
    expect(response.status).toBe(503);
  }
});
