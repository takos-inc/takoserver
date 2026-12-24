import { requireRuntimeRate } from "../billing/approved-rates.ts";
import type { Settlement } from "../settlement/domain.ts";
import type { OfferingRef } from "../settlement/model.ts";
import { get, put, type Transaction } from "../storage/transaction.ts";
import type { Grants } from "./access.ts";
import { identifier, object, type Document } from "./json.ts";
import type { Mutation, Operation, Resource } from "./model.ts";
import { busy, invalid, Problem } from "./problem.ts";
import { resource } from "./records.ts";

function binding(value: unknown, prior?: OfferingRef) {
  if (!object(value) || Object.keys(value).some((k) => k !== "allowanceId" && k !== "offering"))
    invalid();
  const allowanceId = value.allowanceId;
  if (allowanceId !== null && allowanceId !== undefined && !identifier(allowanceId)) invalid();
  const ref = value.offering === undefined ? prior : value.offering;
  if (
    !object(ref) ||
    Object.keys(ref).some((k) => k !== "id" && k !== "revision") ||
    !identifier(ref.id) ||
    !identifier(ref.revision)
  )
    invalid();
  return { offering: { id: ref.id, revision: ref.revision }, allowanceId: allowanceId ?? null };
}
export function* bindAction(
  profile: Settlement | undefined,
  organization: string,
  grants: Grants,
  r: Resource,
  m: Mutation,
  op: Operation,
  priceVersion?: string,
): Transaction<void> {
  if (!profile) {
    if (m.action === "create" && m.body.settlement !== undefined) invalid();
    if (r.settlement) throw new Problem(503, "temporarily-unavailable");
    return;
  }
  if (m.action === "delete") {
    yield* profile.cutoff(r.uid, op.createdAt);
    return;
  }
  const current = m.action === "create" ? null : yield* profile.readBinding(r.uid);
  if (m.action === "update" && !current) {
    if (r.settlement) throw new Error("Missing resource binding");
    return;
  }
  const next = m.action === "create" ? binding(m.body.settlement) : current;
  if (!next) invalid();
  if (next.allowanceId && !grants.billing) throw new Problem(403, "forbidden");
  const { settlement, holdAmount } = yield* profile.preflight(
    organization,
    r.form,
    next,
    current,
    m.action,
    r.confirmed !== null,
    op.createdAt,
  );
  if (priceVersion !== undefined && settlement.allowanceId)
    yield* requireRuntimeRate(
      organization,
      priceVersion,
      settlement.allowanceId,
      profile.offering(settlement.offering),
    );
  r.settlement = settlement;
  const hold = yield* profile.acceptBinding(
    r.uid,
    settlement,
    op.createdAt,
    holdAmount,
    op.id,
    r.confirmed ? m.action : "create",
  );
  if (hold) op.settlement = hold;
}
export function* currentResource(
  profile: Settlement | undefined,
  r: Resource,
): Transaction<Resource> {
  if (!r.settlement) return r;
  if (!profile) throw new Problem(503, "temporarily-unavailable");
  const current = yield* profile.readBinding(r.uid);
  if (!current) throw new Error("Missing binding");
  return { ...r, settlement: current };
}
export function* switchResource(
  profile: Settlement,
  organization: string,
  grants: Grants,
  uid: string,
  generation: number,
  body: Document,
  key: string,
  digest: string,
  at: string,
  priceVersion?: string,
): Transaction<Resource> {
  const state = yield* resource(uid);
  const r = state.resource;
  const replay = yield* get<{ kind?: string; id?: string; digest: string; operationId?: string }>(
    "replay",
    key,
  );
  if (replay) {
    if (replay.digest !== digest || replay.kind !== "switch" || replay.id !== uid)
      throw new Problem(409, "idempotency-conflict", replay.operationId);
    return yield* currentResource(profile, r);
  }
  if (!grants.write) throw new Problem(403, "forbidden");
  if (r.generation !== generation) throw new Problem(412, "generation-mismatch");
  if (r.phase === "pending" || r.phase === "deleting") busy(r.lastOperation);
  if (generation >= 999999999999999) throw new Problem(409, "dependency-conflict");
  const next = binding(
    { offering: body.offering, allowanceId: body.allowanceId },
    r.settlement?.offering,
  );
  if (next.allowanceId && !grants.billing) throw new Problem(403, "forbidden");
  r.settlement = yield* profile.switchBinding(organization, uid, r.form, next, at);
  if (priceVersion !== undefined && r.settlement.allowanceId)
    yield* requireRuntimeRate(
      organization,
      priceVersion,
      r.settlement.allowanceId,
      profile.offering(r.settlement.offering),
    );
  r.generation++;
  yield* put("resource", uid, state);
  yield* put("replay", key, { digest, profile: "settlement", kind: "switch", id: uid });
  return r;
}
