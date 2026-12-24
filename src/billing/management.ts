import { requireManagementRates } from "./approved-rates.ts";
import type { Principal } from "../core/access.ts";
import { canonical, identifier, object } from "../core/json.ts";
import { Problem } from "../core/problem.ts";
import { get, put, type Store, type Transaction } from "../storage/transaction.ts";
import {
  type BillingLedger,
  blocked,
  checkoutState,
  type Meter,
  type Reservation,
} from "./ledger.ts";

export type ManagementMeter = Extract<Meter, "hosted-runner" | "hosted-state">;
export type MachineIdentity = {
  audience: "management-metering";
  principal: Principal;
  sourceId: string;
};
export type ManagementPriceCatalog = {
  currency?: "USD" | "JPY";
  priceVersion: string;
  runnerUnit: string;
  runnerUnitMicros: number;
} & (
  | { stateUnit: string; stateUnitMicros: number }
  | { stateUnit?: never; stateUnitMicros?: never }
);
export type ManagementWork = { workId: string; appId: string; meter: ManagementMeter };
export type ManagementQuote = ManagementWork & {
  id: string;
  organization: string;
  sourceId: string;
  priceVersion: string;
  currency: "USD" | "JPY";
  taxMode: "inclusive";
  maxUnits: number;
  unitMicros: number;
  maximumMicros: number;
  createdAt: string;
  expiresAt: string;
  reservationId: string;
  status: "quoted" | "reserved" | "finalized" | "released";
  finalUnits: number | null;
  settledMicros: number | null;
  absorbedMicros?: number;
};
export type ManagementApiOptions = {
  baseUrl: string;
  store: Store;
  ledger: BillingLedger;
  /** Must verify a dedicated machine credential. Account service tokens are a different audience. */
  verifyMachineCredential: (request: Request) => Promise<MachineIdentity | null>;
  /** Trusted, local price authority. Never derive money from request JSON. */
  priceCatalog: (organization: string) => ManagementPriceCatalog;
  /** Local, read-only Store callback proving source ownership of the app and stable work ID. */
  ownsWork: (identity: MachineIdentity, work: ManagementWork) => Transaction<boolean>;
  /** Local, read-only Store callback proving exact units from trusted telemetry. */
  verifyMeasurement: (
    identity: MachineIdentity,
    work: ManagementWork,
    units: number,
  ) => Transaction<boolean>;
  now?: () => string;
  quoteTtlSeconds?: number;
  newQuoteId?: () => string;
};

