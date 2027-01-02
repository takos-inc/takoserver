import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Principal } from "../src/core/access.ts";
import {
  claim,
  DEFAULT_DISPATCH_LEASE_MS,
  releaseExpiredLeases,
  updateObservation,
} from "../src/core/delivery.ts";
import { Host } from "../src/core/host.ts";
import { HostKeys } from "../src/core/keys.ts";
import type { Form, Mutation, Resource, Target } from "../src/core/model.ts";
import { invalidSpec, Problem } from "../src/core/problem.ts";
import type { Pending } from "../src/core/records.ts";
import { normalizeHostname } from "../src/core/reservations.ts";
import { parseTimestamp } from "../src/core/time.ts";
import { createApi } from "../src/http/api.ts";
import { type Route, transport } from "../src/http/transport.ts";
import { validAssetCode } from "../src/http/urls.ts";
import { createIdentity } from "../src/identity/index.ts";
import { Settlement } from "../src/settlement/domain.ts";
import { confirmFunding } from "../src/settlement/funding.ts";
import type { Binding } from "../src/settlement/interval.ts";
import type { Allowance, Offering, PaymentMethod } from "../src/settlement/model.ts";
import { get, put, scan, type Store } from "../src/storage/transaction.ts";
import { memoryStore } from "./memory.ts";
import { probeApi } from "./probe-api.ts";
import { probeForms, probeTarget } from "./probe-fixtures.ts";
import {
  checkoutMethod,
  confirmProbeCheckout,
  finiteMethod,
  method as probeMethod,
  probeProfile,
  zeroMethod,
} from "./probe-profile.ts";

const kvFormUrl = "https://forms.publisher.example/key-value-entry/1.0.0";
const noteFormUrl = "https://forms.publisher.example/immutable-note/1.0.0";
const origin = "https://host.test";
const baseUrl = `${origin}/v1`;
const tokens = {
  writer: "tok-writer",
  reader: "tok-reader",
  noBilling: "tok-nobilling",
  otherOrg: "tok-other",
};

function rawUrlRequest(rawUrl: string, init?: RequestInit): Request {
  const req = new Request("https://host.test/v1/placeholder", init);
  Object.defineProperty(req, "url", { value: rawUrl, configurable: true });
  return req;
}

async function makeApiFixture(
  opts: {
    settlement?: boolean;
    publicForms?: boolean;
    authenticationSchemes?: readonly string[];
    clock?: () => number;
    target?: Target;
    forms?: Form[];
    withIdentity?: boolean;
    store?: Store;
    failClose?: () => boolean;
  } = {},
) {
  const store = opts.store ?? memoryStore();
  let now = Date.parse("2026-12-12T00:00:00.000Z");
  const clock = opts.clock ?? (() => now);
  const target = opts.target ?? probeTarget(clock);
  const forms = opts.forms ?? probeForms.map((f) => ({ ...f }));
  const keys = await HostKeys.fromBytes(new Uint8Array(32).fill(11), new Uint8Array(32).fill(12));
  const identity = opts.withIdentity
    ? createIdentity(store, {
        baseUrl,
        clock,
        verifyIdentity: async (proof) => {
          if (proof !== "trusted-alice") throw new Error("untrusted");
          return { actor: "alice" };
        },
      })
    : undefined;
  const profile = opts.settlement ? probeProfile() : undefined;
  if (profile && opts.failClose) {
    const origClose = profile.domain.close.bind(profile.domain);
    profile.domain.close = function* (...args) {
      if (opts.failClose?.()) throw new Error("injected close failure");
      return yield* origClose(...args);
    };
  }
  const app = createApi({
    baseUrl,
    keys,
    store,
    forms,
    capacity: 20,
    clock,
    origins: [origin, "https://browser.example"],
    publicForms: opts.publicForms,
    authenticationSchemes: opts.authenticationSchemes,
    identity,
    target,
    ...(profile ? { settlement: profile } : {}),
    authenticate: async (request): Promise<Principal> => {
      const auth = request.headers.get("Authorization");
      if (auth === `Bearer ${tokens.writer}`)
        return { organization: "primary", actor: "writer", sessionId: null };
      if (auth === `Bearer ${tokens.reader}`)
        return { organization: "primary", actor: "reader", sessionId: null };
      if (auth === `Bearer ${tokens.noBilling}`)
        return { organization: "primary", actor: "nobilling", sessionId: null };
      if (auth === `Bearer ${tokens.otherOrg}`)
        return { organization: "secondary", actor: "writer", sessionId: null };
      if (identity && auth?.startsWith("Bearer ")) {
        return identity.authenticateBearer(auth.slice(7));
      }
      throw new Problem(401, "unauthenticated");
    },
    authorize: function* (p) {
      if (p.sessionId !== null && identity) return yield* identity.authorize(p);
      if (yield* get("test", `revoked:${p.actor}`)) throw new Problem(401, "unauthenticated");
      if (p.actor === "nobilling") return { write: true, billing: false };
      return { write: p.actor === "writer", billing: true };
    },
    notify: async (organization, id) => {
      await app.host.dispatch(organization, id, target);
    },
  });
  return {
    app,
    store,
    forms,
    identity,
    profile,
    setNow: (ms: number) => {
      now = ms;
    },
    getNow: () => now,
  };
}

describe("transport CORS and raw path hygiene", () => {
  test("Settlement preflight allows Payment-Credential and exposes Retry-After", async () => {
    const { app } = await makeApiFixture({ settlement: true });
    const res = await app.fetch(
      new Request(`${baseUrl}/allowances`, {
        method: "OPTIONS",
        headers: {
          Origin: "https://browser.example",
          "Access-Control-Request-Method": "POST",
          "Access-Control-Request-Headers": "Authorization, Content-Type, Payment-Credential",
        },
      }),
    );
    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("https://browser.example");
    expect(res.headers.get("Access-Control-Allow-Headers")?.toLowerCase()).toContain(
      "payment-credential",
    );
    expect(res.headers.get("Access-Control-Expose-Headers")).toBe("Retry-After");
  });

  test("non-Settlement preflight rejects Payment-Credential while exposing Retry-After on valid preflight", async () => {
    const { app } = await makeApiFixture({ settlement: false });
    const rejected = await app.fetch(
      new Request(`${baseUrl}/resources`, {
        method: "OPTIONS",
        headers: {
          Origin: "https://browser.example",
          "Access-Control-Request-Method": "POST",
          "Access-Control-Request-Headers": "Payment-Credential",
        },
      }),
    );
    expect(rejected.status).toBe(400);

    const ok = await app.fetch(
      new Request(`${baseUrl}/resources`, {
        method: "OPTIONS",
        headers: {
          Origin: "https://browser.example",
          "Access-Control-Request-Method": "POST",
          "Access-Control-Request-Headers": "Authorization, Content-Type",
        },
      }),
    );
    expect(ok.status).toBe(204);
    expect(ok.headers.get("Access-Control-Expose-Headers")).toBe("Retry-After");
  });

  test("empty or whitespace Access-Control-Request-Method falls through to 405 with Allow", async () => {
    const { app } = await makeApiFixture({ settlement: true });
    for (const value of ["", "   ", "\t"]) {
      const res = await app.fetch(
        new Request(`${baseUrl}/resources`, {
          method: "OPTIONS",
          headers: {
            Origin: "https://browser.example",
            "Access-Control-Request-Method": value,
          },
        }),
      );
      expect(res.status).toBe(405);
      const allow = res.headers.get("Allow") ?? "";
      expect(allow).toContain("GET");
      expect(allow).toContain("POST");
      expect(allow).toContain("OPTIONS");
    }
  });

  test("rejects raw dot segments, encoded dot/slash, double slash, and backslash before URL normalization", async () => {
    const routes: Route[] = [
      {
        method: "GET",
        path: "/forms",
        public: true,
        handle: async () => ({ status: 200, body: { items: [] } }),
      },
      {
        method: "GET",
        path: "/resources/:uid",
        public: true,
        handle: async () => ({ status: 200, body: { ok: true } }),
      },
    ];
    const handler = transport({
      baseUrl,
      maxRequestBytes: 1024,
      origins: ["https://browser.example"],
      authenticate: async () => ({ organization: "org", actor: "a", sessionId: null }),
      routes,
      extraAllowedHeaders: ["X-Custom-Header"],
    });
    for (const rawUrl of [
      `${baseUrl}/resources/.`,
      `${baseUrl}/resources/..`,
      `${baseUrl}/resources/../forms`,
      `${baseUrl}/resources/%2e`,
      `${baseUrl}/resources/%2E`,
      `${baseUrl}/resources/%2e%2e`,
      `${baseUrl}/resources/%2e%2e/forms`,
      `${baseUrl}/resources/.%2e/forms`,
      `${baseUrl}/resources/%2e./forms`,
      `${baseUrl}/resources/a%2fb`,
      `${baseUrl}/resources/a%2Fb`,
      `${baseUrl}//forms`,
      `${origin}//v1/forms`,
      `${baseUrl}/resources/a\\b`,
      `${baseUrl}/login/verify/foo/.\t./att_123`,
      `${baseUrl}/login/verify/foo/%2e\t%2e/att_123`,
      `${origin}\t/v1/forms`,
      `${baseUrl}/forms\r\n`,
      `${baseUrl}/resources/a\x7fb`,
    ]) {
      const res = await handler(rawUrlRequest(rawUrl));
      expect(res.status).toBe(400);
      const problem = (await res.json()) as { type: string };
      expect(problem.type).toBe("https://takoform.com/v1/problems/invalid-request");
    }

    // Also verify createApi + login verification handler rejects control-char smuggling with 400 (never routing to verify)
    const verifyStore = memoryStore();
    const verifyIdentity = createIdentity(verifyStore, {
      baseUrl,
      verifyIdentity: async () => ({ actor: "alice" }),
    });
    const csrfKey = await crypto.subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, false, [
      "sign",
      "verify",
    ]);
    const verifyApi = createApi({
      store: verifyStore,
      keys: await HostKeys.fromBytes(new Uint8Array(32).fill(43), new Uint8Array(32).fill(44)),
      forms: probeForms,
      capacity: 4,
      authorize: verifyIdentity.authorize,
      baseUrl,
      target: probeTarget(),
      authenticate: async () => ({ organization: "primary", actor: "alice", sessionId: null }),
      identity: verifyIdentity,
      verification: {
        csrfKey,
        authenticate: async () => ({
          proof: "trusted-alice",
          sessionBinding: "sess-1",
          organizations: [{ id: "primary", label: "Primary" }],
        }),
        allowCodeAttempt: async () => ({ allowed: true }),
      },
    });
    for (const smuggled of [
      `${baseUrl}/login/verify/foo/.\t./att_123`,
      `${baseUrl}/login/verify/foo/%2e\t%2e/att_123`,
      `${origin}\t/v1/forms`,
    ]) {
      const res = await verifyApi.fetch(rawUrlRequest(smuggled));
      expect(res.status).toBe(400);
      expect(((await res.json()) as { type: string }).type).toBe(
        "https://takoform.com/v1/problems/invalid-request",
      );
    }
    const extraPreflight = await handler(
      new Request(`${baseUrl}/forms`, {
        method: "OPTIONS",
        headers: {
          Origin: "https://browser.example",
          "Access-Control-Request-Method": "GET",
          "Access-Control-Request-Headers": "x-custom-header",
        },
      }),
    );
    expect(extraPreflight.status).toBe(204);
    expect(extraPreflight.headers.get("Access-Control-Allow-Headers")).toContain("X-Custom-Header");
  });
});

