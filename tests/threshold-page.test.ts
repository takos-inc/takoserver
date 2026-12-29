import { describe, expect, test } from "bun:test";
import { type AccountPageSession, createAccountPage } from "../src/billing/account-page.ts";

const pageUrl = "https://host.example/account";
const csrf = "account-csrf-0123456789-0123456789";
const terms = {
  currency: "USD",
  collectionMode: "threshold-v1",
  minimumMicros: 0,
  monthlyBaseMicros: 2_000_000,
  thresholdMicros: 10_000_000,
  taxMode: "inclusive",
  billingPeriod: "utc-monthly-anniversary",
  priceVersion: "operator-quote-1",
  rates: {
    management: {
      runner: { unit: "runner-minute", unitMicros: 10_000 },
      state: { unit: "state-86400000000000-byte-ms", unitMicros: 1 },
    },
  },
};
const consent = {
  currency: "USD",
  collectionMode: "threshold-v1",
  minimumMicros: 0,
  monthlyBaseMicros: 2_000_000,
  thresholdMicros: 10_000_000,
  maximumMicros: 30_000_000,
  taxMode: "inclusive",
  priceVersion: "operator-quote-1",
  paymentMethodId: "method-opaque",
};
const summary = {
  collectionMode: "threshold-v1",
  monthlyBaseMicros: 2_000_000,
  thresholdMicros: 10_000_000,
  state: "unstarted",
  basePaidMicros: 0,
  collectedUsage: "0",
  uncollectedUsage: "0",
  pendingAmount: "0",
  recent: [],
};
function fixture(
  options: {
    enrolled?: boolean;
    method?: boolean;
    mobile?: boolean;
    orderState?: string;
    corrupt?: string;
    runtime?: boolean;
    addRuntime?: boolean;
    expiresAt?: string;
    history?: boolean;
    cardMinimum?: boolean;
    availableServices?: string[];
    roundingExample?: boolean;
    usageLabel?: (ref: string) => string | undefined;
    destinations?: boolean;
  } = {},
) {
  const session: AccountPageSession = options.mobile
    ? { audience: "mobile-read", organizationLabel: "Acme" }
    : {
        audience: "web",
        organizationLabel: "Acme",
        csrfToken: csrf,
        paymentMethod:
          options.method === false ? null : { id: "method-opaque", label: "Card 4242" },
        paymentMethodPath: "/account/payment-method",
      };
  const cardMinimum = options.cardMinimum ? 500_000 : undefined;
  const cardTerms = cardMinimum === undefined ? {} : { cardMinimumMicros: cardMinimum };
  const quotedTerms =
    options.runtime || options.addRuntime
      ? {
          ...terms,
          ...cardTerms,
          rates: {
            ...(options.addRuntime ? {} : terms.rates),
            runtime: [
              {
                id: "runtime-offer",
                revision: "rev-1",
                form: "form-1",
                billingPrecision: 8,
                components: [
                  {
                    id: "request",
                    kind: "metered",
                    meter: "request",
                    unitQuantity: "1",
                    unitPrice: "0.00000001",
                  },
                ],
              },
            ],
          },
          runtimeAllowance: {
            method: "https://method.example/postpaid",
            asset: "USD",
            maximumAmount: "28",
            renewal: "monthly-usage-v1",
          },
        }
      : { ...terms, ...cardTerms };
  const catalogRuntimeRate = {
    id: "catalog-offer",
    revision: "catalog-rev-1",
    form: "https://api.takoserver.com/takoform/v1/forms/catalog-offer",
    billingPrecision: 8 as const,
    components: [
      {
        id: "catalog-request",
        kind: "metered" as const,
        meter: "request",
        unitQuantity: "1000",
        unitPrice: "0.00000123",
      },
    ],
  };
  const catalogTerms = options.availableServices?.includes("runtime")
    ? { ...terms, ...cardTerms, rates: { ...terms.rates, runtime: [catalogRuntimeRate] } }
    : quotedTerms;
  const quotedConsent = { ...consent, ...cardTerms };
  const order = {
    id: "quote-1",
    organization: "acme",
    services: options.addRuntime
      ? ["runtime"]
      : options.runtime
        ? ["management", "runtime"]
        : ["management"],
    terms: quotedTerms,
    consent: quotedConsent,
    createdAt: "2026-12-14T00:00:00.000Z",
    expiresAt: options.expiresAt ?? "2026-12-14T00:15:00.000Z",
    accountRevision: 0,
    status: "pending",
    approvedAt: null,
    approval: null,
  };
  const status = {
    consent: options.enrolled ? quotedConsent : null,
    availableServices: options.availableServices,
    ...(!options.enrolled && options.availableServices?.length ? { rateCard: catalogTerms } : {}),
    active: { management: !!options.enrolled, runtime: false },
    anchor: options.enrolled ? "2026-12-14T00:00:00.000Z" : null,
    collection: options.enrolled
      ? {
          ...summary,
          ...cardTerms,
          state: "current",
          basePaidMicros: 2_000_000,
          collectedUsage: "10",
          uncollectedUsage: "0.00000001",
          pendingAmount: "10",
          recent: [
            {
              sequence: 2,
              kind: "threshold",
              status: "pending",
              amount: "10",
              usageAmount: "10",
              baseMicros: 0,
              usagePeriodStart: "2026-12-14T00:00:00.000Z",
              basePeriodStart: null,
              createdAt: "2026-12-14T01:00:00.000Z",
              settledAt: null,
            },
            {
              sequence: 1,
              kind: "activation",
              status: "paid",
              amount: "2",
              usageAmount: "0",
              baseMicros: 2_000_000,
              usagePeriodStart: null,
              basePeriodStart: "2026-12-14T00:00:00.000Z",
              createdAt: "2026-12-14T00:00:00.000Z",
              settledAt: "2026-12-14T00:00:01.000Z",
            },
          ],
        }
      : { ...summary, ...cardTerms },
  };
  const usage = options.enrolled
    ? {
        collectionMode: "threshold-v1",
        baseChargeMicros: 2_000_000,
        asOf: "2026-12-14T01:00:00.000Z",
        period: { start: "2026-12-14T00:00:00.000Z", end: "2027-01-14T00:00:00.000Z" },
        active: status.active,
        usageMicros: options.roundingExample ? 130_701 : 1,
        usageSubmicros: options.roundingExample ? 13 : 1,
        reservedMicros: options.roundingExample ? 43_579 : 0,
        ...(options.roundingExample ? { reservedSubmicros: 99 } : {}),
        projectedMicros: options.roundingExample ? 2_174_281 : 2_000_001,
        projectedSubmicros: options.roundingExample ? 12 : 1,
        minimumAdjustmentMicros: 0,
        byService: {
          management: {
            usageMicros: options.roundingExample ? 130_701 : 1,
            usageSubmicros: options.roundingExample ? 13 : 1,
            reservedMicros: options.roundingExample ? 43_579 : 0,
            ...(options.roundingExample ? { reservedSubmicros: 99 } : {}),
          },
          runtime: { usageMicros: 0, reservedMicros: 0 },
        },
        byApp: options.destinations
          ? {
              "app-id": { usageMicros: 1, reservedMicros: 0 },
              pooled: { usageMicros: 0, usageSubmicros: 1, reservedMicros: 0 },
            }
          : {},
        blocked: false,
      }
    : {
        asOf: "2026-12-14T00:00:00.000Z",
        period: null,
        active: status.active,
        usageMicros: 0,
        reservedMicros: 0,
        projectedMicros: 0,
        minimumAdjustmentMicros: 0,
        byService: {
          management: { usageMicros: 0, reservedMicros: 0 },
          runtime: { usageMicros: 0, reservedMicros: 0 },
        },
        byApp: {},
        blocked: false,
      };
  const sent: string[] = [];
  const page = createAccountPage({
    pageUrl,
    apiBaseUrl: "https://host.example/api/v1",
    usageLabel: options.usageLabel,
    authenticate: async () => session,
    apiFetch: async (request) => {
      const path = new URL(request.url).pathname;
      if (request.method === "POST") {
        sent.push(path);
        return Response.json({ id: "quote-1" });
      }
      if (path.endsWith("/status"))
        return Response.json(
          options.corrupt === "status"
            ? { ...status, collection: { ...summary, thresholdMicros: -1 } }
            : status,
        );
      if (path.endsWith("/usage"))
        return Response.json(
          options.corrupt === "usage"
            ? { ...usage, usageSubmicros: 100 }
            : options.history
              ? {
                  ...usage,
                  thresholdStatements: [
                    {
                      start: "2026-11-14T00:00:00.000Z",
                      end: "2026-12-14T00:00:00.000Z",
                      baseMicros: 2_000_000,
                      managementAmount: "3.4",
                      runtimeAmount: "0",
                      total: "5.4",
                      paymentCount: 2,
                      ...(options.cardMinimum
                        ? {
                            cardAdjustment: {
                              minimumMicros: 500_000,
                              thresholdMicros: 10_000_000,
                              final: true,
                              subcent: "0",
                              belowMinimum: "0",
                            },
                          }
                        : {}),
                    },
                  ],
                }
              : usage,
        );
      if (path.endsWith(`/statements/${Date.parse("2026-11-14T00:00:00.000Z")}/0`))
        return Response.json({
          statement: {
            start: "2026-11-14T00:00:00.000Z",
            end: "2026-12-14T00:00:00.000Z",
            baseMicros: 2_000_000,
            managementAmount: "3.4",
            runtimeAmount: "0",
            total: "5.4",
            paymentCount: 2,
            ...(options.cardMinimum
              ? {
                  cardAdjustment: {
                    minimumMicros: options.corrupt === "floor" ? 510_000 : 500_000,
                    thresholdMicros: 10_000_000,
                    final: true,
                    subcent: "0",
                    belowMinimum: "0",
                  },
                }
              : {}),
          },
          after: 0,
          nextAfter: null,
          payments: [
            {
              sequence: 1,
              kind: "activation",
              settledAt: "2026-11-14T00:00:00.000Z",
              amount: "2",
              appliedAmount: "2",
              component: "base",
            },
            {
              sequence: 2,
              kind: "renewal",
              settledAt: "2026-12-14T00:00:00.000Z",
              amount: "5.4",
              appliedAmount: options.corrupt === "allocation" ? "3.39" : "3.4",
              component: "usage",
            },
          ],
        });
      if (path.endsWith("/checkout-context"))
        return Response.json({
          paymentMethodId: options.enrolled ? "method-opaque" : null,
          paymentMethodUnavailable: false,
          pendingOrderId: null,
        });
      if (path.endsWith("/orders/quote-1"))
        return Response.json({
          order,
          state: options.orderState ?? "pending",
          active: status.active,
        });
      return new Response(null, { status: 404 });
    },
  });
  const get = (url = pageUrl) => page(new Request(url));
  const post = (fields: Record<string, string>) =>
    page(
      new Request(pageUrl, {
        method: "POST",
        headers: { Origin: "https://host.example" },
        body: new URLSearchParams(fields),
      }),
    );
  return { get, post, sent };
}

