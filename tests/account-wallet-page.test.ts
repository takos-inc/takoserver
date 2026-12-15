import { describe, expect, test } from "bun:test";
import { type AccountPageSession, createAccountPage } from "../src/billing/account-page.ts";

const baseMicros = 100_000_000;
const orderId = "order-20261214";
const csrf = "a".repeat(48);

function fixture(
  options: {
    suspended?: boolean;
    walletHistory?: unknown;
    monthlyRuntime?: boolean;
    deficitMicros?: number;
    reservedMicros?: number;
    fundedThrough?: string;
    balanceMicros?: number;
    noPrice?: boolean;
    baseOnly?: "quote" | "active" | "ended";
    activeCap?: number;
    wrongBase?: boolean;
    methodUnavailable?: boolean;
    audience?: "web" | "mobile-read";
    fundingPath?: string;
    mismatchedCollection?: boolean;
  } = {},
) {
  const balanceMicros = options.balanceMicros ?? 300_000_000;
  const audience = options.audience ?? "web";
  const session: AccountPageSession =
    audience === "web"
      ? {
          audience,
          organizationLabel: "組織 A",
          csrfToken: csrf,
          paymentMethod: { id: "method-private-id", label: "登録済みの支払い方法" },
          ...(options.fundingPath === undefined ? {} : { fundingPath: options.fundingPath }),
        }
      : { audience, organizationLabel: "組織 A" };
  const existing =
    options.activeCap !== undefined ||
    options.baseOnly === "active" ||
    options.baseOnly === "ended";
  const status = {
    ...(options.mismatchedCollection
      ? {
          collection: {
            collectionMode: "threshold-v1",
            state: "unstarted",
            monthlyBaseMicros: 2_000_000,
            thresholdMicros: 10_000_000,
            cardMinimumMicros: 500_000,
            basePaidMicros: 0,
            collectedUsage: "0",
            uncollectedUsage: "0",
            pendingAmount: "0",
            recent: [],
          },
        }
      : {}),
    ...(options.noPrice ? { quoteUnavailable: true } : {}),
    consent: existing
      ? {
          currency: "JPY",
          minimumMicros: 0,
          monthlyBaseMicros: baseMicros,
          maximumMicros: options.activeCap ?? baseMicros,
        }
      : null,
    active: { management: existing && options.baseOnly !== "ended", runtime: false },
    anchor: existing ? "2026-12-14T02:00:00.000Z" : null,
    wallet: {
      currency: "JPY",
      monthlyBaseMicros: options.noPrice ? null : baseMicros,
      balanceMicros,
      reservedMicros: options.reservedMicros ?? 0,
      availableMicros: options.suspended ? 0 : balanceMicros - (options.reservedMicros ?? 0),
      deficitMicros: options.deficitMicros ?? 0,
      fundedThrough: options.fundedThrough ?? null,
      suspended: options.suspended ?? false,
    },
  };
  const usage = {
    ...(options.walletHistory ? { walletHistory: options.walletHistory } : {}),
    currency: "JPY",
    asOf: "2026-12-14T03:00:00.000Z",
    period: null,
    active: status.active,
    baseChargeMicros: status.consent ? baseMicros : 0,
    usageMicros: 0,
    reservedMicros: existing ? (options.reservedMicros ?? 0) : 0,
    projectedMicros: existing ? baseMicros + (options.reservedMicros ?? 0) : 0,
    minimumAdjustmentMicros: 0,
    byService: {
      management: { usageMicros: 0, reservedMicros: existing ? (options.reservedMicros ?? 0) : 0 },
      runtime: { usageMicros: 0, reservedMicros: 0 },
    },
    byApp: {},
    blocked: false,
  };
  const context = {
    paymentMethodId: status.consent && !options.methodUnavailable ? "method-private-id" : null,
    paymentMethodUnavailable: options.methodUnavailable ?? false,
    pendingOrderId: null,
  };
  const terms = {
    currency: "JPY",
    taxMode: "inclusive",
    minimumMicros: 0,
    monthlyBaseMicros: baseMicros,
    priceVersion: "yen-rates-1",
    billingPeriod: "utc-monthly-anniversary",
    rates: {
      management: {
        runner: { unit: "Runner-minute", unitMicros: 2_000_000 },
        state: { unit: "MiB-hour", unitMicros: 1_000_000 },
      },
      runtime: [
        {
          id: "runtime-offer",
          revision: "revision-1",
          form: "worker-form",
          billingPrecision: 6,
          components: [{ id: "request", kind: "action", action: "create", price: "2.500000" }],
        },
      ],
    },
    runtimeAllowance: {
      method: "runtime-budget-v1",
      asset: "JPY",
      maximumAmount: "200",
      ...(options.monthlyRuntime ? { renewal: "monthly-usage-v1" } : {}),
    },
  };
  const order = {
    id: orderId,
    organization: "org-safe",
    services: options.baseOnly ? ["management"] : ["management", "runtime"],
    terms: options.baseOnly
      ? { ...terms, runtimeAllowance: undefined, rates: { management: terms.rates.management } }
      : {
          ...terms,
          monthlyBaseMicros: options.wrongBase ? 90_000_000 : baseMicros,
          runtimeAllowance: {
            ...terms.runtimeAllowance,
            maximumAmount: options.wrongBase ? "210" : "200",
          },
        },
    consent: {
      currency: "JPY",
      taxMode: "inclusive",
      minimumMicros: 0,
      monthlyBaseMicros: options.wrongBase ? 90_000_000 : baseMicros,
      maximumMicros: options.baseOnly ? baseMicros : 300_000_000,
      priceVersion: "yen-rates-1",
      paymentMethodId: "method-private-id",
    },
    createdAt: "2026-12-14T02:00:00.000Z",
    expiresAt: "2026-12-14T04:00:00.000Z",
  };
  const seen: string[] = [];
  const submissions: Record<string, unknown>[] = [];
  const page = createAccountPage({
    pageUrl: "https://host.example/account",
    apiBaseUrl: "https://host.example/api/v1",
    authenticate: async () => session,
    apiFetch: async (request) => {
      const path = new URL(request.url).pathname;
      seen.push(path);
      if (path.endsWith("/status")) return Response.json(status);
      if (path.endsWith("/usage")) return Response.json(usage);
      if (path.endsWith("/checkout-context"))
        return Response.json({
          ...context,
          pendingOrderId:
            audience === "web" &&
            !options.noPrice &&
            options.baseOnly !== "active" &&
            options.baseOnly !== "ended"
              ? orderId
              : null,
        });
      if (path.endsWith("/quotes") && request.method === "POST") {
        submissions.push((await request.json()) as Record<string, unknown>);
        return Response.json({ id: orderId }, { status: 201 });
      }
      if (path.endsWith(`/orders/${orderId}`))
        return Response.json({ order, state: "pending", active: status.active });
      return new Response(null, { status: 404 });
    },
  });
  return { page, seen, submissions };
}

