import { identifier } from "./json.ts";
import { Problem } from "./problem.ts";
import { get, put, remove, type Store, type Transaction } from "../storage/transaction.ts";

/**
 * Trusted control-plane callers route a normalized domain to one named DO
 * (control-domain:<hostname>) and a supply pool to one named DO
 * (control-capacity:<pool>). PostgreSQL uses the same owner string as its
 * transaction lock key. Only the scarce cross-organization decision lives
 * here; each organization store remains authoritative for operation acceptance.
 */
export interface ReservationOwner {
  organization: string;
  operationId: string;
  generation: number;
}
export type ReservationState = "provisional" | "pinned" | "confirmed" | "released";
export interface DomainReservation {
  id: string;
  hostname: string;
  owner: ReservationOwner;
  state: ReservationState;
}
export interface CapacityReservation {
  id: string;
  pool: string;
  owner: ReservationOwner;
  units: number;
  state: ReservationState;
}
export type ReleaseEvidence =
  | { kind: "not-accepted"; organization: string; operationId: string; generation: number }
  | { kind: "fenced-retired"; organization: string; operationId: string; generation: number };
// Each mutation runs at the single hostname owner. Remote deployments send
// just these typed parameters, never a caller-supplied transaction closure.
export interface DomainReservationAuthority {
  reserve(hostname: string, id: string, owner: ReservationOwner): Promise<DomainReservation>;
  pin(hostname: string, id: string, owner: ReservationOwner): Promise<DomainReservation>;
  confirm(hostname: string, id: string, owner: ReservationOwner): Promise<DomainReservation>;
  release(
    hostname: string,
    id: string,
    owner: ReservationOwner,
    evidence: ReleaseEvidence,
  ): Promise<DomainReservation>;
}
export type DomainReservations = Store | DomainReservationAuthority;
export interface CapacityPool {
  limit: number;
  reserved: number;
}

const DOMAIN = "global-domain";
const DOMAIN_RECEIPT = "global-domain-request";
const CAPACITY = "global-capacity";
const CAPACITY_RECEIPT = "global-capacity-request";
const POOL = "global-capacity-pool";

function problem(status: number, code: string): never {
  throw new Problem(status, code);
}
function validRequestId(value: string): void {
  if (!/^[A-Za-z0-9._:-]{16,128}$/.test(value)) problem(400, "invalid-request");
}
function validateOwner(owner: ReservationOwner): void {
  if (
    !identifier(owner.organization) ||
    !identifier(owner.operationId) ||
    !Number.isSafeInteger(owner.generation) ||
    owner.generation < 1 ||
    owner.generation > 999999999999999
  ) {
    problem(400, "invalid-request");
  }
}
function validateEvidence(evidence: ReleaseEvidence): void {
  if (evidence.kind !== "not-accepted" && evidence.kind !== "fenced-retired")
    problem(400, "invalid-request");
  validateOwner(evidence);
}
function ownerKey(owner: ReservationOwner): string {
  return `${owner.organization}\u0000${owner.operationId}\u0000${owner.generation}`;
}
function sameOwner(a: ReservationOwner, b: ReservationOwner): boolean {
  return ownerKey(a) === ownerKey(b);
}
function assertOwner(reservation: { owner: ReservationOwner }, owner: ReservationOwner): void {
  if (!sameOwner(reservation.owner, owner)) problem(409, "idempotency-conflict");
}
function domainOwner(host: string): string {
  return `control-domain:${host}`;
}
function capacityOwner(pool: string): string {
  return `control-capacity:${pool}`;
}
function requestKey(id: string): string {
  return `request:${id}`;
}
function validatePool(pool: string): void {
  if (!identifier(pool)) problem(400, "invalid-request");
}

/** Apply WorkerCustomDomain 1.0.0 ASCII DNS-name normalization rules. */
export function normalizeHostname(input: string): string {
  if (typeof input !== "string" || !input || Array.from(input).some((c) => c.charCodeAt(0) > 127))
    problem(422, "invalid-spec");
  const hostname = (input.endsWith(".") ? input.slice(0, -1) : input).toLowerCase();
  const labels = hostname.split(".");
  if (
    hostname.length > 253 ||
    labels.length < 2 ||
    /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname) ||
    !labels.every(
      (label) =>
        label.length >= 1 && label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label),
    )
  )
    problem(422, "invalid-spec");
  return hostname;
}