describe("threshold account page", () => {
  test("shows operator price before payment registration without old minimum or top-up", async () => {
    const f = fixture({ method: false, availableServices: ["management", "runtime"] });
    const response = await f.get();
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(html).toContain("<span>月額基本料</span><span>$2.00 / 月</span>");
    expect(html).toContain("<span>従量料金の自動精算</span><span>未精算 $10.00 ごと</span>");
    expect(html).toContain("月間総額上限");
    expect(html).toContain("見積もり時に設定");
    expect(html).toContain("支払い方法を登録する");
    expect(html).toContain("申込可能");
    expect(html).toContain('class="price-details"');
    expect(html).not.toContain('class="price-details" open');
    expect(html).toContain("料金バージョン operator-quote-1");
    expect(html).toContain("catalog-offer");
    expect(html).toContain("catalog-rev-1");
    const detailsStart = html.indexOf('<details class="price-details">');
    expect(detailsStart).toBeGreaterThan(-1);
    expect(
      html.indexOf("https://api.takoserver.com/takoform/v1/forms/catalog-offer"),
    ).toBeGreaterThan(detailsStart);
    expect(html.slice(0, detailsStart)).not.toContain(
      "https://api.takoserver.com/takoform/v1/forms/catalog-offer",
    );
    expect(html.indexOf('id="account-overview-title"')).toBeLessThan(
      html.indexOf('id="signup-title"'),
    );
    expect(html.indexOf("<span>月額基本料</span><span>$2.00 / 月</span>")).toBeLessThan(
      html.indexOf("料金バージョン"),
    );
    expect(html.match(/\$2\.00 \/ 月/g)?.length).toBe(1);
    expect(html).not.toContain("最低月額");
    expect(html).not.toContain("入金額を選ぶ");
    expect(html).not.toContain("<form");
  });
  test("review uses server rates and waits for payment success", async () => {
    const f = fixture();
    const html = await (await f.get(`${pageUrl}?order=quote-1`)).text();
    expect(html).toContain("1分あたり");
    expect(html).toContain("1 GB・30日あたり");
    expect(html).toContain("$0.03");
    expect(html).toContain("基本料の支払いに進む");
    expect(html).not.toContain("最低月額");
    const collecting = await (
      await fixture({ orderState: "collecting" }).get(`${pageUrl}?order=quote-1`)
    ).text();
    expect(collecting).toContain("決済を処理中");
    expect(collecting).not.toContain('name="action" value="approve"');
  });
  test("adding runtime after paying the shared base does not ask for another base payment", async () => {
    const link = `${pageUrl}?order=quote-1`;
    const paid = await (
      await fixture({ enrolled: true, addRuntime: true, cardMinimum: true }).get(link)
    ).text();
    expect(paid).toContain("今期の基本料は支払い済みです。この申込みで基本料は追加されません。");
    expect(paid).toContain("この条件で申し込む");
    expect(paid).toContain('name="action" value="approve"');
    expect(paid).toContain('name="confirm" value="yes" required');
    expect(paid).not.toContain("基本料の支払いに進む");
    expect(paid).not.toContain("UTC UTC");
    const renewal = await (
      await fixture({
        enrolled: true,
        addRuntime: true,
        expiresAt: "2027-01-14T00:05:00.000Z",
      }).get(link)
    ).text();
    expect(renewal).not.toContain("この申込みで基本料は追加されません");
  });
  test("card minimum and monthly adjustment terms are fixed in the quote and approval", async () => {
    const f = fixture({ cardMinimum: true });
    const html = await (await f.get(`${pageUrl}?order=quote-1`)).text();
    expect(html).toContain("カード決済の最低額");
    expect(html).toContain("$0.50");
    expect(html).toContain("1セント未満を切り捨てて翌月へ持ち越しません");
    expect(html).toContain("カード決済の最低額と月次端数処理");
    expect(html).not.toContain('name="cardMinimumMicros"');

    const summary = await fixture({
      enrolled: true,
      mobile: true,
      history: true,
      cardMinimum: true,
    }).get();
    const summaryHtml = await summary.text();
    expect(summaryHtml).toContain("カード決済の最低額");
    expect(summaryHtml).toContain("最低額未満なら運営が負担");
    expect(summaryHtml).toContain("1セント未満の運営負担 $0.00");
    expect(summaryHtml).toContain("最低額未満の運営負担 $0.00");
  });
  test("the card detail must match the same adjustment and the applied payment total", async () => {
    const url = `${pageUrl}?statement=${Date.parse("2026-11-14T00:00:00.000Z")}&after=0`;
    const detail = (corrupt?: string) =>
      fixture({
        enrolled: true,
        mobile: true,
        history: true,
        cardMinimum: true,
        ...(corrupt ? { corrupt } : {}),
      }).get(url);
    expect((await detail()).status).toBe(200);
    expect((await detail("allocation")).status).toBe(503);
    expect((await detail("floor")).status).toBe(503);
    // Earlier contracts without a card minimum must reconcile to the same total.
    const legacy = { enrolled: true, mobile: true, history: true };
    expect((await fixture(legacy).get(url)).status).toBe(200);
    expect((await fixture({ ...legacy, corrupt: "allocation" }).get(url)).status).toBe(503);
  });
  test("runtime rate precision and renewed allowance use the USD payment terms", async () => {
    const f = fixture({ runtime: true });
    const response = await f.get(`${pageUrl}?order=quote-1`);
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(html).toContain("USD 0.00000001");
    expect(html).toContain("小数点以下8桁");
    expect(html).toContain("USD 28");
    expect(html).toContain("月間上限と支払い状況の範囲");
    expect(html).not.toContain("残高の範囲");
  });
  test("usage labels clarify shared destinations without replacing references, timestamps or money", async () => {
    const f = fixture({
      enrolled: true,
      destinations: true,
      usageLabel: (ref) => (ref === "pooled" ? "アプリの稼働（合算）" : "<img src=x> & 検証"),
    });
    const html = await (await f.get()).text();
    expect(html).toContain("<summary>利用先ごとの内訳</summary>");
    expect(html).toContain("<bdi>アプリの稼働（合算）</bdi>");
    expect(html).toContain("利用先ID <bdi>pooled</bdi>");
    expect(html).toContain("利用先ID <bdi>app-id</bdi>");
    expect(html).toContain("&lt;img src=x&gt; &amp; 検証");
    expect(html).not.toContain("<img src=x>");
    expect(html).toContain("集計時点 2026-12-14 01:00 UTC");
    expect(html.match(/集計時点/g)).toHaveLength(1);
    expect(html).not.toContain("Z UTC");
    expect(html).not.toContain("予約 $0.00<");
    expect(html).toContain("$0.00000001");
    expect(html).toContain("$0.000001");
  });

  test("an absent or invalid display label keeps the original usage and mobile read-only access", async () => {
    const f = fixture({
      enrolled: true,
      mobile: true,
      destinations: true,
      usageLabel: (ref) => {
        if (ref === "pooled") throw new Error("private error");
        return "private\u202einfo";
      },
    });
    const html = await (await f.get()).text();
    expect(html).toContain("<bdi>pooled</bdi>");
    expect(html).toContain("<bdi>app-id</bdi>");
    expect(html).not.toContain("private");
    expect(html).not.toContain("Z UTC");
    expect(html).not.toContain("<form");
  });

  test("current usage and collection keep eight decimal places and monthly headroom", async () => {
    const f = fixture({ enrolled: true, mobile: true });
    const response = await f.get();
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(html).toContain('Takoserver での実行 <span class="pill ">利用中</span>');
    expect(html).toContain('aria-labelledby="billing-summary-title"');
    expect(html).toContain('<h3 id="billing-summary-title">今期のご利用額</h3>');
    expect(html).toContain('<p class="amount">$2.00</p>');
    expect(html).toContain(
      "基本料と確定した利用分の合計です。予約中の料金は、使った分だけ加算されます。",
    );
    expect(html).toContain("<summary>金額の内訳</summary>");
    expect(html).toContain("<span>組織共通の月額基本料</span><span>$2.00 / 月</span>");
    expect(html).toContain("<span>実測した従量利用</span><span>$0.00000101</span>");
    expect(html).toContain("<span>予約中</span><span>$0.00</span>");
    expect(html).toContain("<span>月間総額上限</span><span>$30.00</span>");
    expect(html).toContain("<span>上限までの残り</span><span>$27.99</span>");
    expect(html).toContain("<span>予約分を引いた残り</span><span>$27.99999899</span>");
    expect(html).toContain(
      "未精算分が $10.00 に達したとき、または請求期間の終了時に自動精算します。",
    );
    expect(html).toContain("次回更新 2027-01-14 00:00 UTC");
    expect(html.match(/\$2\.00 \/ 月/g)?.length).toBe(1);
    expect(html.match(/<span>月間総額上限<\/span>/g)?.length).toBe(1);
    expect(html.indexOf('id="account-overview-title"')).toBeLessThan(
      html.indexOf('id="billing-summary-title"'),
    );
    expect(html.indexOf('id="billing-summary-title"')).toBeLessThan(
      html.indexOf('id="usage-title"'),
    );
    expect(html).toContain("契約の変更は購入権限のあるWebセッションで行えます。");
    expect(html).toContain("$2.00000101");
    expect(html.match(/\$2\.00000101/g)?.length).toBe(1);
    expect(html).toContain("未精算の従量料金");
    expect(html).toContain("$0.00000001");
    expect(html).toContain("最近の支払い");
    expect(html).not.toContain('href="#cancel-management"');
    expect(html).not.toContain('href="/account/payment-method"');
    expect(html).not.toContain("<form");
  });

  test("threshold headline truncates base plus measured use to cents and keeps holds in exact details and cap headroom", async () => {
    const f = fixture({ enrolled: true, roundingExample: true });
    const response = await f.get();
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(html).toContain('<h3 id="billing-summary-title">今期のご利用額</h3>');
    expect(html).toContain('<p class="amount">$2.13</p>');
    expect(html).toContain("<span>上限までの残り</span><span>$27.82</span>");
    expect(html.slice(0, html.indexOf("<summary>金額の内訳</summary>"))).not.toContain(
      "$2.17428112",
    );
    expect(html).toContain("<span>実測した従量利用</span><span>$0.13070113</span>");
    expect(html).toContain("<span>予約中</span><span>$0.04357999</span>");
    expect(html).toContain("<span>上限計算用合計（予約分を含む）</span><span>$2.17428112</span>");
    expect(html).toContain("<span>予約分を引いた残り</span><span>$27.82571888</span>");
  });
  test("active web subscription has one readable summary and direct payment and individual-cancel access", async () => {
    const html = await (await fixture({ enrolled: true }).get()).text();
    expect(html.indexOf('id="billing-summary-title"')).toBeLessThan(
      html.indexOf('id="usage-title"'),
    );
    expect(html).toContain('href="/account/payment-method">支払い方法を確認・変更</a>');
    expect(html).toContain('href="#cancel-management">契約を終了</a>');
    expect(html).toContain('id="cancel-management"');
    expect(html).not.toContain('href="#payment-action"');
    expect(html.match(/支払い方法を確認・変更/g)?.length).toBe(1);
  });
  test("a new USD subscriber gets one quote action after costs and terms, without a duplicate overview CTA", async () => {
    const html = await (
      await fixture({ availableServices: ["management", "runtime"] }).get()
    ).text();
    expect(html).toContain("$2.00 / 月");
    expect(html).toContain("未精算 $10.00 ごと");
    expect(html).toContain('id="signup-title"');
    expect(html).toContain("選択したサービスの見積もりへ");
    expect(html).not.toContain('href="#signup-title"');
    expect(html.match(/選択したサービスの見積もりへ/g)?.length).toBe(1);
  });
  test("mobile page shows a closed statement and its redacted allocations", async () => {
    const f = fixture({ enrolled: true, mobile: true, history: true });
    const startMs = Date.parse("2026-11-14T00:00:00.000Z");
    const summary = await f.get();
    const summaryHtml = await summary.text();
    expect(summary.status).toBe(200);
    expect(summaryHtml).toContain("確定した月次明細");
    expect(summaryHtml).toContain(`?statement=${startMs}&amp;after=0`);
    const detail = await f.get(`${pageUrl}?statement=${startMs}&after=0`);
    const detailHtml = await detail.text();
    expect(detail.status).toBe(200);
    expect(detailHtml).toContain("決済全体 $5.40");
    expect(detailHtml).toContain("$3.40");
    expect(detailHtml).not.toContain("<form");
    expect(detailHtml).not.toContain("paymentMethodId");
  });
  test("the management-only offer never solicits a runtime purchase and a closed offer keeps cancellation", async () => {
    const managed = fixture({ availableServices: ["management"] });
    const html = await (await managed.get()).text();
    expect(html).toContain('name="service" value="management"');
    expect(html).not.toContain('name="service" value="runtime"');
    const refused = await managed.post({
      action: "quote",
      csrf,
      service: "runtime",
      requestId: "a".repeat(32),
      maximum: "10",
    });
    expect(refused.status).toBe(409);
    expect(managed.sent).toEqual([]);
    const paused = fixture({ enrolled: true, availableServices: [] });
    const prior = await (await paused.get()).text();
    expect(prior).toContain("現在、新たに申し込めるサービスはありません");
    expect(prior).toContain('value="cancel"');
    expect(prior).not.toContain('value="quote"');
    for (const services of [["runtime", "management"], ["bad"], ["management", "management"]])
      expect((await fixture({ availableServices: services }).get()).status).toBe(503);
  });
  test("invalid server values and invalid caps cannot purchase", async () => {
    for (const corrupt of ["status", "usage"]) {
      const f = fixture({ enrolled: corrupt === "usage", corrupt });
      expect((await f.get()).status).toBe(503);
    }
    const f = fixture();
    const response = await f.post({
      action: "quote",
      csrf,
      requestId: "a".repeat(32),
      service: "management",
      maximum: "2.001",
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("月間上限は基本料以上のセント単位で入力してください。");
    expect(f.sent).toHaveLength(0);
  });
  test("double-submit approve while collecting redirects idempotently without re-posting", async () => {
    const collecting = fixture({ orderState: "collecting" });
    const response = await collecting.post({
      action: "approve",
      csrf,
      orderId: "quote-1",
      confirm: "yes",
    });
    expect(response.status).toBe(303);
    expect(response.headers.get("Location")).toBe(`${pageUrl}?order=quote-1`);
    expect(collecting.sent).toEqual([]);

    const failed = fixture({ orderState: "payment-failed" });
    const declined = await failed.post({
      action: "approve",
      csrf,
      orderId: "quote-1",
      confirm: "yes",
    });
    expect(declined.status).toBe(409);
    expect(failed.sent).toEqual([]);
  });
});
