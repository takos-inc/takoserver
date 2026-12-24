import { describe, expect, test } from "bun:test";
import { createIdentity, type Identity } from "../src/identity/index.ts";
import { get, put, type Store } from "../src/storage/transaction.ts";
import { memoryStore } from "./memory.ts";

const t0 = new Date("2026-12-12T00:00:00.000Z");
const t1 = new Date("2026-12-12T00:00:01.000Z");
function fixture() {
  const identity = createIdentity(memoryStore(), {
    baseUrl: "https://host.example/api/v1",
    verifyIdentity: async (proof) => {
      if (proof !== "trusted-alice") throw new Error("untrusted");
      return { actor: "alice" };
    },
  });
  return identity;
}
async function setup(identity: Identity, org = "acme") {
  await identity.setOrganization(org, org === "acme" ? "Acme" : "Other");
  await identity.setMembership(org, { actor: "alice", write: true, billing: false });
}
async function login(identity: Identity, org = "acme", at = t0) {
  const start = await identity.startLogin({ clientName: "CLI" }, at);
  await identity.approveLogin(
    { id: start.id, userCode: start.userCode, proof: "trusted-alice", organization: org },
    at,
  );
  const collectedAt = new Date(at.getTime() + 1_000);
  const polled = await identity.pollLogin(
    { id: start.id, pollSecret: start.pollSecret },
    collectedAt,
  );
  if (polled.status !== "approved") throw new Error("not approved");
  return {
    start,
    polled,
    principal: await identity.authenticateBearer(polled.credential.token, collectedAt),
  };
}