export async function reserveDomain(
  store: DomainReservations,
  input: string,
  requestId: string,
  owner: ReservationOwner,
) {
  const hostname = normalizeHostname(input);
  validRequestId(requestId);
  validateOwner(owner);
  if (!("transact" in store)) return store.reserve(hostname, requestId, owner);
  return store.transact(domainOwner(hostname), () => reserveDomainTx(hostname, requestId, owner));
}
function* reserveDomainTx(
  hostname: string,
  requestId: string,
  owner: ReservationOwner,
): Transaction<DomainReservation> {
  const prior = yield* get<DomainReservation>(DOMAIN_RECEIPT, requestKey(requestId));
  if (prior) {
    if (prior.hostname !== hostname || !sameOwner(prior.owner, owner))
      problem(409, "idempotency-conflict");
    return prior;
  }
  if (yield* get(DOMAIN, `hostname:${hostname}`)) problem(409, "dependency-conflict");
  const row: DomainReservation = { id: requestId, hostname, owner, state: "provisional" };
  yield* put(DOMAIN, `hostname:${hostname}`, row);
  yield* put(DOMAIN_RECEIPT, requestKey(requestId), row);
  return row;
}

export function pinDomain(
  store: DomainReservations,
  input: string,
  id: string,
  owner: ReservationOwner,
) {
  return transitionDomain(store, input, id, owner, "pin");
}
export function confirmDomain(
  store: DomainReservations,
  input: string,
  id: string,
  owner: ReservationOwner,
) {
  return transitionDomain(store, input, id, owner, "confirm");
}
function transitionDomain(
  store: DomainReservations,
  input: string,
  id: string,
  owner: ReservationOwner,
  action: "pin" | "confirm",
) {
  const hostname = normalizeHostname(input);
  validRequestId(id);
  validateOwner(owner);
  if (!("transact" in store)) return store[action](hostname, id, owner);
  return store.transact(domainOwner(hostname), () =>
    transitionDomainTx(hostname, id, owner, action),
  );
}
function* transitionDomainTx(
  hostname: string,
  id: string,
  owner: ReservationOwner,
  action: "pin" | "confirm",
): Transaction<DomainReservation> {
  const row = yield* get<DomainReservation>(DOMAIN_RECEIPT, requestKey(id));
  if (!row || row.hostname !== hostname) problem(404, "not-found");
  assertOwner(row, owner);
  if (row.state === "released") problem(409, "dependency-conflict");
  const current = yield* get<DomainReservation>(DOMAIN, `hostname:${hostname}`);
  if (!current || current.id !== id || !sameOwner(current.owner, owner))
    problem(409, "dependency-conflict");
  if (action === "confirm" && row.state === "provisional") problem(409, "dependency-conflict");
  if (action === "pin" && row.state === "provisional") row.state = "pinned";
  if (action === "confirm") row.state = "confirmed";
  yield* put(DOMAIN, `hostname:${hostname}`, row);
  yield* put(DOMAIN_RECEIPT, requestKey(id), row);
  return row;
}

export async function releaseDomain(
  store: DomainReservations,
  input: string,
  id: string,
  owner: ReservationOwner,
  evidence: ReleaseEvidence,
) {
  const hostname = normalizeHostname(input);
  validRequestId(id);
  validateOwner(owner);
  validateEvidence(evidence);
  if (!sameOwner(owner, evidence)) problem(409, "idempotency-conflict");
  if (!("transact" in store)) return store.release(hostname, id, owner, evidence);
  return store.transact(domainOwner(hostname), () =>
    releaseDomainTx(hostname, id, owner, evidence),
  );
}
function* releaseDomainTx(
  hostname: string,
  id: string,
  owner: ReservationOwner,
  evidence: ReleaseEvidence,
): Transaction<DomainReservation> {
  const row = yield* get<DomainReservation>(DOMAIN_RECEIPT, requestKey(id));
  if (!row) {
    // Fence a reserve that may still be in flight after organization rejection.
    if (evidence.kind !== "not-accepted") problem(404, "not-found");
    const tombstone: DomainReservation = { id, hostname, owner, state: "released" };
    yield* put(DOMAIN_RECEIPT, requestKey(id), tombstone);
    return tombstone;
  }
  if (row.hostname !== hostname) problem(404, "not-found");
  assertOwner(row, owner);
  if (row.state === "released") return row;
  if (
    (evidence.kind === "not-accepted" && row.state !== "provisional") ||
    (evidence.kind === "fenced-retired" && row.state === "provisional")
  )
    problem(409, "dependency-conflict");
  const current = yield* get<DomainReservation>(DOMAIN, `hostname:${hostname}`);
  if (!current || current.id !== id || !sameOwner(current.owner, owner))
    problem(409, "dependency-conflict");
  yield* remove(DOMAIN, `hostname:${hostname}`);
  row.state = "released";
  yield* put(DOMAIN_RECEIPT, requestKey(id), row);
  return row;
}

export async function configureCapacityPool(
  store: Store,
  pool: string,
  limit: number,
): Promise<CapacityPool> {
  validatePool(pool);
  if (!Number.isSafeInteger(limit) || limit < 0) problem(400, "invalid-request");
  return store.transact(capacityOwner(pool), () => configurePoolTx(pool, limit));
}
function* configurePoolTx(pool: string, limit: number): Transaction<CapacityPool> {
  const prior = yield* get<CapacityPool>(POOL, pool);
  if (prior && limit < prior.reserved) problem(409, "dependency-conflict");
  const state = { limit, reserved: prior?.reserved ?? 0 };
  yield* put(POOL, pool, state);
  return state;
}

