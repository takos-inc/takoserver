import { describe, expect, test } from "bun:test";
import {
  type CheckoutTerms,
  type CheckoutCatalog,
  SubscriptionCheckout,
} from "../src/billing/checkout.ts";
import { type AccountAuthentication, createAccountApi } from "../src/billing/http.ts";
import { BillingLedger } from "../src/billing/ledger.ts";
import type { Authorize, Grants, Principal } from "../src/core/access.ts";
import { Problem } from "../src/core/problem.ts";
import { get, put } from "../src/storage/transaction.ts";
import { memoryStore } from "./memory.ts";

const baseUrl = "https://host.example/api/v1";
const webOrigin = "https://hosted.example";
const at = "2026-12-12T10:00:00.000Z";
const csrf = "server-session-csrf-token-0123456789";
const bearer = `Bearer ${"a".repeat(43)}`;
const terms: CheckoutCatalog = {
  currency: "USD",
  taxMode: "inclusive",
  minimumMicros: 2_000_000,
  priceVersion: "mock-1",
  billingPeriod: "utc-monthly-anniversary",
};
const quote = {
  services: ["management", "runtime"],
  maximumMicros: 10_000_000,
  paymentMethodId: "mock-pm",
};
const owner: Principal = { organization: "acme", actor: "owner", sessionId: null };
const grant: Authorize = function* (principal) {
  const rights = yield* get<Grants>("test-grants", principal.actor);
  if (!rights) throw new Problem(403, "forbidden");
  return rights;
};
function fixture() {
  const store = memoryStore();
  let current: AccountAuthentication | null = {
    principal: owner,
    audience: "web",
    credential: "cookie",
    csrfToken: csrf,
  };
  let time = at;
  let nextId = 0;
  const checkout = new SubscriptionCheckout(store, grant, {
    management: () => ({
      priceVersion: terms.priceVersion,
      runnerUnit: "runner-minute",
      stateUnit: "MiB-hour",
      runnerUnitMicros: 10_000,
      stateUnitMicros: 41,
    }),
    terms: () => terms,
    paymentMethodUsable: function* (_principal, _organization, id) {
      yield* get("test-payment", id);
      return id === "mock-pm";
    },
    now: () => time,
    newOrderId: () => `order-${++nextId}`,
  });
  const ledger = new BillingLedger(store, grant);
  const fetch = createAccountApi({
    baseUrl,
    checkout,
    ledger,
    authenticate: async () => current,
    webOrigins: [webOrigin],
    now: () => time,
  });
  const set = (value: AccountAuthentication | null) => {
    current = value;
  };
  const setTime = (value: string) => {
    time = value;
  };
  const setGrant = (organization: string, actor: string, rights: Grants) =>
    store.transact(organization, function* () {
      yield* put("test-grants", actor, rights);
    });
  const request = (
    path: string,
    method = "GET",
    value?: unknown,
    extra: Record<string, string> = {},
  ) => {
    const headers = new Headers({
      Cookie: "session=trusted",
      Origin: webOrigin,
      "X-CSRF-Token": csrf,
      ...(value === undefined ? {} : { "Content-Type": "application/json" }),
      ...extra,
    });
    if (extra.Cookie === "") headers.delete("Cookie");
    return fetch(
      new Request(`${baseUrl}/account${path}`, {
        method,
        headers,
        ...(value === undefined ? {} : { body: JSON.stringify(value) }),
      }),
    );
  };
  return { checkout, ledger, fetch, request, set, setTime, setGrant };
}
async function prepared() {
  const f = fixture();
  await f.setGrant("acme", "owner", { write: true, billing: true });
  return f;
}
function body<T>(response: Response): Promise<T> {
  return response.json() as Promise<T>;
}

