import type { Authorize, Grants, Principal } from "../core/access.ts";
import { invalid, notFound, Problem } from "../core/problem.ts";
import { get, put, type Store, scan, type Transaction } from "../storage/transaction.ts";

// Attempts have one coordinator shard. Sessions and membership are owned by
// their organization; no two Store transactions are assumed atomic together.
const LOGIN = "__takoserver_login__";
const ATTEMPT = "identity-attempt";
const SESSION = "identity-session";
const ORDER = "identity-session-order";
const MEMBER = "identity-member";
const ORG = "identity-org";
type Attempt = {
  id: string;
  clientName: string | null;
  codeHash: string;
  secretHash: string;
  nonce: string;
  sessionId: string;
  expiresAt: string;
  status: "pending" | "approved" | "denied" | "expired" | "collected";
  organization: string | null;
  actor: string | null;
  memberGeneration?: number;
  badCodes: number;
  badPolls: number;
};
type StoredSession = {
  id: string;
  organization: string;
  actor: string;
  memberGeneration: number;
  clientName: string | null;
  tokenHash: string;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string;
  revokedAt: string | null;
};
export type Membership = { actor: string; write: boolean; billing: boolean };
type StoredMember = Membership & { active: boolean; generation: number };
export type TrustedIdentity = { actor: string };
export type Session = {
  id: string;
  principal: string;
  label: string | null;
  actor: string;
  clientName: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string;
  current: boolean;
};
export type LoginPending = {
  id: string;
  status: "pending";
  verificationUrl: string;
  userCode: string;
  pollSecret: string;
  expiresAt: string;
  pollIntervalSeconds: number;
};
export type LoginApproved = {
  id: string;
  status: "approved";
  session: Session;
  credential: { scheme: "Bearer"; token: string };
};
export type PollResult =
  | { id: string; status: "pending"; expiresAt: string }
  | { id: string; status: "denied" | "expired" }
  | LoginApproved;
export type IdentityOptions = {
  baseUrl: string;
  verifyIdentity: (proof: unknown) => Promise<TrustedIdentity>;
  loginLifetimeMs?: number;
  sessionLifetimeMs?: number;
  pollIntervalSeconds?: number;
  clock?: () => number;
};

function badAuth(): never {
  throw new Problem(401, "unauthenticated");
}
function forbidden(): never {
  throw new Problem(403, "forbidden");
}
function rateLimited(): never {
  throw new Problem(429, "rate-limited");
}
function validId(v: unknown): v is string {
  return typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(v);
}
function instant(date: Date): string {
  if (!Number.isFinite(date.getTime())) return invalid();
  return date.toISOString();
}
function base64url(bytes: Uint8Array): string {
  let raw = "";
  for (const b of bytes) raw += String.fromCharCode(b);
  return btoa(raw).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function random(bytes: number): string {
  return base64url(crypto.getRandomValues(new Uint8Array(bytes)));
}
function randomId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}
function enc(value: string): string {
  return base64url(new TextEncoder().encode(value));
}
function dec(value: string): string | null {
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
    const raw = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
    const bytes = Uint8Array.from(raw, (c) => c.charCodeAt(0));
    return base64url(bytes) === value
      ? new TextDecoder("utf-8", { fatal: true }).decode(bytes)
      : null;
  } catch {
    return null;
  }
}
async function hash(value: string): Promise<string> {
  return Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
}
function same(a: string, b: string): boolean {
  let x = a.length ^ b.length;
  for (let i = 0; i < 64; i++) x |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return x === 0;
}
function active(s: StoredSession, now: string): boolean {
  return s.revokedAt === null && s.expiresAt > now;
}
function display(s: StoredSession, label: string | null, current: string | null): Session {
  return {
    id: s.id,
    principal: s.organization,
    label,
    actor: s.actor,
    clientName: s.clientName,
    createdAt: s.createdAt,
    lastUsedAt: s.lastUsedAt,
    expiresAt: s.expiresAt,
    current: s.id === current,
  };
}
function* authority(p: Principal, now: string): Transaction<Grants> {
  const member = yield* get<StoredMember>(MEMBER, enc(p.actor));
  if (!member?.active) return p.sessionId === null ? forbidden() : badAuth();
  if (p.sessionId !== null) {
    const session = yield* get<StoredSession>(SESSION, p.sessionId);
    if (
      !session ||
      session.actor !== p.actor ||
      session.organization !== p.organization ||
      session.memberGeneration !== member.generation ||
      !active(session, now)
    )
      return badAuth();
  }
  return { write: member.write, billing: member.billing };
}