describe("direct identity", () => {
  test("explicit organization selection, /me, one-time poll, and recovery", async () => {
    const i = fixture();
    await setup(i);
    await setup(i, "other");
    const first = await login(i, "acme");
    expect(first.polled.session.principal).toBe("acme");
    expect(first.polled.session.label).toBe("Acme");
    expect(await i.me(first.principal, t1)).toEqual({
      principal: "acme",
      label: "Acme",
      actor: "alice",
      sessionId: first.polled.session.id,
    });
    await expect(
      i.pollLogin({ id: first.start.id, pollSecret: first.start.pollSecret }, t1),
    ).rejects.toMatchObject({ status: 404 });
    const second = await login(i, "other");
    expect(second.principal.organization).toBe("other");
    expect((await i.listSessions(first.principal, {}, t1)).items).toHaveLength(1);
    expect((await i.listSessions(second.principal, {}, t1)).items).toHaveLength(1);
    await i.revokeSession(first.principal, first.polled.session.id, t1);
    await expect(i.authenticateBearer(first.polled.credential.token, t1)).rejects.toMatchObject({
      status: 401,
    });
    const recovered = await login(i, "acme");
    expect(recovered.principal.organization).toBe("acme");
  });

  test("untrusted approval, wrong code and secret, denial, and expiry", async () => {
    const i = fixture();
    await setup(i);
    const pending = await i.startLogin({}, t0);
    await expect(
      i.approveLogin(
        {
          id: pending.id,
          userCode: pending.userCode,
          proof: "browser-says-alice",
          organization: "acme",
        },
        t0,
      ),
    ).rejects.toThrow("untrusted");
    await expect(
      i.approveLogin(
        { id: pending.id, userCode: "wrong", proof: "trusted-alice", organization: "acme" },
        t0,
      ),
    ).rejects.toMatchObject({ status: 429 });
    await expect(i.pollLogin({ id: pending.id, pollSecret: "wrong" }, t0)).rejects.toMatchObject({
      status: 404,
    });
    expect((await i.pollLogin({ id: pending.id, pollSecret: pending.pollSecret }, t0)).status).toBe(
      "pending",
    );
    await i.denyLogin({ id: pending.id, userCode: pending.userCode, proof: "trusted-alice" }, t0);
    expect((await i.pollLogin({ id: pending.id, pollSecret: pending.pollSecret }, t0)).status).toBe(
      "denied",
    );
    const expired = await i.startLogin({}, t0);
    expect(
      (
        await i.pollLogin(
          { id: expired.id, pollSecret: expired.pollSecret },
          new Date(t0.getTime() + 900_000),
        )
      ).status,
    ).toBe("expired");
  });

  test("membership removal and rejoin never revive old token", async () => {
    const i = fixture();
    await setup(i);
    const first = await login(i);
    await i.setMembership("acme", null, "alice");
    await expect(i.authenticateBearer(first.polled.credential.token, t1)).rejects.toMatchObject({
      status: 401,
    });
    await i.setMembership("acme", { actor: "alice", write: false, billing: false });
    await expect(i.authenticateBearer(first.polled.credential.token, t1)).rejects.toMatchObject({
      status: 401,
    });
    const second = await login(i);
    expect(second.principal.organization).toBe("acme");
  });

  test("pending approvals remain bound to the membership confirmed in the browser across restart", async () => {
    for (const change of ["none", "rejoined", "removed", "permissions", "legacy"]) {
      const store = memoryStore();
      const open = () =>
        createIdentity(store, {
          baseUrl: "https://host.example/api/v1",
          verifyIdentity: async () => ({ actor: "alice" }),
        });
      const before = open();
      await setup(before);
      const start = await before.startLogin({}, t0);
      await before.approveLogin(
        { id: start.id, userCode: start.userCode, proof: "trusted", organization: "acme" },
        t0,
      );
      if (change === "removed" || change === "rejoined")
        await before.setMembership("acme", null, "alice");
      if (change === "rejoined") await setup(before);
      if (change === "permissions")
        await before.setMembership("acme", { actor: "alice", write: true, billing: true });
      if (change === "legacy")
        await store.transact("__takoserver_login__", function* () {
          const saved = yield* get<Record<string, unknown>>("identity-attempt", start.id);
          if (!saved) throw Error("missing approval");
          const { memberGeneration: _, ...legacy } = saved;
          yield* put("identity-attempt", start.id, legacy);
        });
      const after = open();
      const poll = () => after.pollLogin({ id: start.id, pollSecret: start.pollSecret }, t1);
      const result = await poll();
      if (change === "none") {
        expect(result.status).toBe("approved");
        continue;
      }
      expect(result.status, change).toBe("denied");
      expect(result).not.toHaveProperty("credential");
      await setup(after);
      expect((await poll()).status).toBe("denied");
      const fresh = await login(after, "acme", t1);
      expect(
        (await after.listSessions(fresh.principal, {}, new Date(t1.getTime() + 2000))).items,
      ).toHaveLength(1);
    }
  });

  test("session order and revocation visibility", async () => {
    const i = fixture();
    await setup(i);
    const a = await login(i, "acme", t0);
    const b = await login(i, "acme", new Date(t0.getTime() + 2_000));
    const page = await i.listSessions(a.principal, { limit: 1 }, new Date(t0.getTime() + 3_000));
    expect(page.items.map((s) => s.id)).toEqual([a.polled.session.id]);
    expect(page.next).not.toBeNull();
    const tail = await i.listSessions(
      a.principal,
      { limit: 1, after: page.next ?? undefined },
      new Date(t0.getTime() + 3_000),
    );
    expect(tail.items.map((s) => s.id)).toEqual([b.polled.session.id]);
    await i.revokeSession(a.principal, b.polled.session.id, new Date(t0.getTime() + 3_000));
    expect(
      (await i.listSessions(a.principal, {}, new Date(t0.getTime() + 3_000))).items.map(
        (s) => s.id,
      ),
    ).toEqual([a.polled.session.id]);
  });

  test("retry after session commit reuses one session and one credential", async () => {
    const base = memoryStore();
    let loginTransactions = 0;
    let fail = true;
    const store: Store = {
      transact(organization, run) {
        if (organization === "__takoserver_login__" && ++loginTransactions === 4 && fail) {
          fail = false;
          throw new Error("injected crash before collection");
        }
        return base.transact(organization, run);
      },
    };
    const i = createIdentity(store, {
      baseUrl: "https://host.example/api/v1",
      verifyIdentity: async () => ({ actor: "alice" }),
    });
    await setup(i);
    const start = await i.startLogin({}, t0);
    await i.approveLogin(
      { id: start.id, userCode: start.userCode, proof: "trusted", organization: "acme" },
      t0,
    );
    await expect(i.pollLogin({ id: start.id, pollSecret: start.pollSecret }, t1)).rejects.toThrow(
      "injected crash",
    );
    const replay = await i.pollLogin({ id: start.id, pollSecret: start.pollSecret }, t1);
    expect(replay.status).toBe("approved");
    if (replay.status !== "approved") return;
    const principal = await i.authenticateBearer(replay.credential.token, t1);
    expect((await i.listSessions(principal, {}, t1)).items).toHaveLength(1);
    await expect(
      i.pollLogin({ id: start.id, pollSecret: start.pollSecret }, t1),
    ).rejects.toMatchObject({ status: 404 });
  });

  test("approval after attempt expiry cannot issue a credential", async () => {
    const i = fixture();
    await setup(i);
    const start = await i.startLogin({}, t0);
    const expiredAt = new Date(t0.getTime() + 900_000);
    await expect(
      i.approveLogin(
        { id: start.id, userCode: start.userCode, proof: "trusted-alice", organization: "acme" },
        expiredAt,
      ),
    ).rejects.toMatchObject({ status: 404 });
    expect(
      (await i.pollLogin({ id: start.id, pollSecret: start.pollSecret }, expiredAt)).status,
    ).toBe("expired");
  });

  test("Core authority rechecks session and grants in the organization transaction", async () => {
    const store = memoryStore();
    const i = createIdentity(store, {
      baseUrl: "https://host.example/api/v1",
      verifyIdentity: async () => ({ actor: "alice" }),
    });
    await setup(i);
    const signedIn = await login(i);
    expect(
      await store.transact("acme", function* () {
        return yield* i.authorize(signedIn.principal);
      }),
    ).toEqual({ write: true, billing: false });
    await i.setMembership("acme", { actor: "alice", write: false, billing: true });
    await expect(
      store.transact("acme", function* () {
        return yield* i.authorize(signedIn.principal);
      }),
    ).rejects.toMatchObject({ status: 401 });
    const newLogin = await login(i);
    expect(
      await store.transact("acme", function* () {
        return yield* i.authorize(newLogin.principal);
      }),
    ).toEqual({ write: false, billing: true });
  });
});