describe("public account checkout HTTP", () => {
  test("standalone recovery is bound to its authenticated actor and separate from Workspace requests", async () => {
    const f = await prepared();
    const result = await f.request("/quotes", "POST", quote, {
      "Idempotency-Key": "standalone-quote-01",
    });
    expect(result.status).toBe(201);
    const order = await body<{ id: string }>(result);
    expect(await body(await f.request("/checkout-context"))).toMatchObject({
      pendingOrderId: order.id,
    });
    await f.setGrant("acme", "other", { write: true, billing: true });
    f.set({
      principal: { ...owner, actor: "other" },
      audience: "web",
      credential: "cookie",
      csrfToken: csrf,
    });
    expect(await body(await f.request("/checkout-context"))).toMatchObject({
      pendingOrderId: null,
    });
    expect((await f.request(`/orders/${order.id}`)).status).toBe(404);
    const auth = { Cookie: "", Authorization: bearer };
    for (const selector of ["web", "standalone", undefined]) {
      f.set({
        principal: owner,
        audience: "service",
        credential: "bearer",
        ...(selector ? { checkoutScope: selector } : {}),
      });
      expect((await f.request(`/orders/${order.id}`, "GET", undefined, auth)).status).toBe(404);
    }
  });
  test("purchase context restores a scoped quote while status and mobile stay redacted", async () => {
    const f = await prepared();
    f.set({
      principal: owner,
      audience: "service",
      credential: "bearer",
      checkoutScope: "selected-workspace",
    });
    const auth = { Cookie: "", Authorization: bearer };
    const first = await f.request(
      "/quotes",
      "POST",
      { ...quote, services: ["management"] },
      { ...auth, "Idempotency-Key": "scoped-quote-000001" },
    );
    expect(first.status).toBe(201);
    const order = await body<{ id: string }>(first);
    expect(
      await body<unknown>(await f.request("/checkout-context", "GET", undefined, auth)),
    ).toEqual({
      paymentMethodId: null,
      paymentMethodUnavailable: false,
      pendingOrderId: order.id,
    });
    expect(
      JSON.stringify(await body(await f.request("/status", "GET", undefined, auth))),
    ).not.toContain("paymentMethodId");
    f.set({ principal: owner, audience: "mobile-read", credential: "bearer" });
    expect((await f.request("/checkout-context", "GET", undefined, auth)).status).toBe(403);
    f.set({
      principal: owner,
      audience: "service",
      credential: "bearer",
      checkoutScope: "other-workspace",
    });
    expect((await f.request(`/orders/${order.id}`, "GET", undefined, auth)).status).toBe(404);
    expect(
      (
        await body<{ pendingOrderId: string | null }>(
          await f.request("/checkout-context", "GET", undefined, auth),
        )
      ).pendingOrderId,
    ).toBeNull();
  });
  test("quote is inert and idempotent; exact approval activates only selected services", async () => {
    const f = await prepared();
    const key = "quote-replay-key-0001";
    const first = await f.request("/quotes", "POST", quote, { "Idempotency-Key": key });
    expect(first.status).toBe(201);
    const order = await body<{
      id: string;
      services: string[];
      terms: CheckoutTerms;
      consent: unknown;
    }>(first);
    expect(order.services).toEqual(["management", "runtime"]);
    const replay = await body<{ id: string }>(
      await f.request("/quotes", "POST", quote, { "Idempotency-Key": key }),
    );
    expect(replay.id).toBe(order.id);
    expect(
      (await body<{ active: Record<string, boolean> }>(await f.request("/status"))).active,
    ).toEqual({ management: false, runtime: false });
    const resumed = await body<{ state: string; order: { id: string } }>(
      await f.request(`/orders/${order.id}`),
    );
    expect(resumed).toMatchObject({ state: "pending", order: { id: order.id } });
    const approval = {
      orderId: order.id,
      accepted: true,
      services: order.services,
      terms: order.terms,
      consent: order.consent,
    };
    expect((await f.request(`/orders/${order.id}/approve`, "POST", approval)).status).toBe(200);
    expect((await f.request(`/orders/${order.id}/approve`, "POST", approval)).status).toBe(200);
    expect(
      (await body<{ active: Record<string, boolean> }>(await f.request("/status"))).active,
    ).toEqual({ management: true, runtime: true });
    expect(
      (
        await f.request(
          "/quotes",
          "POST",
          { ...quote, services: ["runtime"] },
          { "Idempotency-Key": key },
        )
      ).status,
    ).toBe(409);
  });

  test("cancel replays one service and leaves the other active", async () => {
    const f = await prepared();
    const order = await body<{
      id: string;
      services: string[];
      terms: CheckoutTerms;
      consent: unknown;
    }>(await f.request("/quotes", "POST", quote, { "Idempotency-Key": "quote-cancel-000001" }));
    await f.request(`/orders/${order.id}/approve`, "POST", {
      orderId: order.id,
      accepted: true,
      services: order.services,
      terms: order.terms,
      consent: order.consent,
    });
    f.setTime("2026-12-12T10:01:00.000Z");
    const key = "cancel-management-0001";
    const first = await f.request(
      "/cancellations",
      "POST",
      { service: "management" },
      { "Idempotency-Key": key },
    );
    expect(first.status).toBe(200);
    const result = await body<{ service: string; stoppedAt: string }>(first);
    expect(result.service).toBe("management");
    expect(
      await body<{ service: string; stoppedAt: string }>(
        await f.request(
          "/cancellations",
          "POST",
          { service: "management" },
          { "Idempotency-Key": key },
        ),
      ),
    ).toEqual(result);
    expect(
      (await body<{ active: Record<string, boolean> }>(await f.request("/status"))).active,
    ).toEqual({ management: false, runtime: true });
    expect(
      (
        await f.request(
          "/cancellations",
          "POST",
          { service: "runtime" },
          { "Idempotency-Key": key },
        )
      ).status,
    ).toBe(409);
  });

  test("only the service audience can guard a cancellation by its active order", async () => {
    const f = await prepared();
    const quoteRequest = { ...quote, services: ["management"] };
    const order = await body<{
      id: string;
      services: string[];
      terms: CheckoutTerms;
      consent: unknown;
    }>(
      await f.request("/quotes", "POST", quoteRequest, {
        "Idempotency-Key": "guarded-quote-first-01",
      }),
    );
    const approve = (value: typeof order) =>
      f.request(`/orders/${value.id}/approve`, "POST", {
        orderId: value.id,
        accepted: true,
        services: value.services,
        terms: value.terms,
        consent: value.consent,
      });
    expect((await approve(order)).status).toBe(200);
    f.setTime("2026-12-12T10:01:00.000Z");
    const cancel = (key: string, expectedOrder: string, extra: Record<string, string> = {}) =>
      f.request(
        "/cancellations",
        "POST",
        { service: "management" },
        {
          "Idempotency-Key": key,
          "x-takoserver-expected-order": expectedOrder,
          ...extra,
        },
      );
    expect((await cancel("guarded-cancel-web-01", order.id)).status).toBe(403);
    f.set({ principal: owner, audience: "mobile-read", credential: "bearer" });
    const auth = { Cookie: "", Authorization: bearer };
    expect((await cancel("guarded-cancel-mobile-01", order.id, auth)).status).toBe(403);
    f.set({ principal: owner, audience: "service", credential: "bearer" });
    expect((await cancel("guarded-cancel-empty-01", "", auth)).status).toBe(400);
    expect((await cancel("guarded-cancel-wrong-01", "other-order", auth)).status).toBe(409);
    const first = await cancel("guarded-cancel-first-01", order.id, auth);
    expect(first.status).toBe(200);
    const stopped = await body<{ service: string; stoppedAt: string }>(first);
    expect(stopped).toEqual({ service: "management", stoppedAt: "2026-12-12T10:01:00.000Z" });
    f.set({ principal: owner, audience: "web", credential: "cookie", csrfToken: csrf });
    f.setTime("2026-12-12T10:02:00.000Z");
    const replacement = await body<typeof order>(
      await f.request("/quotes", "POST", quoteRequest, {
        "Idempotency-Key": "guarded-quote-second-01",
      }),
    );
    expect((await approve(replacement)).status).toBe(200);
    f.set({ principal: owner, audience: "service", credential: "bearer" });
    expect(
      await body<{ service: string; stoppedAt: string }>(
        await cancel("guarded-cancel-first-01", order.id, auth),
      ),
    ).toEqual(stopped);
    expect((await cancel("guarded-cancel-stale-01", order.id, auth)).status).toBe(409);
    expect((await cancel("guarded-cancel-first-01", replacement.id, auth)).status).toBe(409);
    expect(
      (
        await body<{ active: Record<string, boolean> }>(
          await f.request("/status", "GET", undefined, auth),
        )
      ).active.management,
    ).toBe(true);
  });

  test("usage includes total and product/app breakdown without processor controls", async () => {
    const f = await prepared();
    const order = await body<{
      id: string;
      services: string[];
      terms: CheckoutTerms;
      consent: unknown;
    }>(await f.request("/quotes", "POST", quote, { "Idempotency-Key": "quote-usage-0000001" }));
    await f.request(`/orders/${order.id}/approve`, "POST", {
      orderId: order.id,
      accepted: true,
      services: order.services,
      terms: order.terms,
      consent: order.consent,
    });
    await f.ledger.reserve(owner, "acme", {
      id: "usage-1",
      service: "runtime",
      meter: "resource",
      appId: "app-1",
      at,
      priceVersion: "mock-1",
      amountMicros: 500_000,
    });
    await f.ledger.settle(owner, "acme", "usage-1", 500_000, at);
    const usage = await body<{
      usageMicros: number;
      projectedMicros: number;
      byService: { runtime: { usageMicros: number } };
      byApp: Record<string, { usageMicros: number }>;
    }>(await f.request("/usage"));
    expect(usage.usageMicros).toBe(500_000);
    expect(usage.projectedMicros).toBe(2_000_000);
    expect(usage.byService.runtime.usageMicros).toBe(500_000);
    expect(usage.byApp["app-1"]?.usageMicros).toBe(500_000);
    expect((await f.request("/payment/collect", "POST", {})).status).toBe(404);
    expect((await f.request("/measurements", "POST", {})).status).toBe(404);
  });

  test("web mutation needs allowed Origin and server-held CSRF; JSON is bounded and exact", async () => {
    const f = await prepared();
    expect(
      (
        await f.request("/quotes", "POST", quote, {
          "Idempotency-Key": "quote-csrf-0000001",
          "X-CSRF-Token": "wrong",
        })
      ).status,
    ).toBe(403);
    f.set({ principal: owner, audience: "web", credential: "cookie", csrfToken: "" });
    expect(
      (
        await f.request("/quotes", "POST", quote, {
          "Idempotency-Key": "quote-empty-csrf-01",
          "X-CSRF-Token": "",
        })
      ).status,
    ).toBe(401);
    f.set({ principal: owner, audience: "web", credential: "cookie", csrfToken: csrf });
    expect(
      (
        await f.request("/quotes", "POST", quote, {
          "Idempotency-Key": "quote-origin-00001",
          Origin: "https://evil.example",
        })
      ).status,
    ).toBe(403);
    expect((await f.request("/quotes", "POST", quote)).status).toBe(400);
    expect(
      (
        await f.request(
          "/quotes",
          "POST",
          { ...quote, organization: "other" },
          { "Idempotency-Key": "quote-extra-000001" },
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await f.request(
          "/quotes",
          "POST",
          { ...quote, note: "x".repeat(20_000) },
          { "Idempotency-Key": "quote-large-000001" },
        )
      ).status,
    ).toBe(413);
    expect(
      (await body<{ active: Record<string, boolean> }>(await f.request("/status"))).active,
    ).toEqual({ management: false, runtime: false });
  });

  test("mobile-read cannot purchase, resume order or cancel; service bearer is non-cookie", async () => {
    const f = await prepared();
    f.set({ principal: owner, audience: "mobile-read", credential: "bearer" });
    const auth = { Cookie: "", Authorization: bearer };
    expect((await f.request("/status", "GET", undefined, auth)).status).toBe(200);
    expect((await f.request("/usage", "GET", undefined, auth)).status).toBe(200);
    expect(
      (
        await f.request("/quotes", "POST", quote, {
          ...auth,
          "Idempotency-Key": "quote-mobile-000001",
        })
      ).status,
    ).toBe(403);
    expect((await f.request("/orders/unknown", "GET", undefined, auth)).status).toBe(403);
    expect(
      (
        await f.request(
          "/cancellations",
          "POST",
          { service: "runtime" },
          { ...auth, "Idempotency-Key": "cancel-mobile-00001" },
        )
      ).status,
    ).toBe(403);
    f.set({ principal: owner, audience: "service", credential: "bearer" });
    expect(
      (
        await f.request("/quotes", "POST", quote, {
          ...auth,
          "Idempotency-Key": "quote-service-00001",
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await f.request("/quotes", "POST", quote, {
          Authorization: bearer,
          "Idempotency-Key": "quote-mixed-000001",
        })
      ).status,
    ).toBe(401);
  });

  test("stale approval and cross-organization principal cannot activate another order", async () => {
    const f = await prepared();
    const order = await body<{
      id: string;
      services: string[];
      terms: CheckoutTerms;
      consent: unknown;
    }>(await f.request("/quotes", "POST", quote, { "Idempotency-Key": "quote-stale-0000001" }));
    const approval = {
      orderId: order.id,
      accepted: true,
      services: order.services,
      terms: order.terms,
      consent: order.consent,
    };
    f.set({
      principal: { organization: "other", actor: "owner", sessionId: null },
      audience: "web",
      credential: "cookie",
      csrfToken: csrf,
    });
    await f.setGrant("other", "owner", { write: true, billing: true });
    expect((await f.request(`/orders/${order.id}`, "GET")).status).toBe(404);
    expect((await f.request(`/orders/${order.id}/approve`, "POST", approval)).status).toBe(404);
    f.set({ principal: owner, audience: "web", credential: "cookie", csrfToken: csrf });
    await f.setGrant("acme", "owner", { write: false, billing: false });
    expect((await f.request(`/orders/${order.id}/approve`, "POST", approval)).status).toBe(403);
    await f.setGrant("acme", "owner", { write: true, billing: true });
    expect(
      (
        await f.request(`/orders/${order.id}/approve`, "POST", {
          ...approval,
          services: ["runtime"],
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await f.request(`/orders/${order.id}/approve`, "POST", {
          ...approval,
          services: ["runtime"],
          terms: { ...order.terms, rates: { runtime: [] } },
        })
      ).status,
    ).toBe(409);
    expect(
      (await body<{ active: Record<string, boolean> }>(await f.request("/status"))).active,
    ).toEqual({ management: false, runtime: false });
  });

  test("one selected service activates; competing pending approval is fenced", async () => {
    const f = await prepared();
    const selected = { ...quote, services: ["management"] };
    const first = await body<{
      id: string;
      services: string[];
      terms: CheckoutTerms;
      consent: unknown;
    }>(await f.request("/quotes", "POST", selected, { "Idempotency-Key": "quote-first-0000001" }));
    const second = await body<{
      id: string;
      services: string[];
      terms: CheckoutTerms;
      consent: unknown;
    }>(await f.request("/quotes", "POST", selected, { "Idempotency-Key": "quote-second-000001" }));
    const approve = (order: typeof first) =>
      f.request(`/orders/${order.id}/approve`, "POST", {
        orderId: order.id,
        accepted: true,
        services: order.services,
        terms: order.terms,
        consent: order.consent,
      });
    expect((await approve(first)).status).toBe(200);
    expect((await approve(second)).status).toBe(409);
    expect(
      (await body<{ active: Record<string, boolean> }>(await f.request("/status"))).active,
    ).toEqual({ management: true, runtime: false });
  });
});

test("runtime delegation requires a trusted service bearer and an approved binding", async () => {
  const f = await prepared();
  const path = "/runtime-authorization";
  expect((await f.request(path)).status).toBe(403);
  const read = (origin?: string) =>
    f.fetch(
      new Request(baseUrl + "/account" + path, {
        headers: { Authorization: bearer, ...(origin ? { Origin: origin } : {}) },
      }),
    );
  f.set({ principal: owner, credential: "bearer", audience: "mobile-read" });
  expect((await read()).status).toBe(403);
  f.set({ principal: owner, credential: "bearer", audience: "service" });
  expect((await read(webOrigin)).status).toBe(403);
  expect((await read()).status).toBe(404);
  await f.setGrant("acme", "owner", { billing: true, write: false });
  expect((await read()).status).toBe(403);
});