export function createIdentity(store: Store, options: IdentityOptions) {
  const base = new URL(options.baseUrl);
  if (
    base.protocol !== "https:" &&
    !(base.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname))
  )
    throw new TypeError("Invalid login base URL");
  const clock = options.clock ?? Date.now;
  const currentNow = () => new Date(clock());
  const loginMs = options.loginLifetimeMs ?? 900_000;
  const sessionMs = options.sessionLifetimeMs ?? 30 * 86_400_000;
  const interval = options.pollIntervalSeconds ?? 5;
  if (![loginMs, sessionMs, interval].every((x) => Number.isSafeInteger(x) && x > 0))
    throw new TypeError("Invalid identity lifetime");
  async function setOrganization(organization: string, label: string | null): Promise<void> {
    if (
      !validId(organization) ||
      organization === LOGIN ||
      (label !== null && typeof label !== "string")
    )
      return invalid();
    await store.transact(organization, function* () {
      yield* put(ORG, "label", label);
    });
  }
  async function setMembership(
    organization: string,
    membership: Membership | null,
    actor?: string,
  ): Promise<void> {
    const subject = membership?.actor ?? actor;
    if (!validId(organization) || organization === LOGIN || !validId(subject)) return invalid();
    await store.transact(organization, function* () {
      const previous = yield* get<StoredMember>(MEMBER, enc(subject));
      const generation = (previous?.generation ?? 0) + 1;
      if (!Number.isSafeInteger(generation) || generation < 1) return invalid();
      if (membership) {
        if (typeof membership.write !== "boolean" || typeof membership.billing !== "boolean")
          return invalid();
        yield* put(MEMBER, enc(subject), { ...membership, active: true, generation });
      } else
        yield* put(MEMBER, enc(subject), {
          actor: subject,
          write: false,
          billing: false,
          active: false,
          generation,
        });
    });
  }
  async function startLogin(
    input: { clientName?: string } = {},
    now = currentNow(),
  ): Promise<LoginPending> {
    instant(now);
    if (
      input.clientName !== undefined &&
      (typeof input.clientName !== "string" ||
        !input.clientName.isWellFormed() ||
        input.clientName.length === 0 ||
        [...input.clientName].length > 128)
    )
      return invalid();
    const id = randomId(),
      pollSecret = random(32),
      userCode = random(9).toUpperCase();
    const expiresAt = new Date(now.getTime() + loginMs).toISOString();
    const attempt: Attempt = {
      id,
      clientName: input.clientName ?? null,
      codeHash: await hash(userCode),
      secretHash: await hash(pollSecret),
      nonce: random(32),
      sessionId: randomId(),
      expiresAt,
      status: "pending",
      organization: null,
      actor: null,
      badCodes: 0,
      badPolls: 0,
    };
    await store.transact(LOGIN, function* () {
      yield* put(ATTEMPT, id, attempt);
    });
    const verificationUrl = new URL(
      `login/verify/${id}`,
      `${options.baseUrl.replace(/\/$/, "")}/`,
    ).toString();
    return {
      id,
      status: "pending",
      verificationUrl,
      userCode,
      pollSecret,
      expiresAt,
      pollIntervalSeconds: interval,
    };
  }
  async function describeLogin(
    id: string,
    now = currentNow(),
  ): Promise<{ clientName: string | null; expiresAt: string } | null> {
    const time = instant(now);
    if (!validId(id)) return null;
    return store.transact(LOGIN, function* () {
      const attempt = yield* get<Attempt>(ATTEMPT, id);
      if (attempt?.status !== "pending" || attempt.expiresAt <= time) return null;
      return { clientName: attempt.clientName, expiresAt: attempt.expiresAt };
    });
  }
  async function decide(
    input: { id: string; userCode: string; proof: unknown; organization?: string },
    decision: "approved" | "denied",
    now = currentNow(),
  ): Promise<void> {
    const time = instant(now);
    if (!validId(input.id) || typeof input.userCode !== "string") return invalid();
    const codeHash = await hash(input.userCode);
    // The adapter authenticates proof server-side. No caller-supplied actor is trusted.
    const trusted = await options.verifyIdentity(input.proof);
    if (!validId(trusted.actor)) return badAuth();
    let memberGeneration: number | undefined;
    if (decision === "approved") {
      if (!validId(input.organization) || input.organization === LOGIN) return invalid();
      memberGeneration = await store.transact(input.organization, function* () {
        const member = yield* get<StoredMember>(MEMBER, enc(trusted.actor));
        if (!member?.active || !Number.isSafeInteger(member.generation) || member.generation < 1)
          return forbidden();
        return member.generation;
      });
    }
    const outcome = await store.transact(LOGIN, function* () {
      const a = yield* get<Attempt>(ATTEMPT, input.id);
      if (a?.status !== "pending") return notFound();
      if (time >= a.expiresAt) {
        a.status = "expired";
        yield* put(ATTEMPT, a.id, a);
        return "not-found";
      }
      if (!same(a.codeHash, codeHash)) {
        a.badCodes++;
        if (a.badCodes >= 5) a.status = "denied";
        yield* put(ATTEMPT, a.id, a);
        return "rate-limited";
      }
      a.status = decision;
      if (memberGeneration !== undefined) a.memberGeneration = memberGeneration;
      a.actor = trusted.actor;
      a.organization = decision === "approved" ? (input.organization ?? null) : null;
      yield* put(ATTEMPT, a.id, a);
      return "ok";
    });
    if (outcome === "not-found") return notFound();
    if (outcome === "rate-limited") return rateLimited();
  }
  async function pollLogin(
    input: { id: string; pollSecret: string },
    now = currentNow(),
  ): Promise<PollResult> {
    const time = instant(now);
    if (!validId(input.id) || typeof input.pollSecret !== "string") return invalid();
    const secretHash = await hash(input.pollSecret);
    const polled = await store.transact(LOGIN, function* () {
      const row = yield* get<Attempt>(ATTEMPT, input.id);
      if (!row || row.status === "collected") return notFound();
      if (!same(row.secretHash, secretHash)) {
        row.badPolls++;
        if (row.badPolls >= 5) row.status = "denied";
        yield* put(ATTEMPT, row.id, row);
        return row.badPolls >= 5
          ? { outcome: "rate-limited" as const }
          : { outcome: "not-found" as const };
      }
      if (time >= row.expiresAt && row.status !== "expired") {
        row.status = "expired";
        yield* put(ATTEMPT, row.id, row);
      }
      return { outcome: "ok", row } as const;
    });
    if (polled.outcome === "not-found") return notFound();
    if (polled.outcome === "rate-limited") return rateLimited();
    const a = polled.row;
    if (a.status === "pending") return { id: a.id, status: "pending", expiresAt: a.expiresAt };
    if (a.status === "denied" || a.status === "expired") return { id: a.id, status: a.status };
    if (a.status !== "approved" || !a.organization || !a.actor) return notFound();
    const token = `tsn1.${enc(a.organization)}.${a.sessionId}.${await hash(`takoserver-next-session-v1:${input.pollSecret}:${a.nonce}`)}`;
    const tokenHash = await hash(token),
      org = a.organization,
      actor = a.actor;
    // Persist the session first. If the process dies here, a retry produces the
    // same token and session ID; no second credential or Principal is minted.
    const session = await store.transact(org, function* () {
      const member = yield* get<StoredMember>(MEMBER, enc(actor));
      // A removed and re-added member must approve again, even with the
      // same roles. An older attempt without a recorded generation is stale.
      if (
        !member?.active ||
        a.memberGeneration === undefined ||
        member.generation !== a.memberGeneration
      )
        return null;
      const old = yield* get<StoredSession>(SESSION, a.sessionId);
      if (old) {
        if (
          old.actor !== actor ||
          old.memberGeneration !== member.generation ||
          !same(old.tokenHash, tokenHash) ||
          !active(old, time)
        )
          return badAuth();
        return old;
      }
      const fresh: StoredSession = {
        id: a.sessionId,
        organization: org,
        actor,
        memberGeneration: member.generation,
        clientName: a.clientName,
        tokenHash,
        createdAt: time,
        lastUsedAt: null,
        expiresAt: new Date(now.getTime() + sessionMs).toISOString(),
        revokedAt: null,
      };
      yield* put(SESSION, fresh.id, fresh);
      yield* put(ORDER, `${fresh.createdAt}:${fresh.id}`, fresh.id);
      return fresh;
    });
    const delivery =
      session &&
      (await store.transact(org, function* () {
        const member = yield* get<StoredMember>(MEMBER, enc(actor));
        if (!member?.active || member.generation !== a.memberGeneration) return null;
        const current = yield* get<StoredSession>(SESSION, a.sessionId);
        if (
          !current ||
          !active(current, time) ||
          current.memberGeneration !== member.generation ||
          current.actor !== actor ||
          !same(current.tokenHash, tokenHash)
        )
          return null;
        return { label: yield* get<string | null>(ORG, "label") };
      }));
    // The collected transition is the one-time delivery fence. A crash after
    // this commit can lose the response; the user can start a fresh login.
    await store.transact(LOGIN, function* () {
      const current = yield* get<Attempt>(ATTEMPT, input.id);
      if (
        current?.status !== "approved" ||
        current.memberGeneration !== a.memberGeneration ||
        current.organization !== org ||
        current.actor !== actor ||
        current.sessionId !== a.sessionId ||
        time >= current.expiresAt ||
        !same(current.secretHash, secretHash)
      )
        return notFound();
      current.status = delivery ? "collected" : "denied";
      yield* put(ATTEMPT, current.id, current);
    });
    if (!session || !delivery) return { id: a.id, status: "denied" };
    return {
      id: a.id,
      status: "approved",
      session: display(session, delivery.label, session.id),
      credential: { scheme: "Bearer", token },
    };
  }
  async function authenticateBearer(token: string, now = currentNow()): Promise<Principal> {
    const time = instant(now);
    const match = /^tsn1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([a-f0-9]{64})$/.exec(token);
    if (!match) return badAuth();
    const org = dec(match[1] ?? ""),
      id = match[2];
    if (!validId(org) || org === LOGIN || !id) return badAuth();
    const tokenHash = await hash(token);
    return store.transact(org, function* () {
      const s = yield* get<StoredSession>(SESSION, id);
      if (!s || s.organization !== org || !same(s.tokenHash, tokenHash) || !active(s, time))
        return badAuth();
      const member = yield* get<StoredMember>(MEMBER, enc(s.actor));
      if (!member?.active || member.generation !== s.memberGeneration) return badAuth();
      s.lastUsedAt = time;
      yield* put(SESSION, s.id, s);
      return { organization: org, actor: s.actor, sessionId: id };
    });
  }
  const authorize: Authorize = (principal) => authority(principal, instant(currentNow()));
  async function me(principal: Principal, now = currentNow()) {
    const time = instant(now);
    return store.transact(principal.organization, function* () {
      yield* authority(principal, time);
      const label = yield* get<string | null>(ORG, "label");
      return {
        principal: principal.organization,
        label,
        actor: principal.actor,
        sessionId: principal.sessionId,
      };
    });
  }
  async function listSessions(
    principal: Principal,
    input: { after?: string; limit?: number } = {},
    now = currentNow(),
  ): Promise<{ items: Session[]; next: string | null }> {
    const time = instant(now),
      limit = input.limit ?? 50;
    if (principal.sessionId === null) return forbidden();
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 100 ||
      (input.after !== undefined && (typeof input.after !== "string" || input.after.length > 200))
    )
      return invalid();
    return store.transact(principal.organization, function* () {
      yield* authority(principal, time);
      const label = yield* get<string | null>(ORG, "label");
      const member = yield* get<StoredMember>(MEMBER, enc(principal.actor));
      const items: Session[] = [];
      let cursor = input.after ?? null,
        next: string | null = null;
      while (true) {
        const rows = yield* scan<string>(ORDER, "", cursor, 256);
        if (rows.length === 0) break;
        for (const row of rows) {
          const s = yield* get<StoredSession>(SESSION, row.value);
          if (
            s &&
            s.actor === principal.actor &&
            s.memberGeneration === member?.generation &&
            active(s, time)
          ) {
            if (items.length === limit) {
              next = cursor;
              break;
            }
            items.push(display(s, label, principal.sessionId));
          }
          cursor = row.key;
        }
        if (next || rows.length < 256) break;
      }
      return { items, next };
    });
  }
  async function revokeSession(
    principal: Principal,
    id: string,
    now = currentNow(),
  ): Promise<{ revoked: true }> {
    const time = instant(now);
    if (principal.sessionId === null) return forbidden();
    if (!validId(id)) return invalid();
    return store.transact(principal.organization, function* () {
      yield* authority(principal, time);
      const s = yield* get<StoredSession>(SESSION, id);
      const member = yield* get<StoredMember>(MEMBER, enc(principal.actor));
      if (
        !s ||
        s.actor !== principal.actor ||
        s.memberGeneration !== member?.generation ||
        !active(s, time)
      )
        return notFound();
      s.revokedAt = time;
      yield* put(SESSION, id, s);
      return { revoked: true as const };
    });
  }
  return {
    setOrganization,
    setMembership,
    startLogin,
    describeLogin,
    approveLogin: (
      input: { id: string; userCode: string; proof: unknown; organization: string },
      now?: Date,
    ) => decide(input, "approved", now),
    denyLogin: (input: { id: string; userCode: string; proof: unknown }, now?: Date) =>
      decide(input, "denied", now),
    pollLogin,
    authenticateBearer,
    authorize,
    me,
    listSessions,
    revokeSession,
  };
}
export type Identity = ReturnType<typeof createIdentity>;
