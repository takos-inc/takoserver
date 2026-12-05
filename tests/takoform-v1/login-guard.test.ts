import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { Actor } from "../../src/auth.ts";
import { createMemoryObjectStore } from "../../src/objects-mem.ts";
import { createSqliteSql } from "../../src/sql-sqlite.ts";
import { createTakoformV1Host } from "../../src/takoform-v1/host.ts";
import { createTakoformV1LoginApproval } from "../../src/takoform-v1/login-approval.ts";
import { recordFailedLoginPoll } from "../../src/takoform-v1/login-guard.ts";
import { applyTakoformV1Schema } from "../../src/takoform-v1/schema.ts";

const baseUrl = "https://example.test/v1";
const windowStart = Date.parse("2026-12-04T12:00:00Z");

async function fixture(db: Database) {
  const sql = createSqliteSql(db);
  await applyTakoformV1Schema(sql);
  let now = windowStart + 59_500;
  const restart = () =>
    createTakoformV1Host({
      baseUrl,
      sql,
      clock: () => new Date(now),
      objects: createMemoryObjectStore(),
      cursorKey: new Uint8Array(32).fill(47),
      auth: { authenticate: async () => null, authorize: async () => false },
      simulateMissingBackends: true,
      autoExecute: false,
      login: true,
    });
  return { sql, restart, advance: (ms: number) => (now += ms) };
}