const QUOTE = "billing-management-quote";
const WORK = "billing-management-work";
const MAX_BODY_BYTES = 8192;
function fail(status: number, code: string): never {
  throw new Problem(status, code);
}
function validId(value: unknown): asserts value is string {
  if (!identifier(value)) fail(400, "invalid-request");
}
function validInstant(value: string): void {
  const time = Date.parse(value);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== value)
    throw new Error("Invalid server clock");
}
function integer(value: unknown, positive = false): asserts value is number {
  if (!Number.isSafeInteger(value) || typeof value !== "number" || value < (positive ? 1 : 0))
    fail(400, "invalid-request");
}
function priceFor(catalog: ManagementPriceCatalog, meter: ManagementMeter): number {
  if (catalog.currency !== undefined && catalog.currency !== "USD" && catalog.currency !== "JPY")
    fail(422, "invalid-spec");
  validId(catalog.priceVersion);
  integer(catalog.runnerUnitMicros, true);
  if (catalog.stateUnit === undefined && catalog.stateUnitMicros === undefined) {
    if (meter === "hosted-state") fail(409, "billing-conflict");
    return catalog.runnerUnitMicros;
  }
  if (!catalog.stateUnit?.trim()) fail(422, "invalid-spec");
  integer(catalog.stateUnitMicros, true);
  return meter === "hosted-runner" ? catalog.runnerUnitMicros : catalog.stateUnitMicros;
}
function multiply(units: number, unitMicros: number): number {
  const total = BigInt(units) * BigInt(unitMicros);
  if (total > BigInt(Number.MAX_SAFE_INTEGER)) fail(422, "invalid-spec");
  return Number(total);
}
function validWork(value: unknown): ManagementWork & { maxUnits: number } {
  if (!object(value) || Object.keys(value).sort().join(",") !== "appId,maxUnits,meter,workId")
    fail(400, "invalid-request");
  validId(value.appId);
  validId(value.workId);
  if (value.meter !== "hosted-runner" && value.meter !== "hosted-state")
    fail(400, "invalid-request");
  integer(value.maxUnits, true);
  return { appId: value.appId, workId: value.workId, meter: value.meter, maxUnits: value.maxUnits };
}
function validUnits(value: unknown): number {
  if (!object(value) || Object.keys(value).join(",") !== "units") fail(400, "invalid-request");
  integer(value.units);
  return value.units;
}
function quoteShape(q: ManagementQuote): ManagementQuote {
  return structuredClone(q);
}
function matching(a: ManagementQuote, identity: MachineIdentity): boolean {
  return a.organization === identity.principal.organization && a.sourceId === identity.sourceId;
}
function scope(a: ManagementQuote, identity: MachineIdentity): void {
  if (!matching(a, identity)) fail(403, "forbidden");
}
function* owned(
  options: ManagementApiOptions,
  identity: MachineIdentity,
  work: ManagementWork,
): Transaction<void> {
  if (!(yield* options.ownsWork(identity, work))) fail(403, "forbidden");
}
function* loaded(
  options: ManagementApiOptions,
  identity: MachineIdentity,
  id: string,
): Transaction<ManagementQuote> {
  const q = yield* get<ManagementQuote>(QUOTE, id);
  if (!q) fail(404, "not-found");
  scope(q, identity);
  yield* owned(options, identity, q);
  return q;
}
function reservationMatches(q: ManagementQuote, r: Reservation): void {
  if (
    r.id !== q.reservationId ||
    r.service !== "management" ||
    r.meter !== q.meter ||
    r.appId !== q.appId ||
    r.priceVersion !== q.priceVersion ||
    r.reservedMicros !== q.maximumMicros
  )
    fail(409, "billing-conflict");
}
function* quote(
  options: ManagementApiOptions,
  identity: MachineIdentity,
  input: ManagementWork & { maxUnits: number },
  now: string,
): Transaction<ManagementQuote> {
  yield* options.ledger.authorizeTransaction(identity.principal, identity.principal.organization);
  yield* owned(options, identity, input);
  const existingId = yield* get<string>(WORK, input.workId);
  if (existingId) {
    const prior = yield* loaded(options, identity, existingId);
    if (
      canonical({
        appId: prior.appId,
        workId: prior.workId,
        meter: prior.meter,
        maxUnits: prior.maxUnits,
      }) !== canonical(input)
    )
      fail(409, "billing-conflict");
    return prior;
  }
  const catalog = options.priceCatalog(identity.principal.organization);
  const unitMicros = priceFor(catalog, input.meter);
  const current = yield* checkoutState(now);
  if (
    !current.consent ||
    !current.active.management ||
    current.consent.priceVersion !== catalog.priceVersion ||
    current.consent.currency !== (catalog.currency ?? "USD") ||
    (yield* blocked())
  )
    fail(409, "billing-conflict");
  yield* requireManagementRates(identity.principal.organization, catalog);
  const maximumMicros = multiply(input.maxUnits, unitMicros);
  const ttl = options.quoteTtlSeconds ?? 300;
  if (!Number.isSafeInteger(ttl) || ttl < 1 || ttl > 3600) throw new Error("Invalid quote TTL");
  const expiry = Date.parse(now) + ttl * 1000;
  if (!Number.isSafeInteger(expiry) || expiry > Date.parse("9999-12-31T23:59:59.999Z"))
    fail(422, "invalid-spec");
  const expiresAt = new Date(expiry).toISOString();
  const id = options.newQuoteId?.() ?? `mgq_${crypto.randomUUID()}`;
  validId(id);
  if (yield* get(QUOTE, id)) throw new Error("Management quote ID collision");
  const q: ManagementQuote = {
    ...input,
    id,
    organization: identity.principal.organization,
    sourceId: identity.sourceId,
    priceVersion: catalog.priceVersion,
    currency: catalog.currency ?? "USD",
    taxMode: "inclusive",
    unitMicros,
    maximumMicros,
    createdAt: now,
    expiresAt,
    reservationId: `mgr_${id}`,
    status: "quoted",
    finalUnits: null,
    settledMicros: null,
  };
  validId(q.reservationId);
  yield* put(QUOTE, id, q);
  yield* put(WORK, input.workId, id);
  return q;
}
function* reserve(
  options: ManagementApiOptions,
  identity: MachineIdentity,
  id: string,
  now: string,
): Transaction<ManagementQuote> {
  yield* options.ledger.authorizeTransaction(identity.principal, identity.principal.organization);
  const q = yield* loaded(options, identity, id);
  if (q.status === "reserved") return q;
  if (q.status !== "quoted" || now >= q.expiresAt) fail(409, "billing-conflict");
  const catalog = options.priceCatalog(identity.principal.organization);
  const current = yield* checkoutState(now);
  if (
    !current.consent ||
    !current.active.management ||
    current.consent.priceVersion !== q.priceVersion ||
    current.consent.currency !== q.currency ||
    catalog.priceVersion !== q.priceVersion ||
    (catalog.currency ?? "USD") !== q.currency ||
    priceFor(catalog, q.meter) !== q.unitMicros
  )
    fail(409, "billing-conflict");
  yield* requireManagementRates(identity.principal.organization, catalog);
  const r = yield* options.ledger.reserveTransaction(
    identity.principal,
    identity.principal.organization,
    {
      id: q.reservationId,
      service: "management",
      meter: q.meter,
      appId: q.appId,
      at: now,
      priceVersion: q.priceVersion,
      amountMicros: q.maximumMicros,
    },
  );
  reservationMatches(q, r);
  q.status = "reserved";
  yield* put(QUOTE, id, q);
  return q;
}
function* finalize(
  options: ManagementApiOptions,
  identity: MachineIdentity,
  id: string,
  units: number,
  now: string,
): Transaction<ManagementQuote> {
  yield* options.ledger.authorizeTransaction(identity.principal, identity.principal.organization);
  const q = yield* loaded(options, identity, id);
  if (q.status === "finalized") {
    if (q.finalUnits !== units) fail(409, "billing-conflict");
    return q;
  }
  if (q.status !== "reserved") fail(409, "billing-conflict");
  if (!(yield* options.verifyMeasurement(identity, q, units))) fail(403, "forbidden");
  const existing = yield* get<Reservation>("billing-reservation", q.reservationId);
  if (existing?.status !== "reserved") fail(409, "billing-conflict");
  reservationMatches(q, existing);
  const measured = multiply(units, q.unitMicros);
  const expectedSettled = Math.min(measured, q.maximumMicros);
  const expectedAbsorbed = measured - expectedSettled;
  const r = yield* options.ledger.settleTransaction(
    identity.principal,
    identity.principal.organization,
    q.reservationId,
    measured,
    now,
  );
  reservationMatches(q, r);
  if (r.settledMicros !== expectedSettled || r.absorbedMicros !== expectedAbsorbed)
    fail(409, "billing-conflict");
  q.status = "finalized";
  q.finalUnits = units;
  q.settledMicros = r.settledMicros;
  q.absorbedMicros = r.absorbedMicros;
  yield* put(QUOTE, id, q);
  return q;
}
function* release(
  options: ManagementApiOptions,
  identity: MachineIdentity,
  id: string,
): Transaction<ManagementQuote> {
  yield* options.ledger.authorizeTransaction(identity.principal, identity.principal.organization);
  const q = yield* loaded(options, identity, id);
  if (q.status === "released") return q;
  if (q.status !== "reserved") fail(409, "billing-conflict");
  const existing = yield* get<Reservation>("billing-reservation", q.reservationId);
  if (existing?.status !== "reserved") fail(409, "billing-conflict");
  reservationMatches(q, existing);
  const r = yield* options.ledger.releaseTransaction(
    identity.principal,
    identity.principal.organization,
    q.reservationId,
  );
  reservationMatches(q, r);
  q.status = "released";
  yield* put(QUOTE, id, q);
  return q;
}

