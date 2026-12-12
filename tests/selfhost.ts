import assert from "node:assert/strict";
import postgres from "postgres";
import { withPostgres } from "../scripts/postgres-test.ts";
import { HostKeys } from "../src/index.ts";
import { createSelfHost } from "../src/selfhost.ts";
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
  const open = (db: postgres.Sql) =>
    createSelfHost(db, {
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
    });
  let db = postgres(connection(), { onnotice: () => {} });
  try {
    let api = await open(db);
    for (const id of ["one", "two"]) {
      await api.identity.setOrganization(id, id.toUpperCase());
      await api.identity.setMembership(id, { actor: "member", write: true, billing: true });
    }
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
    assert.equal((await api.drain("one")).attempted, 0);
    assert.equal((await api.drain("two")).attempted, 1);
    const r = await request("/resources/" + op.resourceUid, { headers });
    assert.equal(((await r.json()) as { phase: string }).phase, "idle");
    const revoke = await request("/login/sessions/" + session.id, { method: "DELETE", headers });
    assert.equal(revoke.status, 200);
    assert.equal((await request("/me", { headers })).status, 401);
  } finally {
    await db.end({ timeout: 2 });
  }
});
console.log(
  "Self-hosted Direct Login, explicit organization, restart, execution and revocation passed",
);
