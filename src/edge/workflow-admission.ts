import type { Transaction } from "../storage/transaction.ts";
import { exactInput } from "./workflow-input.ts";
import type { WorkflowMeterKind, WorkflowPermit } from "./workflow-meter.ts";

export type WorkflowBudget = {
  /** A funded window exists. holdId is supplied only for an admitted, unfinished operation. */
  available: (
    organization: string,
    workflowUid: string,
    at: number,
    holdId?: string,
  ) => Transaction<boolean>;
  /** Consumes one unique slot. A null result must have no effect. */
  consume: (
    organization: string,
    workflowUid: string,
    at: number,
    kind: WorkflowMeterKind,
  ) => Transaction<WorkflowPermit | null>;
};
export type WorkflowBudgetMode = "paid" | "free";
/** A trusted, synchronous local decision for one Workflow UID. */
export type WorkflowBudgetFor = (
  organization: string,
  workflowUid: string,
) => WorkflowBudget | null;

export function selectWorkflowBudget(
  organization: string,
  uid: string,
  defaultBudget: WorkflowBudget | undefined,
  budgetFor: WorkflowBudgetFor | undefined,
  savedMode?: WorkflowBudgetMode,
): { mode: WorkflowBudgetMode; budget?: WorkflowBudget } | null {
  let selected: WorkflowBudget | null;
  if (budgetFor) {
    selected = budgetFor(organization, uid);
    if (
      selected !== null &&
      (!selected ||
        typeof selected.available !== "function" ||
        typeof selected.consume !== "function")
    )
      throw new TypeError("Invalid Workflow budget selection");
  } else {
    selected = savedMode === "free" ? null : (defaultBudget ?? null);
  }
  const mode = selected ? "paid" : "free";
  if (savedMode && mode !== savedMode) return null;
  return selected ? { mode, budget: selected } : { mode };
}

export class WorkflowBudgetUnavailable extends Error {}
export function validPermit(
  permit: WorkflowPermit | null | undefined,
  at: number,
): permit is WorkflowPermit {
  return Boolean(
    permit &&
      exactInput(
        permit,
        ["holdId", "slot", "admittedAt", "expiresAt"],
        ["holdId", "slot", "admittedAt", "expiresAt"],
      ) &&
      typeof permit.holdId === "string" &&
      /^[\x21-\x7e]{1,256}$/.test(permit.holdId) &&
      typeof permit.slot === "string" &&
      /^[1-9][0-9]{0,17}$/.test(permit.slot) &&
      Number.isSafeInteger(permit.admittedAt) &&
      Number.isSafeInteger(permit.expiresAt) &&
      permit.admittedAt <= at &&
      at < permit.expiresAt,
  );
}

export function sameAttempt(
  pending: { name: string; attempt: number; permit: WorkflowPermit } | undefined,
  name: string,
  attempt: number,
  permit: WorkflowPermit | undefined,
): boolean {
  return !!(
    pending &&
    permit &&
    pending.name === name &&
    pending.attempt === attempt &&
    pending.permit.holdId === permit.holdId &&
    pending.permit.slot === permit.slot &&
    pending.permit.admittedAt === permit.admittedAt &&
    pending.permit.expiresAt === permit.expiresAt
  );
}

export function workflowAdmission(organization: string, budget?: WorkflowBudget) {
  function* available(uid: string, at: number, holdId?: string): Transaction<boolean> {
    if (!budget || !Number.isSafeInteger(at) || at < 0) return false;
    return (yield* budget.available(organization, uid, at, holdId)) === true;
  }
  function* consume(
    uid: string,
    at: number,
    kind: WorkflowMeterKind,
  ): Transaction<WorkflowPermit | null> {
    try {
      if (!budget || !(yield* available(uid, at))) return null;
      const permit = yield* budget.consume(organization, uid, at, kind);
      if (permit === null) return null;
      if (!validPermit(permit, at) || permit.admittedAt !== at)
        throw new Error("Invalid workflow budget permit");
      return permit;
    } catch {
      // This exception must leave the transaction before the scheduler
      // converts it to a suspension. A partially written slot rolls back.
      throw new WorkflowBudgetUnavailable();
    }
  }
  return { available, consume };
}
