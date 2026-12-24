import assert from "node:assert/strict";
import postgres from "postgres";
import { withPostgres } from "../scripts/postgres-test.ts";
import type { CheckoutCatalog } from "../src/billing/checkout.ts";
import { HostKeys } from "../src/index.ts";
import { createSelfHost, type SelfHostOptions } from "../src/selfhost.ts";
import { get, put } from "../src/storage/transaction.ts";
import { form, key, target } from "./host-contract.ts";

await withPostgres(async (_store, restart, connection) => {
  const baseUrl = "https://selfhost.example/api";
  const csrfKey = await crypto.subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify",
  ]);
  const proof = {};
  const keys = await HostKeys.fromBytes(
    crypto.getRandomValues(new Uint8Array(32)),
    crypto.getRandomValues(new Uint8Array(32)),
  );
  const terms: CheckoutCatalog = {
    currency: "USD",
    taxMode: "inclusive",
    minimumMicros: 2_000_000,
    priceVersion: "disposable-test-1",
    billingPeriod: "utc-monthly-anniversary",
  };
  const csrfToken = "local-session-csrf-0123456789abcdef";
  const webSessions = new Map([
    ["account=one", { organization: "one", csrfToken: "local-one-session-csrf-0123456789abcdef" }],
    ["account=two", { organization: "two", csrfToken }],
  ]);
  const mobileTokens = new Set<string>();
  let activeIdentity: Awaited<ReturnType<typeof createSelfHost>>["identity"] | undefined;
  const account: NonNullable<SelfHostOptions["account"]> = {
    checkout: {
      management: () => ({
        priceVersion: terms.priceVersion,
        runnerUnit: "test-runner",
        stateUnit: "MiB-hour",
        runnerUnitMicros: 1_000,
        stateUnitMicros: 19,
      }),
      terms: () => terms,
      paymentMethodUsable: function* (_principal, _organization, id) {
        return (yield* get<boolean>("test-payment-method", id)) ?? false;
      },
    },
    authenticate: async (request) => {
      const webSession = webSessions.get(request.headers.get("Cookie") ?? "");
      if (webSession)
        return {
          principal: { organization: webSession.organization, actor: "member", sessionId: null },
          audience: "web",
          credential: "cookie",
          csrfToken: webSession.csrfToken,
          organizationLabel: webSession.organization.toUpperCase(),
          paymentMethod: { id: "registered-method", label: "Test method" },
        };
      const token = request.headers.get("Authorization")?.match(/^Bearer ([^\s,]+)$/i)?.[1];
      if (!token || !activeIdentity) return null;
      const principal = await activeIdentity.authenticateBearer(token).catch(() => null);
      if (!principal) return null;
      return mobileTokens.has(token)
        ? {
            principal,
            audience: "mobile-read",
            credential: "bearer",
            organizationLabel: principal.organization.toUpperCase(),
          }
        : { principal, audience: "service", credential: "bearer" };
    },
  };
  const open = async (db: postgres.Sql, withAccount = true) => {
    const api = await createSelfHost(db, {
      baseUrl,
      forms: [form],
      target,
      capacity: 3,
      keys,
      identity: {
        verifyIdentity: async (input) => {
          assert.equal(input, proof);
          return { actor: "member" };
        },
      },
      verification: {
        csrfKey,
        authenticate: async () => ({
          proof,
          sessionBinding: "trusted-session",
          organizations: [
            { id: "one", label: "One" },
            { id: "two", label: "Two" },
          ],
        }),
        allowCodeAttempt: async () => ({ allowed: true }),
      },
      account: withAccount ? account : undefined,
    });
    activeIdentity = api.identity;
    return api;
  };
  let db = postgres(connection(), { onnotice: () => {} });
  try {
    const disabled = await open(db, false);
    assert.equal((await disabled.fetch(new Request(`${baseUrl}/account/status`))).status, 404);
    assert.equal(
      (await disabled.fetch(new Request("https://selfhost.example/account"))).status,
      404,
    );
    let api = await open(db);
    for (const id of ["one", "two"]) {
      await api.identity.setOrganization(id, id.toUpperCase());
      await api.identity.setMembership(id, { actor: "member", write: true, billing: true });
    }
    await _store.transact("two", function* () {
      yield* put("test-payment-method", "registered-method", true);
    });
    const request = (path: string, init?: RequestInit) =>
      api.fetch(new Request(baseUrl + path, init));
    const start = await request("/login", { method: "POST" });
    assert.equal(start.status, 202);
    const pending = (await start.json()) as {
      verificationUrl: string;
      userCode: string;
      id: string;
      pollSecret: string;
    };
    const confirmation = await api.fetch(new Request(pending.verificationUrl));
    assert.equal(confirmation.status, 200);
    const csrf = (await confirmation.text()).match(/name="csrf" value="([^"]+)"/)?.[1];
    const cookie = confirmation.headers.get("Set-Cookie")?.split(";")[0];
    assert.ok(csrf && cookie);
    const approved = await api.fetch(
      new Request(pending.verificationUrl, {
        method: "POST",
        headers: {
          origin: new URL(baseUrl).origin,
          cookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          csrf,
          userCode: pending.userCode,
          organization: "two",
          action: "approve",
        }),
      }),
    );
    assert.equal(approved.status, 200);
    const poll = await request(`/login/${pending.id}/poll`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pollSecret: pending.pollSecret }),
    });
    assert.equal(poll.status, 200);
    const { credential, session } = (await poll.json()) as {
      credential: { token: string };
      session: { id: string };
    };
    const headers = { Authorization: `Bearer ${credential.token}` };
    const accountRequest = (path: string, init?: RequestInit) =>
      api.fetch(new Request(`https://selfhost.example${path}`, init));
    const initial = await accountRequest("/api/account/status", { headers });
    assert.equal(initial.status, 200);
    assert.deepEqual(((await initial.json()) as { active: unknown }).active, {
      management: false,
      runtime: false,
    });
    assert.equal(
      (await accountRequest("/api/account/status", { headers: { "X-Organization": "two" } }))
        .status,
      401,
    );
    const page = await accountRequest("/account", { headers: { Cookie: "account=two" } });
    assert.equal(page.status, 200);
    const pageHtml = await page.text();
    assert.match(pageHtml, /TWO/);
    const quoteForm = [...pageHtml.matchAll(/<form[^>]*>([\s\S]*?)<\/form>/g)]
      .map((match) => match[1] ?? "")
      .find((part) => part.includes('name="action" value="quote"'));
    assert.ok(quoteForm);
    const quoteId = quoteForm.match(/name="requestId" value="([^"]+)"/)?.[1];
    assert.ok(quoteId);
    const postPage = (
      fields: [string, string][],
      cookie = "account=two",
      origin = "https://selfhost.example",
    ) =>
      accountRequest("/account", {
        method: "POST",
        headers: { Cookie: cookie, Origin: origin },
        body: new URLSearchParams(fields),
      });
    const quoteFields: [string, string][] = [
      ["action", "quote"],
      ["csrf", csrfToken],
      ["requestId", quoteId],
      ["service", "management"],
      ["maximum", "10.00"],
    ];
    assert.equal((await postPage(quoteFields, "account=two", "https://evil.example")).status, 403);
    const quote = await postPage(quoteFields);
    assert.equal(quote.status, 303);
    const orderUrl = quote.headers.get("Location");
    assert.ok(orderUrl);
    assert.equal((await postPage(quoteFields)).headers.get("Location"), orderUrl);
    assert.equal((await accountRequest("/api/account/status", { headers })).status, 200);
    const orderId = new URL(orderUrl).searchParams.get("order");
    assert.ok(orderId);
    assert.equal(
      (await accountRequest("/api/account/status", { headers: { Cookie: "account=one" } })).status,
      200,
    );
    const foreign = await accountRequest(`/api/account/orders/${orderId}`, {
      headers: { Cookie: "account=one" },
    });
    assert.equal(foreign.status, 404);
    const pendingAccount = await accountRequest("/api/account/status", { headers });
    assert.deepEqual(((await pendingAccount.json()) as { active: unknown }).active, {
      management: false,
      runtime: false,
    });
    const me = await request("/me", { headers });
    assert.equal(((await me.json()) as { principal: string }).principal, "two");
    const accept = await request("/resources", {
      method: "POST",
      headers: { ...headers, "content-type": "application/json", "idempotency-key": key("public") },
      body: JSON.stringify({ form: form.form, name: "example", spec: { value: "value" } }),
    });
    assert.equal(accept.status, 202);
    const op = (await accept.json()) as { id: string; resourceUid: string };
    await db.end();
    await restart();
    db = postgres(connection(), { onnotice: () => {} });
    api = await open(db);
    const resumed = await accountRequest(new URL(orderUrl).pathname + new URL(orderUrl).search, {
      headers: { Cookie: "account=two" },
    });
    assert.equal(resumed.status, 200);
    const resumedHtml = await resumed.text();
    assert.match(resumedHtml, /\$2\.00/);
    const approveForm = [...resumedHtml.matchAll(/<form[^>]*>([\s\S]*?)<\/form>/g)]
      .map((match) => match[1] ?? "")
      .find((part) => part.includes('name="action" value="approve"'));
    assert.ok(approveForm);
    const approveFields: [string, string][] = [
      ["action", "approve"],
      ["csrf", csrfToken],
      ["orderId", orderId],
      ["confirm", "yes"],
    ];
    assert.equal(
      (await postPage(approveFields, "account=two", "https://evil.example")).status,
      403,
    );
    assert.equal((await postPage(approveFields)).status, 303);
    assert.equal((await postPage(approveFields)).status, 303);
    const active = await accountRequest("/api/account/status", { headers });
    assert.deepEqual(((await active.json()) as { active: unknown }).active, {
      management: true,
      runtime: false,
    });
    const usage = await accountRequest("/api/account/usage", { headers });
    assert.equal(usage.status, 200);
    assert.equal(((await usage.json()) as { projectedMicros: number }).projectedMicros, 2_000_000);
    const mobile = await api.identity.startLogin();
    await api.identity.approveLogin({
      id: mobile.id,
      userCode: mobile.userCode,
      proof,
      organization: "two",
    });
    const mobileResult = await api.identity.pollLogin({
      id: mobile.id,
      pollSecret: mobile.pollSecret,
    });
    assert.equal(mobileResult.status, "approved");
    if (mobileResult.status !== "approved") throw new Error("mobile login not approved");
    mobileTokens.add(mobileResult.credential.token);
    const mobileHeaders = { Authorization: `Bearer ${mobileResult.credential.token}` };
    assert.equal(
      (await accountRequest("/api/account/usage", { headers: mobileHeaders })).status,
      200,
    );
    assert.equal(
      (await accountRequest(`/api/account/orders/${orderId}`, { headers: mobileHeaders })).status,
      403,
    );
    const mobilePage = await accountRequest("/account", { headers: mobileHeaders });
    assert.equal(mobilePage.status, 200);
    assert.doesNotMatch(await mobilePage.text(), /name="action" value="quote"/);
    assert.equal((await accountRequest("/account", { headers })).status, 401);
    assert.equal(
      (await accountRequest("/api/account/runtime-authorization", { headers })).status,
      404,
    );
    const cancel = await accountRequest("/api/account/cancellations", {
      method: "POST",
      headers: {
        ...headers,
        "Content-Type": "application/json",
        "Idempotency-Key": key("cancel-management"),
      },
      body: JSON.stringify({ service: "management" }),
    });
    assert.equal(cancel.status, 200);
    const cancelReplay = await accountRequest("/api/account/cancellations", {
      method: "POST",
      headers: {
        ...headers,
        "Content-Type": "application/json",
        "Idempotency-Key": key("cancel-management"),
      },
      body: JSON.stringify({ service: "management" }),
    });
    assert.equal(cancelReplay.status, 200);
    const canceled = await accountRequest("/api/account/status", { headers });
    assert.deepEqual(((await canceled.json()) as { active: unknown }).active, {
      management: false,
      runtime: false,
    });
    assert.equal((await api.drain("one")).attempted, 0);
    assert.equal((await api.drain("two")).attempted, 1);
    const r = await request(`/resources/${op.resourceUid}`, { headers });
    assert.equal(((await r.json()) as { phase: string }).phase, "idle");
    const revoke = await request(`/login/sessions/${session.id}`, { method: "DELETE", headers });
    assert.equal(revoke.status, 200);
    assert.equal((await request("/me", { headers })).status, 401);
  } finally {
    await db.end({ timeout: 2 });
  }
});
console.log(
  "Self-hosted Direct Login, explicit organization, restart, execution and revocation passed",
);