const post = (path: string, body: Record<string, string>) =>
  new Request(baseUrl + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

test("competing starts share the durable budget and a new minute admits another challenge", async () => {
  using db = new Database(":memory:");
  const { sql, restart, advance } = await fixture(db);
  await sql.run("INSERT INTO tf_v1_login_rate_limits VALUES ('start',?,59)", [windowStart]);
  const hosts = [restart(), restart()];
  const responses = await Promise.all(
    hosts.map((host, i) => host.fetch(post("/login", { clientName: `client-${i}` }))),
  );
  expect(responses.map((r) => r.status).sort()).toEqual([202, 429]);
  const limited = responses.find((r) => r.status === 429);
  expect(limited?.headers.get("Retry-After")).toBe("1");
  expect(await sql.query("SELECT COUNT(*) AS count FROM tf_v1_login_pending")).toEqual([
    { count: 1 },
  ]);
  advance(500);
  expect((await restart().fetch(post("/login", {}))).status).toBe(202);
  expect(
    await sql.query("SELECT scope,window_start_ms,attempts FROM tf_v1_login_rate_limits"),
  ).toEqual([{ scope: "start", window_start_ms: windowStart + 60_000, attempts: 1 }]);
  // A delayed request carrying an older clock cannot reset the new window.
  advance(-500);
  expect((await restart().fetch(post("/login", {}))).status).toBe(429);
});

test("unknown, wrong-secret and collected polls share their failure budget across restarts", async () => {
  using db = new Database(":memory:");
  const { sql, restart, advance } = await fixture(db);
  const host = restart();
  const pending = await host.core.startLogin();
  const collected = await host.core.startLogin();
  await host.core.approveLogin(collected.id, { principal: "example" });
  const poll = (id: string, pollSecret: string) =>
    restart().fetch(post(`/login/${id}/poll`, { pollSecret }));
  expect((await poll(collected.id, collected.pollSecret)).status).toBe(200);
  for (const id of ["unknown", pending.id, collected.id]) {
    const response = await poll(id, id === collected.id ? collected.pollSecret : "wrong");
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({
      type: "https://takoform.com/v1/problems/not-found",
    });
  }
  // Crossing the per-challenge retirement threshold still has the same wire
  // response as any other rejected poll under the Host-wide failure budget.
  await sql.run("UPDATE tf_v1_login_pending SET poll_attempts=9 WHERE id=?", [pending.id]);
  await sql.run("UPDATE tf_v1_login_rate_limits SET attempts=9 WHERE scope='failed-poll'");
  expect((await poll(pending.id, "wrong")).status).toBe(404);
  expect(await sql.query("SELECT state FROM tf_v1_login_pending WHERE id=?", [pending.id])).toEqual(
    [{ state: "expired" }],
  );
  const valid = await restart().core.startLogin();
  for (const id of ["another-unknown", valid.id, collected.id]) {
    const response = await poll(id, id === collected.id ? collected.pollSecret : "wrong");
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("1");
    expect(await response.json()).toMatchObject({
      type: "https://takoform.com/v1/problems/rate-limited",
    });
  }
  expect(
    await sql.query("SELECT poll_attempts FROM tf_v1_login_pending WHERE id=?", [valid.id]),
  ).toEqual([{ poll_attempts: 0 }]);
  expect((await poll(valid.id, valid.pollSecret)).status).toBe(202);
  advance(500);
  expect((await poll("unknown-again", "wrong")).status).toBe(404);
  expect(await sql.query("SELECT COUNT(*) AS count FROM tf_v1_login_rate_limits")).toEqual([
    { count: 2 },
  ]);
});

test("starts prune expired challenges in bounded batches and preserve live ones", async () => {
  using db = new Database(":memory:");
  const { sql, restart } = await fixture(db);
  const host = restart();
  const live = await host.core.startLogin();
  await sql.run(
    `WITH RECURSIVE old(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM old WHERE n<65)
     INSERT INTO tf_v1_login_pending (id,user_code,poll_secret_hash,client_name,state,expires_at_ms,created_at)
     SELECT 'old-'||n,'code-'||n,'unused','','pending',?,? FROM old`,
    [windowStart, new Date(windowStart).toISOString()],
  );
  const expiredCount = () =>
    sql.query("SELECT COUNT(*) AS count FROM tf_v1_login_pending WHERE expires_at_ms<=?", [
      windowStart,
    ]);
  await host.core.startLogin();
  expect(await expiredCount()).toEqual([{ count: 1 }]);
  await host.core.startLogin();
  expect(await expiredCount()).toEqual([{ count: 0 }]);
  expect(await host.core.pollLogin(live.id, { pollSecret: live.pollSecret })).toMatchObject({
    status: "pending",
  });
});

test("a retry of the challenge update charges the same failed poll only once", async () => {
  using db = new Database(":memory:");
  const { sql, restart } = await fixture(db);
  const host = restart();
  const challenge = await host.core.startLogin();
  await sql.run("INSERT INTO tf_v1_login_rate_limits VALUES ('failed-poll',?,9)", [windowStart]);
  const now = windowStart + 59_500;
  let charges = 0;
  const result = await host.store.collectApprovedLogin(challenge.id, "wrong", now, async () => {
    charges++;
    // Another failed poll commits after this poll read the challenge. The
    // optimistic retirement update must retry against the changed row.
    if (charges === 1) {
      await sql.run("UPDATE tf_v1_login_pending SET poll_attempts=poll_attempts+1 WHERE id=?", [
        challenge.id,
      ]);
    }
    await recordFailedLoginPoll(sql, now);
  });
  expect(result).toBeNull();
  expect(charges).toBe(1);
  expect(
    await sql.query("SELECT poll_attempts FROM tf_v1_login_pending WHERE id=?", [challenge.id]),
  ).toEqual([{ poll_attempts: 2 }]);
  expect(
    await sql.query("SELECT attempts FROM tf_v1_login_rate_limits WHERE scope='failed-poll'"),
  ).toEqual([{ attempts: 10 }]);
});

test("approval lookup authenticates first and scopes its durable budget to the browser session", async () => {
  using db = new Database(":memory:");
  const { sql, restart } = await fixture(db);
  const host = restart();
  const challenge = await host.core.startLogin();
  const actor: Actor = {
    hostPrincipalId: "user:owner",
    principalId: "owner",
    scopes: [],
    kind: "session",
  };
  const tokens = new Set(["session-one", "session-two"]);
  const accounts = {
    authenticate: async (authorization: string | null) =>
      authorization && tokens.has(authorization.replace(/^Bearer /u, "")) ? actor : null,
    requireOwner: async (_actor: Actor, id: string) => {
      if (id !== "org-owner") throw new Error("not found");
      return { id, name: "Owner organization", ownerPrincipalId: "owner" };
    },
    organizations: async () => [
      { id: "org-owner", name: "Owner organization", ownerPrincipalId: "owner" },
    ],
  } as unknown as NonNullable<Parameters<typeof createTakoformV1LoginApproval>[0]["accounts"]>;
  const approval = createTakoformV1LoginApproval({
    baseUrl,
    cursorKey: new Uint8Array(32).fill(47),
    sql,
    store: host.store,
    core: host.core,
    clock: () => new Date(windowStart + 59_500),
    accounts,
  });
  const lookup = (token: string | null, userCode: string) =>
    approval.fetchOrNull(
      new Request(`${baseUrl}/login/approve?userCode=${userCode}&organizationId=org-owner`, {
        headers: token ? { Cookie: `__Host-takoserver_session=${token}` } : {},
      }),
    );
  const anonymousGet = await lookup(null, challenge.userCode);
  expect(anonymousGet?.status).toBe(401);
  expect(anonymousGet?.headers.get("Cache-Control")).toBe("no-store");
  const anonymousPost = await approval.fetchOrNull(
    new Request(`${baseUrl}/login/approve`, {
      method: "POST",
      headers: { Origin: "https://example.test", "Content-Type": "application/json" },
      body: JSON.stringify({ userCode: challenge.userCode, csrf: "x", decision: "approve" }),
    }),
  );
  expect(anonymousPost?.status).toBe(401);
  for (let attempt = 0; attempt < 12; attempt++)
    expect((await lookup(null, challenge.userCode))?.status).toBe(401);
  for (let attempt = 0; attempt < 10; attempt++)
    expect((await lookup("session-one", "AAAAAAAAAAAA"))?.status).toBe(404);
  expect((await lookup("session-one", "AAAAAAAAAAAA"))?.status).toBe(429);
  expect((await lookup("session-two", challenge.userCode))?.status).toBe(200);
});

test("approval page sets Referrer-Policy: same-origin and accepts Origin: null only on same-origin form POST", async () => {
  using db = new Database(":memory:");
  const { sql, restart } = await fixture(db);
  const host = restart();
  const challenge = await host.core.startLogin({ clientName: "Browser Device" });
  const actor: Actor = {
    hostPrincipalId: "user:owner",
    principalId: "owner",
    scopes: [],
    kind: "session",
  };
  const accounts = {
    authenticate: async (authorization: string | null) =>
      authorization === "Bearer session-browser" ? actor : null,
    requireOwner: async (_actor: Actor, id: string) => {
      if (id !== "org-owner") throw new Error("not found");
      return { id, name: "Owner organization", ownerPrincipalId: "owner" };
    },
    organizations: async () => [
      { id: "org-owner", name: "Owner organization", ownerPrincipalId: "owner" },
    ],
  } as unknown as NonNullable<Parameters<typeof createTakoformV1LoginApproval>[0]["accounts"]>;
  const approval = createTakoformV1LoginApproval({
    baseUrl,
    cursorKey: new Uint8Array(32).fill(47),
    sql,
    store: host.store,
    core: host.core,
    clock: () => new Date(windowStart + 59_500),
    accounts,
  });

  const getPage = await approval.fetchOrNull(
    new Request(
      `${baseUrl}/login/approve?userCode=${challenge.userCode}&organizationId=org-owner`,
      {
        headers: {
          Host: new URL(baseUrl).host,
          Cookie: "__Host-takoserver_session=session-browser",
        },
      },
    ),
  );
  expect(getPage?.status).toBe(200);
  expect(getPage?.headers.get("Referrer-Policy")).toBe("same-origin");
  const html = (await getPage?.text()) ?? "";
  const csrf = /name="csrf" value="([^"]+)"/u.exec(html)?.[1];
  expect(csrf).toBeString();

  const body = new URLSearchParams({
    userCode: challenge.userCode,
    organizationId: "org-owner",
    csrf: csrf ?? "",
    decision: "approve",
  }).toString();

  // Origin: "null" with cross-site, same-site, none, or absent Sec-Fetch-Site MUST be rejected (403)
  for (const extraHeaders of [
    { Origin: "null", "Sec-Fetch-Site": "cross-site" },
    { Origin: "null", "Sec-Fetch-Site": "same-site" },
    { Origin: "null", "Sec-Fetch-Site": "none" },
    { Origin: "null" },
  ] as Record<string, string>[]) {
    const rejected = await approval.fetchOrNull(
      new Request(`${baseUrl}/login/approve`, {
        method: "POST",
        headers: {
          Host: new URL(baseUrl).host,
          Cookie: "__Host-takoserver_session=session-browser",
          "Content-Type": "application/x-www-form-urlencoded",
          ...extraHeaders,
        },
        body,
      }),
    );
    expect(rejected?.status).toBe(403);
    expect(rejected?.headers.get("Referrer-Policy")).toBe("same-origin");
  }

  // Origin: "null" with JSON content-type MUST still be rejected (403) even when Sec-Fetch-Site is same-origin
  const rejectedJson = await approval.fetchOrNull(
    new Request(`${baseUrl}/login/approve`, {
      method: "POST",
      headers: {
        Host: new URL(baseUrl).host,
        Cookie: "__Host-takoserver_session=session-browser",
        Origin: "null",
        "Sec-Fetch-Site": "same-origin",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        userCode: challenge.userCode,
        organizationId: "org-owner",
        csrf,
        decision: "approve",
      }),
    }),
  );
  expect(rejectedJson?.status).toBe(403);

  // Origin: "null" + Sec-Fetch-Site: same-origin + form media + valid CSRF succeeds!
  const approved = await approval.fetchOrNull(
    new Request(`${baseUrl}/login/approve`, {
      method: "POST",
      headers: {
        Host: new URL(baseUrl).host,
        Cookie: "__Host-takoserver_session=session-browser",
        Origin: "null",
        "Sec-Fetch-Site": "same-origin",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body,
    }),
  );
  expect(approved?.status).toBe(200);
  expect(approved?.headers.get("Referrer-Policy")).toBe("same-origin");
  const polled = await host.core.pollLogin(challenge.id, { pollSecret: challenge.pollSecret });
  expect(polled.status).toBe("approved");
});
