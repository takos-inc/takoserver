import { describe, expect, test } from "bun:test";
import { type AccountPageSession, createAccountPage } from "../src/billing/account-page.ts";

const baseMicros = 100_000_000;
const orderId = "order-20261214";
const csrf = "a".repeat(48);

function fixture(
  options: {
    suspended?: boolean;
    deficitMicros?: number;
    reservedMicros?: number;
    fundedThrough?: string;
    balanceMicros?: number;
    audience?: "web" | "mobile-read";
    fundingPath?: string;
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
  const status = {
    consent: null,
    active: { management: false, runtime: false },
    anchor: null,
    wallet: {
      currency: "JPY",
      monthlyBaseMicros: baseMicros,
      balanceMicros,
      reservedMicros: options.reservedMicros ?? 0,
      availableMicros: options.suspended ? 0 : balanceMicros,
      deficitMicros: options.deficitMicros ?? 0,
      fundedThrough: options.fundedThrough ?? null,
      suspended: options.suspended ?? false,
    },
  };
  const usage = {
    currency: "JPY",
    asOf: "2026-12-14T03:00:00.000Z",
    period: null,
    active: { management: false, runtime: false },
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
  const context = { paymentMethodId: null, paymentMethodUnavailable: false, pendingOrderId: null };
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
    runtimeAllowance: { method: "runtime-budget-v1", asset: "JPY", maximumAmount: "200" },
  };
  const order = {
    id: orderId,
    organization: "org-safe",
    services: ["management", "runtime"],
    terms,
    consent: {
      currency: "JPY",
      taxMode: "inclusive",
      minimumMicros: 0,
      monthlyBaseMicros: baseMicros,
      maximumMicros: 300_000_000,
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
        return Response.json({ ...context, pendingOrderId: audience === "web" ? orderId : null });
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
    expect(html).toContain("JPY ¥2.500000");
    expect(html).toContain("JPY ¥200");
    expect(html).toContain("上限と更新条件を確認して申し込みます");
    expect(html).not.toContain("method-private-id");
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
