import { canonical } from "../core/json.ts";
import { invalidSpec } from "../core/problem.ts";
import { parseTimestamp } from "../core/time.ts";
import { get, put, scan, type Transaction } from "../storage/transaction.ts";
import type { Allowance, BindingSegment, OfferingRef, ResourceSettlement } from "./model.ts";

export type Binding = {
  current: ResourceSettlement;
  retired?: MeterRetirement;
  segments: BindingSegment[];
  deleteAt: string | null;
  deleteIntervals: { start: string; end: string | null }[];
  firstConfirmedAt: string | null;
};

type MeterRetirement = { uid: string; form: string; cutoff: string };

// Delivery invokes this only for a confirmed resource in the transaction
// that commits a successful DELETE. Keep no resource state or user content.
// Retain the first cutoff across a failed delete and its successful retry.
export function* retainMeterRetirement(uid: string, form: string): Transaction<void> {
  const binding = yield* get<Binding>("settlement_binding", uid);
  if (!binding?.deleteAt || !binding.segments.some((s) => s.allowanceId !== null)) return;
  const last = binding.deleteIntervals?.at(-1);
  if (last?.start !== binding.deleteAt || last.end !== null) return;
  binding.retired = { uid, form, cutoff: binding.deleteAt };
  yield* put("settlement_binding", uid, binding);
}

// A missing live record or a DELETE request alone proves no historical Form.
// A caller still needs the original funded hold, interval and execution facts.
export function* retiredMeterForm(uid: string): Transaction<string | null> {
  const binding = yield* get<Binding>("settlement_binding", uid);
  const proof = binding?.retired;
  const last = binding?.deleteIntervals?.at(-1);
  if (
    !proof ||
    proof.uid !== uid ||
    !proof.form ||
    typeof proof.form !== "string" ||
    !binding?.deleteAt ||
    binding.deleteAt !== proof.cutoff ||
    !last ||
    last.start !== proof.cutoff ||
    last.end !== null ||
    (yield* get("resource", uid))
  )
    return null;
  instant(proof.cutoff);
  return proof.form;
}

type GrantInterval = {
  resourceUid: string;
  allowanceId: string;
  offering: OfferingRef;
  periodStart: string;
  reservedAt: string;
};

function instant(s: string) {
  const parsed = parseTimestamp(s);
  if (!parsed) invalidSpec();
  return parsed.ms;
}

/**
 * Reconstruct the chargeable part of one UTC minute from the issuer's own
 * history. A delayed selector notice cannot extend an interval. An end at or
 * before the funded start means the grant never had a billable instant.
 * This is a local read inside issuance or reconciliation, not a request-path
 * authorizer. Funding and final usage are independently validated by Settlement.
 */
export function* meterInterval(
  request: GrantInterval,
): Transaction<{ start: string; end: string }> {
  const binding = yield* get<Binding>("settlement_binding", request.resourceUid);
  const allowance = yield* get<Allowance>("allowance", request.allowanceId);
  if (!binding || !allowance || allowance.id !== request.allowanceId) invalidSpec();
  const at = instant(request.periodStart);
  const reserved = instant(request.reservedAt);
  if (reserved > at) invalidSpec();
  // If the owner changed before a pre-funded window started, the historical
  // assignment is still the one that must release its own original hold.
  const segment = binding.segments.findLast(
    (s) =>
      instant(s.at) <= at &&
      s.allowanceId === request.allowanceId &&
      canonical(s.offering) === canonical(request.offering) &&
      (!s.end || instant(s.end) >= reserved),
  );
  if (!segment) invalidSpec();
  const minute = Math.floor(at / 60000) * 60000;
  let start = Math.max(minute, instant(segment.at));
  let end = minute + 60000;
  for (const boundary of [segment.end, allowance.windowExpiresAt, allowance.stoppedAt]) {
    if (boundary) end = Math.min(end, instant(boundary));
  }
  const exclude = (interval: { start: string; end: string | null }) => {
    const begin = instant(interval.start);
    const resume = interval.end ? instant(interval.end) : Infinity;
    if (resume < begin) invalidSpec();
    if (resume <= at) start = Math.max(start, resume);
    else end = Math.min(end, begin);
  };
  for (const interval of binding.deleteIntervals ?? []) exclude(interval);
  const prefix = `${request.allowanceId}:`;
  let after: string | null = null;
  for (;;) {
    const rows: { key: string; value: { start: string; end: string | null } }[] = yield* scan(
      "settlement_stop",
      prefix,
      after,
      256,
    );
    for (const row of rows) exclude(row.value);
    if (rows.length < 256) break;
    after = rows.at(-1)?.key ?? null;
  }
  return { start: new Date(start).toISOString(), end: new Date(end).toISOString() };
}
