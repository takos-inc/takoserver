import { describe, expect, test } from "bun:test";
import {
  createLoginVerificationHandler,
  type VerifiedBrowserSession,
} from "../src/identity/browser.ts";
import { createIdentity } from "../src/identity/index.ts";
import { memoryStore } from "./memory.ts";

const baseUrl = "https://host.example/api/v1";
const now = new Date("2026-12-12T00:00:00.000Z");
async function fixture(clientName = "CLI") {
  const identity = createIdentity(memoryStore(), {
    baseUrl,
    verifyIdentity: async (proof) => {
      if (proof !== "trusted-session-proof") throw new Error("untrusted");
      return { actor: "alice" };
    },
  });
  await identity.setOrganization("acme", "Acme");
  await identity.setOrganization("other", "Other");
  await identity.setMembership("acme", { actor: "alice", write: true, billing: false });
  await identity.setMembership("other", { actor: "alice", write: false, billing: false });
  const pending = await identity.startLogin({ clientName }, now);
  const csrfKey = await crypto.subtle.importKey(
    "raw",
    crypto.getRandomValues(new Uint8Array(32)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
  let authenticated = true;
  let binding = "operator-session-1";
  let allowed = true;
  let calls = 0;
  const authenticate = async (): Promise<VerifiedBrowserSession | null> =>
    authenticated
      ? {
          proof: "trusted-session-proof",
          sessionBinding: binding,
          organizations: [
            { id: "acme", label: "Acme" },
            { id: "other", label: "Other" },
          ],
        }
      : null;
  const handle = createLoginVerificationHandler(identity, {
    baseUrl,
    csrfKey,
    authenticate,
    allowCodeAttempt: async () => {
      calls++;
      return { allowed, retryAfterSeconds: 20 };
    },
    now: () => now,
  });
  const get = () => handle(new Request(pending.verificationUrl));
  async function post(getResponse: Response, fields: Record<string, string>) {
    const html = await getResponse.text();
    const csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1];
    const cookie = getResponse.headers.get("set-cookie")?.split(";")[0];
    if (!csrf || !cookie) throw new Error("missing browser CSRF state");
    return handle(
      new Request(pending.verificationUrl, {
        method: "POST",
        headers: { Origin: "https://host.example", Cookie: cookie },
        body: new URLSearchParams({
          csrf,
          userCode: pending.userCode,
          organization: "acme",
          action: "approve",
          ...fields,
        }),
      }),
    );
  }
  return {
    identity,
    pending,
    handle,
    get,
    post,
    csrfKey,
    authenticate,
    setAuthenticated: (v: boolean) => {
      authenticated = v;
    },
    setBinding: (v: string) => {
      binding = v;
    },
    setAllowed: (v: boolean) => {
      allowed = v;
    },
    callCount: () => calls,
  };
}

describe("interactive verification", () => {
  test("GET displays a safe accessible form and never approves", async () => {
    const f = await fixture(`<img src=x onerror="bad()">`);
    const response = await f.get();
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(html).toContain('lang="ja"');
    expect(html).toContain('name="userCode"');
    expect(html).toContain('name="organization"');
    expect(html).toContain('value="approve"');
    expect(html).toContain('value="deny"');
    expect(html).toContain("&lt;img src=x onerror=&quot;bad()&quot;&gt;");
    expect(html).not.toContain("<script");
    expect(html).not.toContain(f.pending.pollSecret);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(response.headers.get("referrer-policy")).toBe("same-origin");
    expect(
      (await f.identity.pollLogin({ id: f.pending.id, pollSecret: f.pending.pollSecret }, now))
        .status,
    ).toBe("pending");
  });

  test("plain HTML POST approves only explicitly selected organization", async () => {
    const f = await fixture();
    const response = await f.post(await f.get(), { organization: "other" });
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("接続を許可しました");
    expect(html).not.toContain(f.pending.pollSecret);
    const poll = await f.identity.pollLogin(
      { id: f.pending.id, pollSecret: f.pending.pollSecret },
      new Date(now.getTime() + 1_000),
    );
    expect(poll.status).toBe("approved");
    if (poll.status === "approved") expect(poll.session.principal).toBe("other");
    expect(f.callCount()).toBe(1);
  });

  test("plain HTML POST denies when code matches", async () => {
    const f = await fixture();
    const response = await f.post(await f.get(), { action: "deny", organization: "" });
    expect(response.status).toBe(200);
    expect(
      (await f.identity.pollLogin({ id: f.pending.id, pollSecret: f.pending.pollSecret }, now))
        .status,
    ).toBe("denied");
  });

  test("wrong code and lost membership never approve", async () => {
    const f = await fixture();
    const wrong = await f.post(await f.get(), { userCode: "wrong" });
    expect(wrong.status).toBe(429);
    expect(
      (await f.identity.pollLogin({ id: f.pending.id, pollSecret: f.pending.pollSecret }, now))
        .status,
    ).toBe("pending");
    await f.identity.setMembership("acme", null, "alice");
    const lost = await f.post(await f.get(), {});
    expect(lost.status).toBe(403);
    expect(
      (await f.identity.pollLogin({ id: f.pending.id, pollSecret: f.pending.pollSecret }, now))
        .status,
    ).toBe("pending");
  });

  test("origin, CSRF, IdP binding and field checks fail closed", async () => {
    const f = await fixture();
    const get = await f.get();
    f.setBinding("operator-session-2");
    expect((await f.post(get, {})).status).toBe(403);
    f.setBinding("operator-session-1");
    const get2 = await f.get();
    expect((await f.post(get2, { actor: "alice" })).status).toBe(400);
    const cross = await f.handle(
      new Request(f.pending.verificationUrl, {
        method: "POST",
        headers: { Origin: "https://evil.example" },
        body: new URLSearchParams({ action: "approve" }),
      }),
    );
    expect(cross.status).toBe(403);
    f.setAllowed(false);
    expect((await f.post(await f.get(), {})).status).toBe(429);
    f.setAuthenticated(false);
    expect((await f.get()).status).toBe(401);
    expect(
      (await f.identity.pollLogin({ id: f.pending.id, pollSecret: f.pending.pollSecret }, now))
        .status,
    ).toBe("pending");
  });

  test("request size and missing Origin are rejected before approval", async () => {
    const f = await fixture();
    const noOrigin = await f.handle(
      new Request(f.pending.verificationUrl, {
        method: "POST",
        body: new URLSearchParams({ action: "approve" }),
      }),
    );
    expect(noOrigin.status).toBe(403);
    const large = await f.handle(
      new Request(f.pending.verificationUrl, {
        method: "POST",
        headers: { Origin: "https://host.example" },
        body: new URLSearchParams({ userCode: "x".repeat(5000) }),
      }),
    );
    expect(large.status).toBe(413);
    expect(
      (await f.identity.pollLogin({ id: f.pending.id, pollSecret: f.pending.pollSecret }, now))
        .status,
    ).toBe("pending");
  });

  test("operator login redirect retains no-store and no-referrer", async () => {
    const f = await fixture();
    f.setAuthenticated(false);
    const handle = createLoginVerificationHandler(f.identity, {
      baseUrl,
      csrfKey: f.csrfKey,
      authenticate: f.authenticate,
      allowCodeAttempt: async () => ({ allowed: false }),
      onUnauthenticated: () => Response.redirect("https://idp.example/login", 302),
      now: () => now,
    });
    const response = await handle(new Request(f.pending.verificationUrl));
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("https://idp.example/login");
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  });
});