describe("API /me authorization, dynamic forms, publicForms, schemes, and identity clock", () => {
  test("GET /me enforces authorize() for revoked non-session credentials", async () => {
    const { app, store } = await makeApiFixture();
    const before = await app.fetch(
      new Request(`${baseUrl}/me`, { headers: { Authorization: `Bearer ${tokens.writer}` } }),
    );
    expect(before.status).toBe(200);
    await store.transact("primary", () => put("test", "revoked:writer", true));
    const after = await app.fetch(
      new Request(`${baseUrl}/me`, { headers: { Authorization: `Bearer ${tokens.writer}` } }),
    );
    expect(after.status).toBe(401);
  });

  test("publicForms, authenticationSchemes, and dynamic delisting work immediately", async () => {
    const { app, forms } = await makeApiFixture({
      publicForms: false,
      authenticationSchemes: ["Bearer", "ApiKey"],
    });
    const discRes = await app.fetch(new Request(`${origin}/.well-known/takoform`));
    const disc = (await discRes.json()) as {
      publicForms: boolean;
      authentication: { schemes: string[] };
    };
    expect(disc.publicForms).toBe(false);
    expect(disc.authentication.schemes).toEqual(["Bearer", "ApiKey"]);

    const unauthForms = await app.fetch(new Request(`${baseUrl}/forms`));
    expect(unauthForms.status).toBe(401);

    const authHeaders = { Authorization: `Bearer ${tokens.writer}` };
    const beforeForms = await app.fetch(new Request(`${baseUrl}/forms`, { headers: authHeaders }));
    expect(beforeForms.status).toBe(200);
    expect(beforeForms.headers.get("Cache-Control")).toBe("no-store");
    const beforeItems = ((await beforeForms.json()) as { items: { form: string }[] }).items;
    expect(beforeItems).toHaveLength(forms.length);

    // Delist first form dynamically after startup -> immediately hidden from GET /forms
    const delisted = forms[0];
    if (!delisted) throw new Error("expected form");
    delisted.listed = false;
    const afterForms = await app.fetch(new Request(`${baseUrl}/forms`, { headers: authHeaders }));
    const afterItems = ((await afterForms.json()) as { items: { form: string }[] }).items;
    expect(afterItems.some((f) => f.form === delisted.form)).toBe(false);
    expect(afterItems).toHaveLength(forms.length - 1);
  });

  test("IdentityOptions.clock drives authorize() and API identity routes", async () => {
    const { app, identity, getNow, setNow } = await makeApiFixture({ withIdentity: true });
    if (!identity) throw new Error("missing identity");
    await identity.setOrganization("acme", "Acme");
    await identity.setMembership("acme", { actor: "alice", write: true, billing: true });

    const startRes = await app.fetch(
      new Request(`${baseUrl}/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clientName: "CLI" }),
      }),
    );
    expect(startRes.status).toBe(202);
    const pending = (await startRes.json()) as {
      id: string;
      userCode: string;
      pollSecret: string;
      expiresAt: string;
    };
    expect(pending.expiresAt).toBe(new Date(getNow() + 900_000).toISOString());

    await identity.approveLogin({
      id: pending.id,
      userCode: pending.userCode,
      proof: "trusted-alice",
      organization: "acme",
    });

    const pollRes = await app.fetch(
      new Request(`${baseUrl}/login/${pending.id}/poll`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pollSecret: pending.pollSecret }),
      }),
    );
    expect(pollRes.status).toBe(200);
    const approved = (await pollRes.json()) as {
      credential: { token: string };
      session: { id: string; expiresAt: string };
    };
    expect(approved.session.expiresAt).toBe(new Date(getNow() + 30 * 86_400_000).toISOString());

    const meOk = await app.fetch(
      new Request(`${baseUrl}/me`, {
        headers: { Authorization: `Bearer ${approved.credential.token}` },
      }),
    );
    expect(meOk.status).toBe(200);

    // Advance clock past session lifetime -> authorize() and /me reject with 401
    setNow(getNow() + 30 * 86_400_000 + 1);
    const meExpired = await app.fetch(
      new Request(`${baseUrl}/me`, {
        headers: { Authorization: `Bearer ${approved.credential.token}` },
      }),
    );
    expect(meExpired.status).toBe(401);
    const principal = { organization: "acme", actor: "alice", sessionId: approved.session.id };
    await expect(app.host.resources(principal, {}, null, 10)).rejects.toMatchObject({
      status: 401,
      code: "unauthenticated",
    });
  });
});

describe("RFC 3339 Timestamps, ExactUrl AssetCode, and ext() 422", () => {
  test("parseTimestamp accepts 0..3 fractional digits, normalizes to .sssZ, rejects invalid calendar dates and :60", () => {
    expect(parseTimestamp("2026-01-01T00:00:00Z")).toEqual({
      ms: Date.UTC(2026, 0, 1, 0, 0, 0, 0),
      canonical: "2026-01-01T00:00:00.000Z",
    });
    expect(parseTimestamp("2026-01-01T00:00:00.5Z")).toEqual({
      ms: Date.UTC(2026, 0, 1, 0, 0, 0, 500),
      canonical: "2026-01-01T00:00:00.500Z",
    });
    expect(parseTimestamp("2026-01-01T00:00:00.05Z")).toEqual({
      ms: Date.UTC(2026, 0, 1, 0, 0, 0, 50),
      canonical: "2026-01-01T00:00:00.050Z",
    });
    expect(parseTimestamp("2024-02-29T23:59:59.999Z")).not.toBeNull();
    // Four-digit years 0000..0099 must not map to 1900..1999
    const early = parseTimestamp("0050-01-01T00:00:00Z");
    expect(early?.canonical).toBe("0050-01-01T00:00:00.000Z");
    expect(parseTimestamp("0000-01-01T00:00:00Z")?.canonical).toBe("0000-01-01T00:00:00.000Z");

    for (const bad of [
      "2026-02-29T00:00:00Z",
      "2026-04-31T00:00:00Z",
      "2026-01-01T23:59:60Z",
      "2026-01-01T24:00:00Z",
      "2026-01-01T00:00:00.1234Z",
      "2026-01-01T00:00:00+00:00",
      "2026-01-01t00:00:00z",
      "not-a-timestamp",
    ]) {
      expect(parseTimestamp(bad)).toBeNull();
    }
  });

  test("updateObservation normalizes valid 0..2 fractional digit timestamps and rejects invalid ones", () => {
    const resource: Resource = {
      uid: "res_1",
      form: kvFormUrl,
      name: "r1",
      clientReference: null,
      generation: 1,
      confirmed: { generation: 1, spec: {} },
      observedAt: null,
      phase: "idle",
      spec: {},
      observed: {},
      output: {},
      lastOperation: "op_1",
      lastError: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    updateObservation(resource, {
      observed: { v: 1 },
      output: { o: 1 },
      observedAt: "2026-01-01T00:00:01Z",
    });
    expect(resource.observedAt).toBe("2026-01-01T00:00:01.000Z");
    expect(() =>
      updateObservation(resource, {
        observed: {},
        output: {},
        observedAt: "2026-02-29T00:00:00Z",
      }),
    ).toThrow("Invalid observation");
    expect(() =>
      updateObservation(resource, {
        observed: {},
        output: {},
        observedAt: "2026-01-01T23:59:60Z",
      }),
    ).toThrow("Invalid observation");
  });

  test("ExactUrl AssetCodes and unadvertised extensions 422 work across settlement routes", async () => {
    expect(validAssetCode("USD")).toBe(true);
    expect(validAssetCode("https://assets.example/credits/1.0.0")).toBe(true);
    expect(validAssetCode("bad")).toBe(false);
    expect(validAssetCode("http://assets.example/credits/1.0.0")).toBe(false);

    const { app, store, profile } = await makeApiFixture({ settlement: true });
    const writer = { Authorization: `Bearer ${tokens.writer}` };
    const exactAsset = "https://assets.example/credits/1.0.0";

    const offRes = await app.fetch(
      new Request(`${baseUrl}/offerings?asset=${encodeURIComponent(exactAsset)}`),
    );
    expect(offRes.status).toBe(200);
    expect(((await offRes.json()) as { items: unknown[] }).items).toEqual([]);

    const openExactAsset = await app.fetch(
      new Request(`${baseUrl}/allowances`, {
        method: "POST",
        headers: {
          ...writer,
          "Content-Type": "application/json",
          "Idempotency-Key": "exact-asset-open-0001",
        },
        body: JSON.stringify({ method: probeMethod, asset: exactAsset, maxAmount: "1.00" }),
      }),
    );
    // Valid AssetCode syntax -> reaches domain check and returns 422 invalid-spec (not 400)
    expect(openExactAsset.status).toBe(422);

    if (!profile) throw new Error("missing profile");
    // confirmFunding accepts ExactUrl AssetCode syntax (fails 409 on missing attempt, not 422 syntax)
    await expect(
      confirmFunding(profile.domain, store, "primary", {
        principal: "primary",
        allowanceId: "alw_missing",
        attemptId: "fat_missing",
        amount: "1.00",
        asset: exactAsset,
        outcome: "confirmed",
        at: "2026-12-12T00:00:00Z",
      }),
    ).rejects.toMatchObject({ status: 409, code: "allowance-state-conflict" });

    // Non-empty unadvertised extensions -> 422 invalid-spec; non-object -> 400 invalid-request
    const unadvExt = await app.fetch(
      new Request(`${baseUrl}/allowances`, {
        method: "POST",
        headers: {
          ...writer,
          "Content-Type": "application/json",
          "Idempotency-Key": "ext-422-check-0001",
        },
        body: JSON.stringify({
          method: probeMethod,
          asset: "USD",
          maxAmount: "1.00",
          extensions: { "https://ext.example/unknown/1.0.0": {} },
        }),
      }),
    );
    expect(unadvExt.status).toBe(422);
    expect(((await unadvExt.json()) as { type: string }).type).toBe(
      "https://takoform.com/v1/problems/invalid-spec",
    );

    const nonObjExt = await app.fetch(
      new Request(`${baseUrl}/allowances`, {
        method: "POST",
        headers: {
          ...writer,
          "Content-Type": "application/json",
          "Idempotency-Key": "ext-400-check-0001",
        },
        body: JSON.stringify({
          method: probeMethod,
          asset: "USD",
          maxAmount: "1.00",
          extensions: ["bad"],
        }),
      }),
    );
    expect(nonObjExt.status).toBe(400);
    expect(((await nonObjExt.json()) as { type: string }).type).toBe(
      "https://takoform.com/v1/problems/invalid-request",
    );

    // Usage query accepts 0-digit fractional timestamps and compares canonically
    const openOk = await app.fetch(
      new Request(`${baseUrl}/allowances`, {
        method: "POST",
        headers: {
          ...writer,
          "Content-Type": "application/json",
          "Idempotency-Key": "usage-ts-open-0001",
        },
        body: JSON.stringify({ method: probeMethod, asset: "USD", maxAmount: "1.00" }),
      }),
    );
    const alw = (await openOk.json()) as Allowance;

    // Non-empty unadvertised extensions on /fund -> 422; non-object -> 400
    expect(
      (
        await app.fetch(
          new Request(`${baseUrl}/allowances/${alw.id}/fund`, {
            method: "POST",
            headers: {
              ...writer,
              "Content-Type": "application/json",
              "Idempotency-Key": "ext-fund-422-0001",
            },
            body: JSON.stringify({
              addAmount: "1.00",
              extensions: { "https://ext.example/unknown/1.0.0": {} },
            }),
          }),
        )
      ).status,
    ).toBe(422);
    expect(
      (
        await app.fetch(
          new Request(`${baseUrl}/allowances/${alw.id}/fund`, {
            method: "POST",
            headers: {
              ...writer,
              "Content-Type": "application/json",
              "Idempotency-Key": "ext-fund-400-0001",
            },
            body: JSON.stringify({ addAmount: "1.00", extensions: "bad" }),
          }),
        )
      ).status,
    ).toBe(400);

    const createRes = await app.fetch(
      new Request(`${baseUrl}/resources`, {
        method: "POST",
        headers: {
          ...writer,
          "Content-Type": "application/json",
          "Idempotency-Key": "usage-ts-res-0001",
        },
        body: JSON.stringify({
          form: kvFormUrl,
          name: "ts-test",
          spec: { key: "k", value: "v" },
          settlement: { offering: { id: "paid-0", revision: "r1" }, allowanceId: alw.id },
        }),
      }),
    );
    expect(createRes.status).toBe(202);
    const createdOp = (await createRes.json()) as { resourceUid: string };

    // Non-empty unadvertised extensions on /resources/:uid/billing -> 422; non-object -> 400
    expect(
      (
        await app.fetch(
          new Request(`${baseUrl}/resources/${createdOp.resourceUid}/billing`, {
            method: "POST",
            headers: {
              ...writer,
              "Content-Type": "application/json",
              "Idempotency-Key": "ext-switch-422-001",
              "Expected-Generation": "1",
            },
            body: JSON.stringify({
              allowanceId: alw.id,
              extensions: { "https://ext.example/unknown/1.0.0": {} },
            }),
          }),
        )
      ).status,
    ).toBe(422);
    expect(
      (
        await app.fetch(
          new Request(`${baseUrl}/resources/${createdOp.resourceUid}/billing`, {
            method: "POST",
            headers: {
              ...writer,
              "Content-Type": "application/json",
              "Idempotency-Key": "ext-switch-400-001",
              "Expected-Generation": "1",
            },
            body: JSON.stringify({ allowanceId: alw.id, extensions: 123 }),
          }),
        )
      ).status,
    ).toBe(400);

    const usageZeroFrac = await app.fetch(
      new Request(
        `${baseUrl}/allowances/${alw.id}/usage?from=2026-12-12T00:00:00Z&to=2026-12-12T00:00:01Z`,
        { headers: writer },
      ),
    );
    expect(usageZeroFrac.status).toBe(200);
    expect(((await usageZeroFrac.json()) as { items: unknown[] }).items).toHaveLength(1);

    const usageLeapSec = await app.fetch(
      new Request(`${baseUrl}/allowances/${alw.id}/usage?from=2026-12-12T23:59:60Z`, {
        headers: writer,
      }),
    );
    expect(usageLeapSec.status).toBe(400);

    // Direct Settlement domain methods normalize 0..2 fractional digit timestamps to .sssZ
    const directOpen = await store.transact("primary", () =>
      profile.domain.open(
        true,
        "direct-ts-open-0001",
        "direct-ts-open-digest",
        "alw_ts_norm",
        { method: probeMethod, asset: "USD", maxAmount: "1.00", windowSeconds: 60 },
        "2026-12-12T00:00:00.5Z",
        true,
      ),
    );
    expect(directOpen.createdAt).toBe("2026-12-12T00:00:00.500Z");
    expect(directOpen.windowExpiresAt).toBe("2026-12-12T00:01:00.500Z");
    await expect(
      store.transact("primary", () =>
        profile.domain.open(
          true,
          "direct-ts-bad-00001",
          "direct-ts-bad-digest",
          "alw_ts_bad",
          { method: probeMethod, asset: "USD", maxAmount: "1.00" },
          "2026-02-29T00:00:00Z",
          true,
        ),
      ),
    ).rejects.toMatchObject({ status: 400, code: "invalid-request" });
  });
});

describe("evaluation order (404 -> replay -> 403) and atomic /close", () => {
  test("POST /allowances replays before 403 and redacts nextAction for read-only billing callers", async () => {
    const { app } = await makeApiFixture({ settlement: true });
    const openKey = "order-open-async-0001";
    const openBody = {
      method: checkoutMethod,
      asset: "USD",
      maxAmount: "5.00",
      windowSeconds: 3600,
    };
    const first = await app.fetch(
      new Request(`${baseUrl}/allowances`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokens.writer}`,
          "Content-Type": "application/json",
          "Idempotency-Key": openKey,
        },
        body: JSON.stringify(openBody),
      }),
    );
    expect(first.status).toBe(202);
    const opened = (await first.json()) as Allowance;
    expect(opened.nextAction).not.toBeNull();

    // Read-only billing caller replays exact request -> 202 with nextAction: null (NOT 403!)
    const roReplay = await app.fetch(
      new Request(`${baseUrl}/allowances`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokens.reader}`,
          "Content-Type": "application/json",
          "Idempotency-Key": openKey,
        },
        body: JSON.stringify(openBody),
      }),
    );
    expect(roReplay.status).toBe(202);
    const roBody = (await roReplay.json()) as Allowance;
    expect(roBody.id).toBe(opened.id);
    expect(roBody.nextAction).toBeNull();

    // Read-only billing caller with same key + different body -> 409 idempotency-conflict (NOT 403!)
    const roConflict = await app.fetch(
      new Request(`${baseUrl}/allowances`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokens.reader}`,
          "Content-Type": "application/json",
          "Idempotency-Key": openKey,
        },
        body: JSON.stringify({ ...openBody, maxAmount: "6.00" }),
      }),
    );
    expect(roConflict.status).toBe(409);

    // Read-only billing caller with fresh key -> 403 forbidden
    const roFresh = await app.fetch(
      new Request(`${baseUrl}/allowances`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokens.reader}`,
          "Content-Type": "application/json",
          "Idempotency-Key": "order-open-fresh-0001",
        },
        body: JSON.stringify(openBody),
      }),
    );
    expect(roFresh.status).toBe(403);
  });

  test("POST /allowances/:id/fund and /close enforce 404 -> replay (redacted) -> 403", async () => {
    const { app, store, profile } = await makeApiFixture({ settlement: true });
    const writer = { Authorization: `Bearer ${tokens.writer}` };
    const reader = { Authorization: `Bearer ${tokens.reader}` };

    const openRes = await app.fetch(
      new Request(`${baseUrl}/allowances`, {
        method: "POST",
        headers: {
          ...writer,
          "Content-Type": "application/json",
          "Idempotency-Key": "order-fund-open-0001",
        },
        body: JSON.stringify({ method: checkoutMethod, asset: "USD", maxAmount: "5.00" }),
      }),
    );
    if (!profile) throw new Error("missing profile");
    const alw = (await openRes.json()) as Allowance;
    await confirmProbeCheckout(profile.domain, store, alw);

    const fundKey = "order-fund-async-0001";
    const fundRes = await app.fetch(
      new Request(`${baseUrl}/allowances/${alw.id}/fund`, {
        method: "POST",
        headers: { ...writer, "Content-Type": "application/json", "Idempotency-Key": fundKey },
        body: JSON.stringify({ addAmount: "1.00" }),
      }),
    );
    expect(fundRes.status).toBe(202);
    expect(((await fundRes.json()) as Allowance).nextAction).not.toBeNull();

    // Missing allowance returns 404 BEFORE replay (409) and BEFORE write (403)
    const missingFund = await app.fetch(
      new Request(`${baseUrl}/allowances/alw_does_not_exist/fund`, {
        method: "POST",
        headers: { ...reader, "Content-Type": "application/json", "Idempotency-Key": fundKey },
        body: JSON.stringify({ addAmount: "1.00" }),
      }),
    );
    expect(missingFund.status).toBe(404);

    // Existing allowance + matching replay by read-only -> 202 with nextAction: null
    const roFundReplay = await app.fetch(
      new Request(`${baseUrl}/allowances/${alw.id}/fund`, {
        method: "POST",
        headers: { ...reader, "Content-Type": "application/json", "Idempotency-Key": fundKey },
        body: JSON.stringify({ addAmount: "1.00" }),
      }),
    );
    expect(roFundReplay.status).toBe(202);
    expect(((await roFundReplay.json()) as Allowance).nextAction).toBeNull();

    // Existing allowance + fresh key by read-only -> 403
    const roFundFresh = await app.fetch(
      new Request(`${baseUrl}/allowances/${alw.id}/fund`, {
        method: "POST",
        headers: {
          ...reader,
          "Content-Type": "application/json",
          "Idempotency-Key": "order-fund-ro-fresh-01",
        },
        body: JSON.stringify({ addAmount: "1.00" }),
      }),
    );
    expect(roFundFresh.status).toBe(403);

    // Missing allowance on /close returns 404 BEFORE replay (409) and BEFORE write (403)
    const missingClose = await app.fetch(
      new Request(`${baseUrl}/allowances/alw_does_not_exist/close`, {
        method: "POST",
        headers: { ...reader, "Idempotency-Key": fundKey },
      }),
    );
    expect(missingClose.status).toBe(404);

    // Existing allowance + conflicting key by read-only on /close -> 409
    const roCloseConflict = await app.fetch(
      new Request(`${baseUrl}/allowances/${alw.id}/close`, {
        method: "POST",
        headers: { ...reader, "Idempotency-Key": fundKey },
      }),
    );
    expect(roCloseConflict.status).toBe(409);

    // Existing allowance + fresh key by read-only on /close -> 403
    const roCloseFresh = await app.fetch(
      new Request(`${baseUrl}/allowances/${alw.id}/close`, {
        method: "POST",
        headers: { ...reader, "Idempotency-Key": "order-close-ro-fresh-01" },
      }),
    );
    expect(roCloseFresh.status).toBe(403);

    // Writer closes allowance -> replay by read-only returns 202 with nextAction: null
    const closeKey = "order-close-real-0001";
    const closed = await app.fetch(
      new Request(`${baseUrl}/allowances/${alw.id}/close`, {
        method: "POST",
        headers: { ...writer, "Idempotency-Key": closeKey },
      }),
    );
    expect(closed.status).toBe(202);
    const roCloseReplay = await app.fetch(
      new Request(`${baseUrl}/allowances/${alw.id}/close`, {
        method: "POST",
        headers: { ...reader, "Idempotency-Key": closeKey },
      }),
    );
    expect(roCloseReplay.status).toBe(202);
    expect(((await roCloseReplay.json()) as Allowance).nextAction).toBeNull();
  });

  test("POST /allowances/:id/close rolls back cancelFunding atomically if settlement.close fails", async () => {
    let shouldFail = false;
    const { app, store, profile } = await makeApiFixture({
      settlement: true,
      failClose: () => shouldFail,
    });
    const writer = { Authorization: `Bearer ${tokens.writer}` };
    const opened = (await (
      await app.fetch(
        new Request(`${baseUrl}/allowances`, {
          method: "POST",
          headers: {
            ...writer,
            "Content-Type": "application/json",
            "Idempotency-Key": "atomic-close-open-001",
          },
          body: JSON.stringify({ method: checkoutMethod, asset: "USD", maxAmount: "5.00" }),
        }),
      )
    ).json()) as Allowance;
    if (!profile) throw new Error("missing profile");
    await confirmProbeCheckout(profile.domain, store, opened);

    const topupRes = await app.fetch(
      new Request(`${baseUrl}/allowances/${opened.id}/fund`, {
        method: "POST",
        headers: {
          ...writer,
          "Content-Type": "application/json",
          "Idempotency-Key": "atomic-close-fund-001",
        },
        body: JSON.stringify({ addAmount: "1.00" }),
      }),
    );
    expect(topupRes.status).toBe(202);
    const topup = (await topupRes.json()) as Allowance;
    expect(topup.nextAction).not.toBeNull();

    shouldFail = true;
    const failedClose = await app.fetch(
      new Request(`${baseUrl}/allowances/${opened.id}/close`, {
        method: "POST",
        headers: { ...writer, "Idempotency-Key": "atomic-close-try-0001" },
      }),
    );
    expect(failedClose.status).toBe(500);

    // Because cancelFunding + close share ONE transaction, active top-up and nextAction remain intact!
    const after = (await (
      await app.fetch(new Request(`${baseUrl}/allowances/${opened.id}`, { headers: writer }))
    ).json()) as Allowance;
    expect(after.status).toBe("active");
    expect(after.nextAction).toEqual(topup.nextAction);
    expect(
      await store.transact("primary", () => get("settlement_funding_active", opened.id)),
    ).not.toBeNull();
  });

  test("planDomainAdmission returns 404 before 409 idempotency-conflict on missing target", async () => {
    const store = memoryStore();
    const reservations = memoryStore();
    const domainForm: Form = {
      form: "https://edge.forms.takoform.com/forms/WorkerCustomDomain/1.0.0/",
      listed: true,
      update: true,
      privateInputs: false,
      interfaces: [],
      validate(spec) {
        if (typeof spec.hostname !== "string" || Object.keys(spec).length !== 1) invalidSpec();
        return { spec: { hostname: normalizeHostname(spec.hostname) }, references: [] };
      },
    };
    const keys = await HostKeys.fromBytes(new Uint8Array(32).fill(21), new Uint8Array(32).fill(22));
    const host = new Host({
      store,
      domainReservations: reservations,
      keys,
      forms: [domainForm],
      capacity: 10,
      authorize: function* () {
        yield* get("test", "noop");
        return { write: true, billing: false };
      },
    });
    const p: Principal = { organization: "org-a", actor: "a", sessionId: null };
    const usedKey = "domain-order-key-0001";
    const created = await host.mutate(p, usedKey, {
      action: "create",
      body: { form: domainForm.form, name: "d1", spec: { hostname: "app.example.net" } },
    });
    expect(created.status).toBe(202);

    // Reusing usedKey on a missing UID MUST return 404 not-found, NOT 409 idempotency-conflict
    await expect(
      host.mutate(p, usedKey, {
        action: "update",
        uid: "res_missing_uid",
        generation: 1,
        body: { spec: { hostname: "app.example.net" } },
      }),
    ).rejects.toMatchObject({ status: 404, code: "not-found" });

    await expect(
      host.mutate(p, usedKey, {
        action: "delete",
        uid: "res_missing_uid",
        generation: 1,
      }),
    ).rejects.toMatchObject({ status: 404, code: "not-found" });
  });
});

describe("Host.maintain expiry, switchBinding firstConfirmedAt, and outbox delivery lease", () => {
  test("Host.maintain expires finite Allowances and Host.nextMaintenance reports expiry deadline", async () => {
    const { app, store, getNow, setNow } = await makeApiFixture({ settlement: true });
    const writer = { Authorization: `Bearer ${tokens.writer}` };
    const opened = (await (
      await app.fetch(
        new Request(`${baseUrl}/allowances`, {
          method: "POST",
          headers: {
            ...writer,
            "Content-Type": "application/json",
            "Idempotency-Key": "maintain-expire-open-1",
          },
          body: JSON.stringify({
            method: finiteMethod,
            asset: "USD",
            maxAmount: "1.00",
            windowSeconds: 60,
          }),
        }),
      )
    ).json()) as Allowance;
    expect(opened.windowExpiresAt).toBe(new Date(getNow() + 60_000).toISOString());

    const created = await app.fetch(
      new Request(`${baseUrl}/resources`, {
        method: "POST",
        headers: {
          ...writer,
          "Content-Type": "application/json",
          "Idempotency-Key": "maintain-expire-res-01",
        },
        body: JSON.stringify({
          form: kvFormUrl,
          name: "exp-kv",
          spec: { key: "k", value: "v" },
          settlement: { offering: { id: "paid-0", revision: "r1" }, allowanceId: opened.id },
        }),
      }),
    );
    // paid-0 does not accept finiteMethod; open with standing-capable method + finite windowSeconds!
    expect(created.status).toBe(422);

    const expectedExpiry = getNow() + 60_000;
    expect(await app.host.nextMaintenance("primary")).toBe(expectedExpiry);
    expect((await app.host.maintain("primary")).expired).toBe(0);

    setNow(expectedExpiry);
    const result = await app.host.maintain("primary");
    expect(result.expired).toBe(1);
    const after = await store.transact("primary", () => get<Allowance>("allowance", opened.id));
    expect(after?.status).toBe("closing");
    expect(after?.stoppedAt).toBe(opened.windowExpiresAt);

    // Nothing was used, so the final settlement waits only for the usage delay.
    const closesAt = expectedExpiry + 60_000;
    expect(await app.host.nextMaintenance("primary")).toBe(closesAt);
    await app.host.maintain("primary");
    expect(
      (await store.transact("primary", () => get<Allowance>("allowance", opened.id)))?.status,
    ).toBe("closing");
    setNow(closesAt);
    await app.host.maintain("primary");
    const closed = (await (
      await app.fetch(new Request(`${baseUrl}/allowances/${opened.id}`, { headers: writer }))
    ).json()) as Allowance;
    expect(closed).toMatchObject({
      status: "closed",
      heldAmount: "0",
      settlement: { closeReason: "expired", finalAmount: "0", billedAmount: "0" },
    });
    expect(await app.host.nextMaintenance("primary")).toBeNull();

    // Verify settlement_expiry index tracks extension (moving old key -> new key), bounded batching, and close removal
    const ext1 = (await (
      await app.fetch(
        new Request(`${baseUrl}/allowances`, {
          method: "POST",
          headers: {
            ...writer,
            "Content-Type": "application/json",
            "Idempotency-Key": "maintain-expire-open-2",
          },
          body: JSON.stringify({
            method: finiteMethod,
            asset: "USD",
            maxAmount: "1.00",
            windowSeconds: 60,
          }),
        }),
      )
    ).json()) as Allowance;
    const ext2 = (await (
      await app.fetch(
        new Request(`${baseUrl}/allowances`, {
          method: "POST",
          headers: {
            ...writer,
            "Content-Type": "application/json",
            "Idempotency-Key": "maintain-expire-open-3",
          },
          body: JSON.stringify({
            method: finiteMethod,
            asset: "USD",
            maxAmount: "1.00",
            windowSeconds: 60,
          }),
        }),
      )
    ).json()) as Allowance;
    const initialDeadline = getNow() + 60_000;
    expect(await app.host.nextMaintenance("primary")).toBe(initialDeadline);

    // Extending ext1 moves its index entry to +120s while ext2 remains at +60s
    const extended = await app.fetch(
      new Request(`${baseUrl}/allowances/${ext1.id}/fund`, {
        method: "POST",
        headers: {
          ...writer,
          "Content-Type": "application/json",
          "Idempotency-Key": "maintain-expire-fund-2",
        },
        body: JSON.stringify({ extendSeconds: 60 }),
      }),
    );
    expect(extended.status).toBe(200);
    expect(await app.host.nextMaintenance("primary")).toBe(initialDeadline);

    // Closing ext2 removes its +60s index entry -> nextMaintenance advances to ext1's +120s
    const closedExt2 = await app.fetch(
      new Request(`${baseUrl}/allowances/${ext2.id}/close`, {
        method: "POST",
        headers: {
          ...writer,
          "Idempotency-Key": "maintain-expire-close-3",
        },
      }),
    );
    expect(closedExt2.status).toBe(200);
    expect(await app.host.nextMaintenance("primary")).toBe(getNow() + 120_000);

    // Bounded batching: two due allowances with limit = 1 expires one at a time with more: true
    const ext3 = (await (
      await app.fetch(
        new Request(`${baseUrl}/allowances`, {
          method: "POST",
          headers: {
            ...writer,
            "Content-Type": "application/json",
            "Idempotency-Key": "maintain-expire-open-4",
          },
          body: JSON.stringify({
            method: finiteMethod,
            asset: "USD",
            maxAmount: "1.00",
            windowSeconds: 120,
          }),
        }),
      )
    ).json()) as Allowance;
    setNow(getNow() + 120_000);
    const firstBatch = await app.host.maintain("primary", 1);
    expect(firstBatch.expired).toBe(1);
    expect(firstBatch.more).toBe(true);
    const secondBatch = await app.host.maintain("primary", 1);
    expect(secondBatch.expired).toBe(1);
    const ending = (
      await store.transact("primary", () => scan<Allowance>("allowance", "", null, 256))
    ).filter(({ value }) => value.status === "closing");
    expect(ending).toHaveLength(2);
    expect(await app.host.nextMaintenance("primary")).toBe(
      Math.min(...ending.map(({ value }) => Date.parse(value.stoppedAt!))) + 60_000,
    );
    expect(
      (await store.transact("primary", () => get<Allowance>("allowance", ext1.id)))?.status,
    ).toBe("closing");
    expect(
      (await store.transact("primary", () => get<Allowance>("allowance", ext3.id)))?.status,
    ).toBe("closing");
  });

  test("Host.maintain expiry cancels in-flight async top-up, replays 402, and ignores late confirmation", async () => {
    const { app, store, profile, getNow, setNow } = await makeApiFixture({ settlement: true });
    if (!profile) throw new Error("missing profile");
    const writer = { Authorization: `Bearer ${tokens.writer}` };

    // Open a finite Allowance via checkout method (async open)
    const openRes = await app.fetch(
      new Request(`${baseUrl}/allowances`, {
        method: "POST",
        headers: {
          ...writer,
          "Content-Type": "application/json",
          "Idempotency-Key": "expire-async-open-01",
        },
        body: JSON.stringify({
          method: checkoutMethod,
          asset: "USD",
          maxAmount: "2.00",
          windowSeconds: 60,
        }),
      }),
    );
    expect(openRes.status).toBe(202);
    const pendingAllowance = (await openRes.json()) as Allowance;
    expect(await app.host.nextMaintenance("primary")).toBeNull();

    // Confirm async open -> activates finite Allowance and populates settlement_expiry index
    const openAttemptId = pendingAllowance.nextAction?.url?.split("/").at(-1);
    if (!openAttemptId) throw new Error("missing open attemptId");
    const active = await confirmFunding(profile.domain, store, "primary", {
      principal: "primary",
      allowanceId: pendingAllowance.id,
      attemptId: openAttemptId,
      amount: "2.00",
      asset: "USD",
      outcome: "confirmed",
      at: new Date(getNow()).toISOString(),
    });
    expect(active?.status).toBe("active");
    const expectedExpiry = getNow() + 60_000;
    expect(await app.host.nextMaintenance("primary")).toBe(expectedExpiry);

    // Start an in-flight async top-up before expiry
    const topUpBody = JSON.stringify({ addAmount: "3.00" });
    const topUpRes = await app.fetch(
      new Request(`${baseUrl}/allowances/${pendingAllowance.id}/fund`, {
        method: "POST",
        headers: {
          ...writer,
          "Content-Type": "application/json",
          "Idempotency-Key": "expire-async-fund-01",
        },
        body: topUpBody,
      }),
    );
    expect(topUpRes.status).toBe(202);
    const pendingTopUp = (await topUpRes.json()) as Allowance;
    const fundAttemptId = pendingTopUp.nextAction?.url?.split("/").at(-1);
    if (!fundAttemptId) throw new Error("missing fund attemptId");

    // Expire via Host.maintain() -> closing, nextAction cleared, settlement_funding_active removed
    setNow(expectedExpiry);
    const maintained = await app.host.maintain("primary");
    expect(maintained.expired).toBe(1);
    const expiredAllowance = await store.transact("primary", () =>
      get<Allowance>("allowance", pendingAllowance.id),
    );
    expect(expiredAllowance?.status).toBe("closing");
    expect(expiredAllowance?.nextAction).toBeNull();
    expect(
      await store.transact("primary", () =>
        get<string>("settlement_funding_active", pendingAllowance.id),
      ),
    ).toBeNull();

    // Replaying the top-up Idempotency-Key returns 402 payment-failed (NOT 202 with nextAction)
    const replayTopUp = await app.fetch(
      new Request(`${baseUrl}/allowances/${pendingAllowance.id}/fund`, {
        method: "POST",
        headers: {
          ...writer,
          "Content-Type": "application/json",
          "Idempotency-Key": "expire-async-fund-01",
        },
        body: topUpBody,
      }),
    );
    expect(replayTopUp.status).toBe(402);
    expect(((await replayTopUp.json()) as { type: string }).type).toBe(
      "https://takoform.com/v1/problems/payment-failed",
    );

    // Late confirmation for the cancelled top-up attempt is cleanly ignored (returns null)
    const lateConfirm = await confirmFunding(profile.domain, store, "primary", {
      principal: "primary",
      allowanceId: pendingAllowance.id,
      attemptId: fundAttemptId,
      amount: "3.00",
      asset: "USD",
      outcome: "confirmed",
      at: new Date(getNow() + 5_000).toISOString(),
    });
    expect(lateConfirm).toBeNull();
    const finalAllowance = await store.transact("primary", () =>
      get<Allowance>("allowance", pendingAllowance.id),
    );
    expect(finalAllowance?.status).toBe("closing");
    expect(finalAllowance?.maxAmount).toBe("2.00");
    expect(finalAllowance?.nextAction).toBeNull();
    expect(
      await store.transact("primary", () =>
        get<string>("settlement_funding_active", pendingAllowance.id),
      ),
    ).toBeNull();
  });

  test("switchBinding preserves original firstConfirmedAt across billing switches", async () => {
    const methodId = "https://example.test/postpaid/1.0.0";
    const formUrl = "https://example.test/form/1.0.0";
    const payment: PaymentMethod = {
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
      id: "paid",
      revision: "r1",
      form: formUrl,
      pricing: "metered",
      asset: "USD",
      taxMode: "exclusive",
      billingPrecision: 6,
      components: [{ id: "create", kind: "action", action: "create", price: "0" }],
      exitGraceSeconds: 60,
      acceptedMethods: [methodId],
      termsUrl: "https://example.test/terms",
    };
    const settlement = new Settlement({
      offerings: [offering],
      active: [{ id: "paid", revision: "r1" }],
      methods: [payment],
      taxMode: "exclusive",
      reconcileLimitSeconds: 60,
      usageDelayLimitSeconds: 60,
    });
    const store = memoryStore();
    const t0 = "2026-12-12T00:00:00.000Z";
    const t1 = "2026-12-12T00:00:10.000Z";
    const t2 = "2026-12-12T00:01:00.000Z";
    await store.transact("org", function* () {
      yield* settlement.open(
        true,
        "switch-first-alw-0001",
        "d1",
        "alw_1",
        { method: methodId, asset: "USD", maxAmount: "10" },
        t0,
        true,
      );
      yield* settlement.open(
        true,
        "switch-first-alw-0002",
        "d2",
        "alw_2",
        { method: methodId, asset: "USD", maxAmount: "10" },
        t0,
        true,
      );
      const pre = yield* settlement.preflight(
        "org",
        formUrl,
        { offering: { id: "paid", revision: "r1" }, allowanceId: "alw_1" },
        null,
        "create",
        false,
        t0,
      );
      yield* settlement.acceptBinding(
        "res_1",
        pre.settlement,
        t0,
        pre.holdAmount,
        "op_1",
        "create",
      );
      yield* put("operation", "op_1", { action: "create" });
      yield* settlement.complete("op_1", "res_1", true, t1);
      yield* put("resource", "res_1", {
        resource: { uid: "res_1", createdAt: t0, confirmed: { generation: 1, spec: {} } },
      });
      yield* settlement.switchBinding(
        "org",
        "res_1",
        formUrl,
        { offering: { id: "paid", revision: "r1" }, allowanceId: "alw_2" },
        t2,
      );
    });
    const binding = await store.transact("org", () => get<Binding>("settlement_binding", "res_1"));
    expect(binding?.firstConfirmedAt).toBe(t1);
  });

  test("outbox delivery lease prevents concurrent reconcile during active execute and handles legacy rows", async () => {
    const store = memoryStore();
    let now = Date.parse("2026-12-12T00:00:00.000Z");
    const keys = await HostKeys.fromBytes(new Uint8Array(32).fill(31), new Uint8Array(32).fill(32));
    const host = new Host({
      store,
      keys,
      forms: probeForms,
      capacity: 10,
      clock: () => now,
      authorize: function* () {
        yield* get("test", "noop");
        return { write: true, billing: false };
      },
    });
    const p: Principal = { organization: "org", actor: "writer", sessionId: null };
    const mutation: Mutation = {
      action: "create",
      body: { form: kvFormUrl, name: "lease-test", spec: { key: "k", value: "v" } },
    };
    const accepted = await host.mutate(p, "lease-concurrency-01", mutation);
    if (accepted.status === 204) throw new Error("expected operation");

    let beganExecute!: () => void;
    let releaseExecute!: () => void;
    const executeStarted = new Promise<void>((r) => {
      beganExecute = r;
    });
    const executeGate = new Promise<void>((r) => {
      releaseExecute = r;
    });
    let executeCalls = 0;
    let reconcileCalls = 0;
    const target: Target = {
      async execute() {
        executeCalls += 1;
        beganExecute();
        await executeGate;
        return {
          status: "succeeded",
          observation: {
            observed: { value: "v" },
            output: { key: "k", value: "v" },
            observedAt: new Date(now).toISOString(),
          },
        };
      },
      async reconcile() {
        reconcileCalls += 1;
        return { status: "unknown" };
      },
      async observe() {
        return { observed: {}, output: {}, observedAt: new Date(now).toISOString() };
      },
    };

    const first = host.dispatch("org", accepted.body.id, target);
    await executeStarted;
    // Host.nextMaintenance reports the active outbox lease expiry deadline so DO alarms wake up
    expect(await host.nextMaintenance("org")).toBe(now + DEFAULT_DISPATCH_LEASE_MS);
    // Concurrent dispatch while execute() is active MUST skip without calling reconcile() or execute()
    expect(await host.dispatch("org", accepted.body.id, target)).toBeUndefined();
    expect(executeCalls).toBe(1);
    expect(reconcileCalls).toBe(0);

    releaseExecute();
    const done = await first;
    expect(done?.status).toBe("succeeded");

    // Legacy outbox row lacking leaseUntil/attemptToken can be claimed and reconciled backwards-compatibly
    const second = await host.mutate(p, "lease-legacy-row-0001", {
      action: "create",
      body: { form: kvFormUrl, name: "legacy-row", spec: { key: "k2", value: "v2" } },
    });
    if (second.status === 204) throw new Error("expected operation");
    await store.transact("org", function* () {
      const op = yield* get<Record<string, unknown>>("operation", second.body.id);
      yield* put("outbox", second.body.id, {
        claimed: true,
        key: "lease-legacy-row-0001",
      } satisfies Pending);
      yield* put("operation", second.body.id, {
        ...op,
        reconciling: true,
        effect: "unknown",
      });
    });
    const claimedLegacy = await store.transact("org", () =>
      claim("org", second.body.id, new Date(now).toISOString()),
    );
    expect(claimedLegacy?.reconcile).toBe(true);
    expect(claimedLegacy?.attemptToken).toBeTruthy();

    // Simulate crashed worker holding lease: nextMaintenance reports leaseUntil, skipped before expiry, reclaimed at leaseUntil
    expect(await host.nextMaintenance("org")).toBe(now + DEFAULT_DISPATCH_LEASE_MS);
    expect(
      await store.transact("org", () =>
        claim("org", second.body.id, new Date(now + DEFAULT_DISPATCH_LEASE_MS - 1).toISOString()),
      ),
    ).toBeNull();
    const reclaimed = await store.transact("org", () =>
      claim("org", second.body.id, new Date(now + DEFAULT_DISPATCH_LEASE_MS).toISOString()),
    );
    expect(reclaimed?.reconcile).toBe(true);
    expect(reclaimed?.attemptToken).not.toBe(claimedLegacy?.attemptToken);

    // Host.maintain clears expired outbox leases without spinning nextMaintenance
    now += DEFAULT_DISPATCH_LEASE_MS;
    expect(await host.nextMaintenance("org")).toBe(now + DEFAULT_DISPATCH_LEASE_MS);
    now += DEFAULT_DISPATCH_LEASE_MS;
    await host.maintain("org");
    // Only the 24h retention deadline for `accepted` remains (no stale lease deadline at <= now)
    const nextAfterMaintain = await host.nextMaintenance("org");
    expect(nextAfterMaintain).not.toBeNull();
    expect(nextAfterMaintain ?? 0).toBeGreaterThan(now);

    // operationTimeoutSeconds caps default lease strictly below timeout so crash recovery can reconcile before fencing
    const timedNow = Date.parse("2026-07-01T00:00:00.000Z");
    const timedStore = memoryStore();
    const timedHost = new Host({
      store: timedStore,
      keys,
      forms: probeForms,
      capacity: 10,
      authorize: function* () {
        yield* get("test", "noop");
        return { write: true, billing: true };
      },
      operationTimeoutSeconds: 30,
      clock: () => timedNow,
    });
    const timedOp = await timedHost.mutate(p, "lease-timeout-cap-001", {
      action: "create",
      body: { form: kvFormUrl, name: "timed-lease", spec: { key: "tk", value: "tv" } },
    });
    if (timedOp.status === 204) throw new Error("expected operation");
    let startedTimed!: () => void;
    let releaseTimed!: () => void;
    const timedStarted = new Promise<void>((r) => {
      startedTimed = r;
    });
    const timedGate = new Promise<void>((r) => {
      releaseTimed = r;
    });
    const timedRun = timedHost.dispatch("org", timedOp.body.id, {
      async execute() {
        startedTimed();
        await timedGate;
        return { status: "unknown" };
      },
      async reconcile() {
        return { status: "unknown" };
      },
      async observe() {
        return { observed: {}, output: {}, observedAt: new Date(timedNow).toISOString() };
      },
    });
    await timedStarted;
    expect(await timedHost.nextMaintenance("org")).toBe(timedNow + 15_000);
    releaseTimed();
    await timedRun;
    expect(await timedHost.nextMaintenance("org")).toBeNull();

    // LOW #5: releaseExpiredLeases normalizes 0-fractional-digit RFC 3339 timestamps so "...30Z" never prematurely releases "...30.500Z"
    const fracStore = memoryStore();
    const fracHost = new Host({
      store: fracStore,
      keys,
      forms: probeForms,
      capacity: 10,
      authorize: function* () {
        yield* get("test", "noop");
        return { write: true, billing: false };
      },
      clock: () => Date.parse("2026-12-12T00:00:00.500Z"),
    });
    const fracOp = await fracHost.mutate(p, "lease-fractional-ts-01", {
      action: "create",
      body: { form: kvFormUrl, name: "frac-lease", spec: { key: "fk", value: "fv" } },
    });
    if (fracOp.status === 204) throw new Error("expected operation");
    // Claim at .500Z with 30s lease -> leaseUntil = 2026-12-12T00:00:30.500Z
    const fracClaim = await fracStore.transact("org", () =>
      claim("org", fracOp.body.id, "2026-12-12T00:00:00.5Z", 30_000),
    );
    expect(fracClaim?.attemptToken).toBeTruthy();
    // 0-fractional-digit "...:30Z" is 500ms BEFORE "...:30.500Z" -> MUST NOT release
    expect(
      await fracStore.transact("org", () => releaseExpiredLeases("2026-12-12T00:00:30Z", 64)),
    ).toBe(0);
    // At exact "...:30.5Z" (canonical "...:30.500Z") -> MUST release
    expect(
      await fracStore.transact("org", () => releaseExpiredLeases("2026-12-12T00:00:30.5Z", 64)),
    ).toBe(1);
  });

  test("probeTarget distinguishes out-of-band absence (200 exists: false) from injected unreachability (503)", async () => {
    let down = false;
    const target = probeTarget(Date.now, { unreachable: () => down });
    const { app } = await makeApiFixture({ target });
    const writer = { Authorization: `Bearer ${tokens.writer}` };
    const created = await app.fetch(
      new Request(`${baseUrl}/resources`, {
        method: "POST",
        headers: {
          ...writer,
          "Content-Type": "application/json",
          "Idempotency-Key": "refresh-oob-create-01",
        },
        body: JSON.stringify({
          form: kvFormUrl,
          name: "oob-kv",
          spec: { key: "k", value: "v" },
        }),
      }),
    );
    expect(created.status).toBe(202);
    const op = (await created.json()) as { resourceUid: string };
    // Simulate out-of-band deletion on the target via direct target delete execute
    await target.execute(
      {
        organization: "primary",
        operationId: "oob-delete-op",
        resourceUid: op.resourceUid,
        generation: 99,
        form: kvFormUrl,
        action: "delete",
        spec: {},
      },
      {},
    );
    const absentRefresh = await app.fetch(
      new Request(`${baseUrl}/resources/${op.resourceUid}?refresh=true`, { headers: writer }),
    );
    expect(absentRefresh.status).toBe(200);
    const absentBody = (await absentRefresh.json()) as Resource;
    expect(absentBody.observed).toEqual({ exists: false });
    expect(absentBody.generation).toBe(1);
    expect(absentBody.phase).toBe("idle");

    down = true;
    const unreachableRefresh = await app.fetch(
      new Request(`${baseUrl}/resources/${op.resourceUid}?refresh=true`, { headers: writer }),
    );
    expect(unreachableRefresh.status).toBe(503);
  });
});

const probeModulePath =
  [
    resolve(import.meta.dir, "../../takoform/conformance/v1/probe.mjs"),
    resolve(import.meta.dir, "../../../takoform/conformance/v1/probe.mjs"),
  ].find((candidate) => existsSync(candidate)) ?? null;

describe("probeProfile harness features and public probe.mjs end-to-end verification", () => {
  test("probeProfile supports synchronous unused close, free/included offerings, zero-cap, and non-standing method", async () => {
    const { app } = await makeApiFixture({ settlement: true });
    const writer = { Authorization: `Bearer ${tokens.writer}` };

    // Non-standing method rejects windowSeconds: null with 422
    const finiteStanding = await app.fetch(
      new Request(`${baseUrl}/allowances`, {
        method: "POST",
        headers: {
          ...writer,
          "Content-Type": "application/json",
          "Idempotency-Key": "probe-finite-stand-01",
        },
        body: JSON.stringify({
          method: finiteMethod,
          asset: "USD",
          maxAmount: "1.00",
          windowSeconds: null,
        }),
      }),
    );
    expect(finiteStanding.status).toBe(422);

    // Unused autonomous allowance closes synchronously to "closed" (200) and rejects duplicate close (409)
    const opened = (await (
      await app.fetch(
        new Request(`${baseUrl}/allowances`, {
          method: "POST",
          headers: {
            ...writer,
            "Content-Type": "application/json",
            "Idempotency-Key": "probe-sync-close-op01",
          },
          body: JSON.stringify({ method: probeMethod, asset: "USD", maxAmount: "1.00" }),
        }),
      )
    ).json()) as Allowance;
    const closedRes = await app.fetch(
      new Request(`${baseUrl}/allowances/${opened.id}/close`, {
        method: "POST",
        headers: { ...writer, "Idempotency-Key": "probe-sync-close-cl01" },
      }),
    );
    expect(closedRes.status).toBe(200);
    const closedBody = (await closedRes.json()) as Allowance;
    expect(closedBody.status).toBe("closed");
    expect(closedBody.settlement?.closeReason).toBe("client_requested");

    const dupClose = await app.fetch(
      new Request(`${baseUrl}/allowances/${opened.id}/close`, {
        method: "POST",
        headers: { ...writer, "Idempotency-Key": "probe-sync-close-cl02" },
      }),
    );
    expect(dupClose.status).toBe(409);

    // Zero-cap Allowance + pricing: included Offering on FORM_NOTE succeeds, priced FORM_NOTE returns 409
    const zeroAlw = (await (
      await app.fetch(
        new Request(`${baseUrl}/allowances`, {
          method: "POST",
          headers: {
            ...writer,
            "Content-Type": "application/json",
            "Idempotency-Key": "probe-zero-open-0001",
          },
          body: JSON.stringify({ method: zeroMethod, asset: "USD", maxAmount: "0" }),
        }),
      )
    ).json()) as Allowance;
    expect(zeroAlw.status).toBe("active");
    expect(zeroAlw.maxAmount).toBe("0");

    const incRes = await app.fetch(
      new Request(`${baseUrl}/resources`, {
        method: "POST",
        headers: {
          ...writer,
          "Content-Type": "application/json",
          "Idempotency-Key": "probe-included-res-01",
        },
        body: JSON.stringify({
          form: noteFormUrl,
          name: "inc-note",
          spec: { text: "included" },
          settlement: {
            offering: { id: "included-note", revision: "r1" },
            allowanceId: zeroAlw.id,
          },
        }),
      }),
    );
    expect(incRes.status).toBe(202);

    const pricedOnZero = await app.fetch(
      new Request(`${baseUrl}/resources`, {
        method: "POST",
        headers: {
          ...writer,
          "Content-Type": "application/json",
          "Idempotency-Key": "probe-priced-zero-01",
        },
        body: JSON.stringify({
          form: noteFormUrl,
          name: "priced-note",
          spec: { text: "too much" },
          settlement: { offering: { id: "paid-1", revision: "r1" }, allowanceId: zeroAlw.id },
        }),
      }),
    );
    expect(pricedOnZero.status).toBe(409);

    // pricing: free Offering on FORM_NOTE binds with allowanceId: null
    const freeRes = await app.fetch(
      new Request(`${baseUrl}/resources`, {
        method: "POST",
        headers: {
          ...writer,
          "Content-Type": "application/json",
          "Idempotency-Key": "probe-free-res-00001",
        },
        body: JSON.stringify({
          form: noteFormUrl,
          name: "free-note",
          spec: { text: "free" },
          settlement: { offering: { id: "free-note", revision: "r1" } },
        }),
      }),
    );
    expect(freeRes.status).toBe(202);
  });

  test.if(probeModulePath !== null)(
    "full probeProfile genuinely executes CORS Payment-Credential, free, included, zero-cap, finite, closed, and absentRevision",
    async () => {
      if (!probeModulePath) throw new Error("missing probe module");
      const probes = await import(pathToFileURL(probeModulePath).href);
      const store = memoryStore();
      const probeTokens = {
        token: "probe-w",
        secondaryToken: "probe-s",
        readOnlyToken: "probe-r",
      };
      const domain = probeProfile().domain;
      let fetchApi: Awaited<ReturnType<typeof probeApi>> | undefined;
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: (request) => (fetchApi ? fetchApi(request) : new Response(null, { status: 503 })),
      });
      try {
        fetchApi = await probeApi(server.url.origin, store, probeTokens, store, true);
        const summary = await probes.runSettlementConformance({
          origin: server.url.origin,
          ...probeTokens,
          allowLocalHttp: true,
          disposable: true,
          corsOrigin: "https://browser.example",
          maxPollDelayMs: 10,
          absentRevision: "r-absent-probe",
          confirmCheckout: (alw: { id: string; nextAction?: { url?: string } | null }) =>
            confirmProbeCheckout(domain, store, alw),
        });
        expect(summary.failed).toBe(0);
        expect(summary.skipped).toBe(0);
        expect(summary.cleanupFailures).toEqual([]);
        expect(summary.passed).toBe(7);
        const cors = summary.results.find(
          (r: { id: string; detail?: string }) => r.id === "settlement-cors-preflight",
        );
        expect(cors?.detail).toBe(
          "CORS preflight 204 includes Payment-Credential for https://browser.example",
        );
        const disc = (await (await fetch(`${server.url.origin}/.well-known/takoform`)).json()) as {
          settlement: { paymentMethods: PaymentMethod[] };
        };
        expect(disc.settlement.paymentMethods.some((m) => m.method === zeroMethod)).toBe(true);
        expect(disc.settlement.paymentMethods.some((m) => m.method === finiteMethod)).toBe(true);
        expect(disc.settlement.paymentMethods.some((m) => !m.supportsStanding)).toBe(true);
      } finally {
        await server.stop(true);
      }
    },
  );

  test.if(probeModulePath !== null)(
    "checkout-only profile exercises async open & async top-up confirmation via confirmCheckout in probe.mjs",
    async () => {
      if (!probeModulePath) throw new Error("missing probe module");
      const probes = await import(pathToFileURL(probeModulePath).href);
      const store = memoryStore();
      const probeTokens = {
        token: "checkout-w",
        secondaryToken: "checkout-s",
        readOnlyToken: "checkout-r",
      };
      const termsUrl = "https://example.test/terms";
      const checkoutOnlyPolicy: PaymentMethod = {
        method: checkoutMethod,
        asset: "USD",
        billingModel: "postpaid",
        minAmount: "0.01",
        maxAmount: "100.00",
        supportsStanding: true,
        maxWindowSeconds: 86400,
        supportsTopUp: true,
        refundPolicy: "none",
        autonomous: false,
      };
      const offerings: Offering[] = probeForms.map((f, i) => ({
        id: `paid-${i}`,
        revision: "r1",
        form: f.form,
        pricing: "metered",
        asset: "USD",
        taxMode: "inclusive",
        billingPrecision: 6,
        components: [
          { id: "create", kind: "action", action: "create", price: "0.000001" },
          { id: "update", kind: "action", action: "update", price: "0.000001" },
        ],
        exitGraceSeconds: 86400,
        acceptedMethods: [checkoutMethod],
        termsUrl,
      }));
      const domain = new Settlement({
        offerings,
        methods: [checkoutOnlyPolicy],
        taxMode: "inclusive",
        active: offerings.map(({ id, revision }) => ({ id, revision })),
        publicOfferings: true,
        reconcileLimitSeconds: 60,
        usageDelayLimitSeconds: 60,
      });
      const target = probeTarget();
      const keys = await HostKeys.fromBytes(
        new Uint8Array(32).fill(41),
        new Uint8Array(32).fill(42),
      );
      let fetchHandler: ((req: Request) => Promise<Response>) | undefined;
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: (request) =>
          fetchHandler ? fetchHandler(request) : new Response(null, { status: 503 }),
      });
      try {
        const api = createApi({
          baseUrl: `${server.url.origin}/takoform/v1`,
          keys,
          store,
          forms: probeForms,
          capacity: 100,
          origins: [server.url.origin, "https://browser.example"],
          target,
          settlement: {
            domain,
            termsUrl,
            verifyPostpaid: async () => true,
            funding: async (request) => ({
              status: "pending",
              nextAction: {
                kind: "redirect",
                url: `https://checkout.example.test/confirm/${request.attemptId}`,
              },
            }),
          },
          authenticate: async (req) => {
            const auth = req.headers.get("Authorization");
            if (auth === `Bearer ${probeTokens.token}`)
              return { organization: "primary", actor: "writer", sessionId: null };
            if (auth === `Bearer ${probeTokens.secondaryToken}`)
              return { organization: "secondary", actor: "writer", sessionId: null };
            if (auth === `Bearer ${probeTokens.readOnlyToken}`)
              return { organization: "primary", actor: "reader", sessionId: null };
            throw new Problem(401, "unauthenticated");
          },
          authorize: function* (p) {
            yield* get("test", "noop");
            return { write: p.actor === "writer", billing: true };
          },
          notify: async (organization, id) => {
            await api.host.dispatch(organization, id, target);
          },
        });
        fetchHandler = api.fetch;

        let confirmedCount = 0;
        const summary = await probes.runSettlementConformance({
          origin: server.url.origin,
          ...probeTokens,
          allowLocalHttp: true,
          disposable: true,
          corsOrigin: "https://browser.example",
          maxPollDelayMs: 10,
          absentRevision: "r-absent-probe",
          confirmCheckout: async (alw: { id: string; nextAction?: { url?: string } | null }) => {
            confirmedCount += 1;
            await confirmProbeCheckout(domain, store, alw);
          },
        });
        expect(summary.failed).toBe(0);
        expect(summary.skipped).toBe(0);
        expect(summary.cleanupFailures).toEqual([]);
        expect(confirmedCount).toBeGreaterThanOrEqual(5);
      } finally {
        await server.stop(true);
      }
    },
  );
});