describe("JPY account wallet page", () => {
  test("rejects simultaneous card and wallet navigation even before the first approval", async () => {
    for (const audience of ["web", "mobile-read"] as const) {
      const f = fixture({ audience, mismatchedCollection: true, fundingPath: "/account/funding" });
      const response = await f.page(new Request("https://host.example/account"));
      expect(response.status).toBe(503);
      const html = await response.text();
      expect(html).not.toContain("/account/funding");
      expect(html).not.toContain("/account/payment-method");
      expect(f.submissions).toHaveLength(0);
    }
  });
  test("a wallet without a compatible plan stays readable on Web and mobile without a false price or quote", async () => {
    for (const audience of ["web", "mobile-read"] as const) {
      const f = fixture({ audience, noPrice: true, fundingPath: "/account/funding" });
      const res = await f.page(new Request("https://host.example/account"));
      const html = await res.text();
      expect(res.status).toBe(200);
      expect(html).toContain("残高</span><span>¥300");
      expect(html).toContain("未契約");
      expect(html).not.toContain("¥0 / 月");
      expect(html).not.toContain('name="action" value="quote"');
      expect(html).not.toContain('name="action" value="approve"');
      expect(html).not.toContain('href="/account/funding"');
      if (audience === "web") {
        expect(html).toContain("現在の料金表");
        const sent = await f.page(
          new Request("https://host.example/account", {
            method: "POST",
            headers: { Origin: "https://host.example" },
            body: new URLSearchParams({
              action: "quote",
              csrf,
              requestId: "a".repeat(48),
              service: "management",
              maximum: "500",
            }),
          }),
        );
        expect(sent.status).toBe(409);
        expect(f.submissions).toHaveLength(0);
      }
    }
  });

  test("shows the configured base, shared balance and local funding link before enrollment", async () => {
    const f = fixture({ fundingPath: "/account/funding" });
    const response = await f.page(new Request("https://host.example/account"));
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(html).toContain("月額基本料 ¥100");
    expect(html).toContain("組織の共通ウォレット");
    expect(html).toContain("残高</span><span>¥300");
    expect(html).toContain("利用可能</span><span>¥300");
    expect(html).toContain("月間の総額上限 (円)");
    expect(html).toContain('<a href="/account/funding">');
    expect(html).not.toContain("method-private-id");
  });

  test("renders JPY terms and positive runtime allowance before explicit approval", async () => {
    const f = fixture();
    const response = await f.page(new Request(`https://host.example/account?order=${orderId}`));
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(html).toContain("JPY / 税込み");
    expect(html).toContain("組織共通の月額基本料</span><span>¥100 / 月");
    expect(html).toContain("同意する月間総額上限</span><span>¥300");
    expect(html).toContain("従量料金の月間上限</span><span>¥200");
    expect(html).toContain("JPY ¥2.500000");
    expect(html).toContain("JPY ¥200");
    expect(html).toContain("上限と更新条件を確認して申し込みます");
    expect(html).toContain("毎月の更新時に");
    expect(html).toContain("カードからの自動入金はありません");
    expect(html).not.toContain("更新時には明示的な承認が必要");
    expect(html).not.toContain("method-private-id");
  });

  test("only an order offering recurring runtime authority asks to replenish settled usage", async () => {
    const show = async (monthlyRuntime: boolean) => {
      const r = await fixture({ monthlyRuntime }).page(
        new Request("https://host.example/account?order=" + orderId),
      );
      expect(r.status).toBe(200);
      return r.text();
    };
    const monthly = await show(true);
    expect(monthly).toContain("前の期間までに支払った稼働費の分だけ利用枠を補います");
    expect(monthly).toContain("枠の補充で入金やカード決済は発生しません");
    expect(monthly).not.toContain("自動で補充されません");
    const original = await show(false);
    expect(original).toContain("自動で補充されません");
    expect(original).not.toContain("利用枠を補います");
  });
  test("an expired paid-through date permits explicit reactivation with enough new funds", async () => {
    const f = fixture({ fundedThrough: "2026-11-30T00:00:00.000Z", balanceMicros: baseMicros });
    const response = await f.page(new Request(`https://host.example/account?order=${orderId}`));
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(html).toContain('name="action" value="approve"');
    expect(html).not.toContain("入金済み期間が終了しています");
  });
  test("a reversed deposit keeps the account page readable without offering new paid service", async () => {
    for (const [balanceMicros, deficitMicros, reservedMicros] of [
      [0, 137_000_000, 0],
      [20_000_000, 0, 60_000_000],
      [50_000_000, 0, 0],
    ] as const) {
      const f = fixture({ suspended: true, balanceMicros, deficitMicros, reservedMicros });
      const r = await f.page(new Request("https://host.example/account"));
      expect(r.status).toBe(200);
      const html = await r.text();
      expect(html).toContain("ウォレットは停止中です");
      expect(html).not.toContain('name="action" value="approve"');
      expect(html).not.toContain('name="action" value="quote"');
    }
  });
  test("does not offer activation when available funds are below the base", async () => {
    const f = fixture({ balanceMicros: 50_000_000 });
    const response = await f.page(new Request(`https://host.example/account?order=${orderId}`));
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(html).toContain("まだ有効化されていません");
    expect(html).not.toContain('name="action" value="approve"');
    expect(html).toContain('name="action" value="quote"');
  });

  test("a funding shortfall uses spendable funds and rounds up only the required deposit", async () => {
    for (const [balanceMicros, reservedMicros, missing] of [
      [0, 0, "¥100"],
      [50_000_000, 0, "¥50"],
      [baseMicros - 1, 0, "¥1"],
      [baseMicros, 1_000_001, "¥2"],
    ] as const) {
      const f = fixture({ balanceMicros, reservedMicros, fundingPath: "/account/funding" });
      const html = await (await f.page(new Request("https://host.example/account"))).text();
      expect(html).toContain(`基本料の支払いに必要な入金額は ${missing} です`);
      expect(html).not.toContain("不足額");
      expect(html).toContain("入金だけでは契約は始まりません");
      const funding = html.indexOf('href="/account/funding"');
      expect(funding).toBeGreaterThan(html.indexOf("必要な入金額"));
      expect(funding).toBeLessThan(html.indexOf("組織の共通ウォレット"));
      expect(html.indexOf("必要な入金額")).toBeLessThan(html.indexOf("JPY ¥2.500000"));
      expect(html).not.toContain('name="action" value="approve"');
      expect(html).toContain('href="/account/funding"');
      expect(f.submissions).toEqual([]);
    }
  });

  test("a covered period, missing method, suspended wallet or changed price never prompts for an additional deposit", async () => {
    for (const [options, canApprove] of [
      [{ fundedThrough: "2027-01-14T02:00:00.000Z" }, true],
      [{ methodUnavailable: true }, false],
      [{ suspended: true, deficitMicros: 1_000_000 }, false],
      [{ wrongBase: true }, false],
      [{ wrongBase: true, balanceMicros: 500_000_000 }, false],
    ] as const) {
      const f = fixture({ balanceMicros: 0, ...options });
      const html = await (await f.page(new Request("https://host.example/account"))).text();
      expect(html).toContain("見積もりと承認");
      expect(html).not.toContain("必要な入金額");
      if ("suspended" in options) expect(html).toContain("入金取消による不足額</span><span>¥1");
      expect(html.includes('name="action" value="approve"')).toBe(canApprove);
    }
  });

  test("a base-only cap discloses zero usage before consent and does not offer an impossible runtime add-on", async () => {
    for (const baseOnly of ["quote", "active", "ended"] as const) {
      const f = fixture({
        baseOnly,
        fundedThrough: baseOnly === "active" ? "2027-01-14T02:00:00.000Z" : undefined,
      });
      const html = await (await f.page(new Request("https://host.example/account"))).text();
      expect(html).toContain("従量利用や稼働契約の追加はできません");
      expect(html).toContain("入金や再契約で上限は変わりません");
      expect(html.includes('type="checkbox" name="service" value="runtime"')).toBe(
        baseOnly === "quote",
      );
      expect(html.includes('type="checkbox" name="service" value="management"')).toBe(
        baseOnly !== "active",
      );
      if (baseOnly === "quote") {
        expect(html).toContain("従量料金の月間上限</span><span>¥0");
        expect(html.indexOf("従量利用や稼働契約")).toBeLessThan(
          html.indexOf('name="action" value="approve"'),
        );
        expect(html).not.toContain("単価、最低額");
      }
      if (baseOnly === "ended") {
        expect(html).toContain("サービスの再開");
        expect(html.indexOf("サービスの再開")).toBeLessThan(html.indexOf("組織の共通ウォレット"));
      }
      if (baseOnly === "active") {
        expect(html).toContain('name="action" value="cancel"');
        expect(html).not.toContain('name="action" value="quote"');
      }
    }
  });

  test("converts a whole-yen cap to micros and rejects fractional yen", async () => {
    const f = fixture();
    const post = (maximum: string) =>
      f.page(
        new Request("https://host.example/account", {
          method: "POST",
          headers: { Origin: "https://host.example" },
          body: new URLSearchParams([
            ["action", "quote"],
            ["csrf", csrf],
            ["requestId", "a".repeat(48)],
            ["service", "management"],
            ["maximum", maximum],
          ]),
        }),
      );
    const accepted = await post("150");
    expect(accepted.status).toBe(303);
    expect(f.submissions[0]?.maximumMicros).toBe(150_000_000);
    const rejected = await post("150.5");
    expect(rejected.status).toBe(400);
    expect(f.submissions).toHaveLength(1);
  });

  test("mobile separates wallet funds from this period's cap after the base and holds", async () => {
    for (const [balanceMicros, remaining, reason] of [
      [400_000_000, "¥0", "今期の月間上限に達した"],
      [20_000_000, "¥80", "利用可能な残高がない"],
      [400_000_000, "¥80", null],
    ] as const) {
      const f = fixture({
        audience: "mobile-read",
        balanceMicros,
        reservedMicros: 20_000_000,
        activeCap: remaining === "¥0" ? 120_000_000 : 200_000_000,
        fundedThrough: "2027-01-14T02:00:00.000Z",
      });
      const html = await (await f.page(new Request("https://host.example/account"))).text();
      expect(html).toContain(`今期の残り上限</span><span>${remaining}</span>`);
      expect(html.includes("新しい従量利用を停止しています")).toBe(reason !== null);
      if (reason) expect(html).toContain(reason);
      expect(html).not.toMatch(/<form|href=/);
    }
  });

  test("keeps the mobile view read-only and omits the configured funding link", async () => {
    const f = fixture({ audience: "mobile-read", fundingPath: "/account/funding" });
    const response = await f.page(new Request("https://host.example/account"));
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(html).toContain("組織の共通ウォレット");
    expect(html).not.toContain("/account/funding");
    expect(html).not.toContain("<a ");
    expect(html).not.toContain("<form");
    expect(f.seen).not.toContain("/api/v1/account/checkout-context");
  });

  test("shows final charges separately from cash movements on Web and mobile", async () => {
    const walletHistory = {
      statements: [
        {
          start: "2026-10-01T00:00:00.000Z",
          end: "2026-11-01T00:00:00.000Z",
          baseMicros,
          managementMicros: 20_000_000,
          runtimeMicros: 80_000_000,
          totalMicros: 200_000_000,
          releasedMicros: 12_000_000,
        },
      ],
      funding: [
        { kind: "reversal", amountMicros: 500_000_000, postedAt: "2026-11-02T13:05:00.000Z" },
        { kind: "deposit", amountMicros: 500_000_000, postedAt: null },
      ],
    };
    for (const audience of ["web", "mobile-read"] as const) {
      const r = await fixture({ audience, walletHistory }).page(
        new Request("https://host.example/account"),
      );
      const page = await r.text();
      expect(r.status).toBe(200);
      expect(page).toContain("確定明細と入金履歴");
      expect(page).toContain("基本料 ¥100 ・管理 ¥20 ・稼働 ¥80");
      expect(page).toContain("未使用の予約解除額 ¥12");
      expect(page).toContain("<strong>¥200</strong>");
      expect(page).toContain("+¥500");
      expect(page).toContain("−¥500");
      expect(page).toContain("2026-11-02 13:05 UTC");
      expect(page).toContain("記録日時なし");
      if (audience === "mobile-read") {
        expect(page).not.toContain("<form");
        expect(page).not.toContain("<a ");
      }
    }
    for (const malformed of [
      {
        ...walletHistory,
        statements: [{ ...walletHistory.statements[0], end: "2026-10-02T00:00:00.000Z" }],
      },
      {
        ...walletHistory,
        funding: [{ ...walletHistory.funding[0], postedAt: "2027-01-01T00:00:00.000Z" }],
      },
      {
        ...walletHistory,
        statements: [{ ...walletHistory.statements[0], totalMicros: 700_000_000 }],
      },
      { ...walletHistory, funding: [{ ...walletHistory.funding[0], paymentId: "hidden-payment" }] },
      { ...walletHistory, funding: [{ ...walletHistory.funding[0], postedAt: "bad-date" }] },
    ]) {
      const r = await fixture({ walletHistory: malformed }).page(
        new Request("https://host.example/account"),
      );
      expect(r.status).toBe(503);
      expect(await r.text()).not.toContain("hidden-payment");
    }
  });
  test("rejects funding paths with authority, query, fragment or encoded delimiters", async () => {
    for (const fundingPath of [
      "//evil.example/pay",
      "/pay?next=/",
      "/pay#top",
      "/pay%3Fnext",
      "/pay/../internal",
    ]) {
      const f = fixture({ fundingPath });
      const response = await f.page(new Request("https://host.example/account"));
      expect(response.status).toBe(503);
      expect(f.seen).toHaveLength(0);
    }
  });
});