function result(status: number, value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}
function errorResponse(error: unknown): Response {
  const status = error instanceof Problem ? error.status : 500;
  const code = error instanceof Problem ? error.code : "internal-error";
  return result(status, {
    type: `https://takoform.com/v1/problems/${code}`,
    status,
    title: status >= 500 ? "Internal server error" : code,
  });
}
async function jsonBody(request: Request): Promise<unknown> {
  if (request.headers.get("Content-Type")?.toLowerCase() !== "application/json")
    fail(415, "unsupported-media-type");
  const declared = Number(request.headers.get("Content-Length"));
  if (
    request.headers.has("Content-Length") &&
    (!Number.isSafeInteger(declared) || declared > MAX_BODY_BYTES)
  )
    fail(400, "invalid-request");
  if (!request.body) fail(400, "invalid-request");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.length;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel();
        fail(400, "invalid-request");
      }
      chunks.push(part.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  if (
    bytes.length > MAX_BODY_BYTES ||
    bytes.length === 0 ||
    (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)
  )
    fail(400, "invalid-request");
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
  } catch {
    return fail(400, "invalid-request");
  }
}

// Fetch implementations can represent a zero-byte POST as either null or an
// empty stream. Reject a declared payload or the very first actual byte.
async function requireEmptyBody(request: Request) {
  const length = request.headers.get("content-length");
  if ((length !== null && length !== "0") || request.headers.has("content-encoding"))
    fail(400, "invalid-request");
  if (!request.body) return;
  const reader = request.body.getReader();
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) return;
      if (part.value.byteLength !== 0) {
        await reader.cancel();
        fail(400, "invalid-request");
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/** Mount only on a server-to-server route. Never reuse the public Account authentication callback. */
export function createManagementApi(
  options: ManagementApiOptions,
): (request: Request) => Promise<Response> {
  const base = new URL(options.baseUrl);
  const root = base.pathname.replace(/\/$/, "");
  if (
    (base.protocol !== "https:" &&
      !(
        base.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(base.hostname)
      )) ||
    base.search ||
    base.hash ||
    base.username ||
    base.password
  )
    throw new Error("Invalid base URL");
  const clock = options.now ?? (() => new Date().toISOString());
  return async (request) => {
    try {
      const url = new URL(request.url);
      if (
        url.origin !== base.origin ||
        url.search ||
        url.hash ||
        request.headers.has("Cookie") ||
        request.headers.has("Origin") ||
        request.headers.get("Authorization")?.startsWith("Bearer ") !== true
      )
        fail(403, "forbidden");
      const path = url.pathname;
      const quotePath = `${root}/management/metering/quotes`;
      const parts = path.startsWith(`${quotePath}/`)
        ? path.slice(quotePath.length + 1).split("/")
        : [];
      const target =
        parts.length === 2 &&
        identifier(parts[0]) &&
        ["reserve", "finalize", "release"].includes(parts[1] ?? "");
      if (request.method !== "POST" || (path !== quotePath && !target)) fail(404, "not-found");
      const identity = await options.verifyMachineCredential(request);
      if (
        identity?.audience !== "management-metering" ||
        !identifier(identity.sourceId) ||
        !identifier(identity.principal.organization)
      )
        fail(403, "forbidden");
      const organization = identity.principal.organization;
      const now = clock();
      validInstant(now);
      if (path === quotePath) {
        const input = validWork(await jsonBody(request));
        const q = await options.store.transact(organization, () =>
          quote(options, identity, input, now),
        );
        return result(201, quoteShape(q));
      }
      const id = parts[0] ?? "";
      const action = parts[1];
      if (action === "finalize") {
        const units = validUnits(await jsonBody(request));
        const q = await options.store.transact(organization, () =>
          finalize(options, identity, id, units, now),
        );
        return result(200, quoteShape(q));
      }
      await requireEmptyBody(request);
      const q = await options.store.transact(organization, () =>
        action === "reserve" ? reserve(options, identity, id, now) : release(options, identity, id),
      );
      return result(200, quoteShape(q));
    } catch (error) {
      return errorResponse(error);
    }
  };
}