export async function reserveCapacity(
  store: Store,
  pool: string,
  id: string,
  owner: ReservationOwner,
  units: number,
) {
  validatePool(pool);
  validRequestId(id);
  validateOwner(owner);
  if (!Number.isSafeInteger(units) || units < 1) problem(400, "invalid-request");
  return store.transact(capacityOwner(pool), () => reserveCapacityTx(pool, id, owner, units));
}
function* reserveCapacityTx(
  pool: string,
  id: string,
  owner: ReservationOwner,
  units: number,
): Transaction<CapacityReservation> {
  const prior = yield* get<CapacityReservation>(CAPACITY_RECEIPT, requestKey(id));
  if (prior) {
    if (prior.pool !== pool || !sameOwner(prior.owner, owner) || prior.units !== units)
      problem(409, "idempotency-conflict");
    return prior;
  }
  const state = yield* get<CapacityPool>(POOL, pool);
  if (!state) problem(409, "dependency-conflict");
  const total = state.reserved + units;
  if (!Number.isSafeInteger(total) || total > state.limit) problem(429, "rate-limited");
  state.reserved += units;
  const row: CapacityReservation = { id, pool, owner, units, state: "provisional" };
  yield* put(POOL, pool, state);
  yield* put(CAPACITY, requestKey(id), row);
  yield* put(CAPACITY_RECEIPT, requestKey(id), row);
  return row;
}

export function pinCapacity(store: Store, pool: string, id: string, owner: ReservationOwner) {
  return transitionCapacity(store, pool, id, owner, "pin");
}
export function confirmCapacity(store: Store, pool: string, id: string, owner: ReservationOwner) {
  return transitionCapacity(store, pool, id, owner, "confirm");
}
function transitionCapacity(
  store: Store,
  pool: string,
  id: string,
  owner: ReservationOwner,
  action: "pin" | "confirm",
) {
  validatePool(pool);
  validRequestId(id);
  validateOwner(owner);
  return store.transact(capacityOwner(pool), () => transitionCapacityTx(pool, id, owner, action));
}
function* transitionCapacityTx(
  pool: string,
  id: string,
  owner: ReservationOwner,
  action: "pin" | "confirm",
): Transaction<CapacityReservation> {
  const row = yield* get<CapacityReservation>(CAPACITY_RECEIPT, requestKey(id));
  if (!row || row.pool !== pool) problem(404, "not-found");
  assertOwner(row, owner);
  if (row.state === "released") problem(409, "dependency-conflict");
  if (action === "confirm" && row.state === "provisional") problem(409, "dependency-conflict");
  if (action === "pin" && row.state === "provisional") row.state = "pinned";
  if (action === "confirm") row.state = "confirmed";
  yield* put(CAPACITY, requestKey(id), row);
  yield* put(CAPACITY_RECEIPT, requestKey(id), row);
  return row;
}

export async function releaseCapacity(
  store: Store,
  pool: string,
  id: string,
  owner: ReservationOwner,
  evidence: ReleaseEvidence,
) {
  validatePool(pool);
  validRequestId(id);
  validateOwner(owner);
  validateEvidence(evidence);
  if (!sameOwner(owner, evidence)) problem(409, "idempotency-conflict");
  return store.transact(capacityOwner(pool), () => releaseCapacityTx(pool, id, owner, evidence));
}
function* releaseCapacityTx(
  pool: string,
  id: string,
  owner: ReservationOwner,
  evidence: ReleaseEvidence,
): Transaction<CapacityReservation> {
  const row = yield* get<CapacityReservation>(CAPACITY_RECEIPT, requestKey(id));
  if (!row || row.pool !== pool) problem(404, "not-found");
  assertOwner(row, owner);
  if (row.state === "released") return row;
  if (
    (evidence.kind === "not-accepted" && row.state !== "provisional") ||
    (evidence.kind === "fenced-retired" && row.state === "provisional")
  )
    problem(409, "dependency-conflict");
  const current = yield* get<CapacityReservation>(CAPACITY, requestKey(id));
  const state = yield* get<CapacityPool>(POOL, pool);
  if (!current || !sameOwner(current.owner, owner) || !state) problem(409, "dependency-conflict");
  if (state.reserved < current.units) throw new Error("Capacity reservation counter underflow");
  state.reserved -= current.units;
  yield* put(POOL, pool, state);
  yield* remove(CAPACITY, requestKey(id));
  row.state = "released";
  yield* put(CAPACITY_RECEIPT, requestKey(id), row);
  return row;
}
