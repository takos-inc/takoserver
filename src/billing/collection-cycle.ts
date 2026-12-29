import { canonical } from "../core/json.ts";
import { Problem, invalid } from "../core/problem.ts";
import { amount } from "../settlement/money.ts";
import { get, type Store, type Transaction } from "../storage/transaction.ts";
import type { CheckoutOptions, CheckoutOrder, CheckoutStatus } from "./checkout.ts";
import { ORDER } from "./approved-rates.ts";
import {
  canRenewRuntime,
  pendingRuntimeReplenishment,
  replenishRuntime,
} from "./runtime-renewal.ts";
import { isThreshold, validCheckoutAgreement } from "./rates.ts";
import { atoms } from "./fraction.ts";
import { cardUsageDue } from "./card-settlement.ts";
import {
  checkoutState,
  closePeriod,
  fundedPeriodStart,
  openThresholdPeriod,
  periodBounds,
  thresholdPeriod,
  type Consent,
  type Service,
} from "./ledger.ts";
import {
  type Attempt,
  type CollectionRail,
  type CollectionHead,
  POLL_MS,
  clearCollectionPeriod,
  collectionHead,
  confirmAttempt,
  applyConfirmed,
  authorizeRenewalSubmission,
  currentAttempt,
  enqueueCollection,
  outstandingUsage,
  periodHeld,
  resolveAttempt,
  retryDeclined,
} from "./collection.ts";

type Ports = {
  recurring: (
    consent: Consent,
    active: Record<Service, boolean>,
    at: string,
  ) => Transaction<CheckoutOrder | undefined>;
  activate: (
    order: CheckoutOrder,
    approval: string,
    at: string,
    effectiveConsent?: Consent,
  ) => Transaction<CheckoutStatus>;
  runtime: CheckoutOptions["runtime"];
};
function conflict(): never {
  throw new Problem(409, "billing-conflict");
}
function instant(clock: () => string) {
  const value = clock();
  if (!Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) invalid();
  return value;
}

type InspectPorts = Pick<Ports, "recurring" | "runtime">;

// The alarm may inspect the schedule under a local write barrier. Keep
// reads independent of the transfer, and preserve the deadline on restart.
type Plan =
  | { work: "resume"; attempt: Attempt }
  | { work: "close"; start: string }
  | { work: "release-waived-renewal"; sequence: number; start: string; consent: Consent }
  | {
      work: "replenish";
      order: CheckoutOrder;
      periodStart: string;
      periodEnd: string;
      managementActive: boolean;
      paymentMethodId: string;
      retryAfter?: number;
    }
  | {
      work: "create";
      head: CollectionHead;
      consent: Consent;
      kind: "threshold" | "final" | "renewal";
      usage: bigint;
      start: string;
      next: string | null;
      active: Record<Service, boolean>;
    };

function* inspect(
  organization: string,
  now: string,
  ports: InspectPorts,
): Transaction<Plan | number | null> {
  const head = yield* collectionHead();
  if (!head) return null;
  if (head.organization !== organization) conflict();
  const prior = yield* currentAttempt(head);
  if (prior) {
    if (prior.item.status !== "failed") return { work: "resume", attempt: prior };
    if (
      prior.item.kind !== "renewal" ||
      !prior.item.settledAt ||
      now < prior.item.settledAt ||
      !head.currentStart ||
      head.due ||
      head.enrollment
    )
      return null;
    const { consent, active } = yield* checkoutState(now);
    if (
      !isThreshold(consent) ||
      canonical(consent) !== canonical(prior.consent) ||
      active.management ||
      active.runtime
    )
      return null;
    const period = yield* thresholdPeriod(head.currentStart);
    const due = yield* outstandingUsage(period, consent);
    if (
      now < period.end ||
      periodHeld(period) !== 0n ||
      prior.item.usagePeriodStart !== period.start ||
      // A renewal carried the whole-cent tail. The raw ledger can include
      // a sub-cent remainder that only the invoice is allowed to write off.
      cardUsageDue(due, consent, false) !== amount(prior.item.usageAmount) ||
      cardUsageDue(due, consent, true) !== 0n
    )
      return null;
    return {
      work: "release-waived-renewal",
      sequence: prior.item.sequence,
      start: head.currentStart,
      consent,
    };
  }
  const start = head.currentStart;
  if (!start) {
    if (head.enrollment || head.due) conflict();
    return null;
  }
  const { consent, active, anchor } = yield* checkoutState(now);
  if (!isThreshold(consent) || !anchor || now < start) conflict();
  const p = yield* thresholdPeriod(start);
  const due = yield* outstandingUsage(p, consent);
  const step = atoms(consent.thresholdMicros);
  const plan = { work: "create", head, consent, start, active } as const;
  const atThreshold = due >= step;
  if (head.due !== atThreshold) conflict();
  if (atThreshold) return { ...plan, kind: "threshold", usage: step, next: null };
  const continuing = active.management || active.runtime;
  // The card tail belongs to the original billing period, even while
  // cancelled. Reopening must not trigger a second floor or a second base.
  if ((continuing || consent.cardMinimumMicros !== undefined) && now < p.end) {
    if (active.runtime) {
      const recurring = yield* ports.recurring(consent, active, now);
      if (recurring) {
        const pending = yield* pendingRuntimeReplenishment(ports.runtime, recurring, p.start);
        if (pending)
          return {
            work: "replenish",
            order: recurring,
            periodStart: p.start,
            periodEnd: p.end,
            managementActive: active.management,
            paymentMethodId: consent.paymentMethodId,
            ...(pending.retryAfter !== undefined ? { retryAfter: pending.retryAfter } : {}),
          };
      }
    }
    return Date.parse(p.end);
  }
  if (periodHeld(p) !== 0n) return Date.parse(now) + POLL_MS;
  const usage = cardUsageDue(due, consent, !continuing);
  if (!continuing) {
    if (usage > 0n) return { ...plan, kind: "final", usage, next: null };
    return now < p.end ? Date.parse(p.end) : { work: "close", start };
  }
  const next = periodBounds(anchor, now).start;
  // Revalidate both immutable service approvals and runtime renewal readiness
  // before collecting a new monthly base fee.
  const recurring = yield* ports.recurring(consent, active, now);
  if (
    recurring &&
    !(yield* canRenewRuntime(
      ports.runtime,
      recurring,
      next,
      active.management,
      consent.paymentMethodId,
    ))
  )
    return Date.parse(now) + POLL_MS;
  return { ...plan, kind: "renewal", usage, next };
}

export async function thresholdDueInMs(
  store: Store,
  organization: string,
  clock: () => string,
  ports: InspectPorts,
): Promise<number | null> {
  const now = instant(clock);
  return store.transact(organization, function* () {
    const plan = yield* inspect(organization, now, ports);
    if (plan === null) return null;
    if (typeof plan === "number") return Math.max(0, plan - Date.parse(now));
    if (plan.work === "replenish") {
      const wake =
        plan.retryAfter !== undefined
          ? Math.min(Date.parse(plan.periodEnd), plan.retryAfter)
          : Date.parse(now);
      return Math.max(0, wake - Date.parse(now));
    }
    if (plan.work !== "resume" || !plan.attempt.lookupAfter) return 0;
    return Math.max(0, plan.attempt.lookupAfter - Date.parse(now));
  });
}

// Work belongs to one monthly period until all its holds have closed. A
// missed wake never generates charges for intervening unused months.
function* prepare(
  organization: string,
  now: string,
  ports: Ports,
): Transaction<Attempt | number | null> {
  const plan = yield* inspect(organization, now, ports);
  if (plan === null || typeof plan === "number") return plan;
  if (plan.work === "resume") return plan.attempt;
  if (plan.work === "close") {
    yield* closePeriod(organization, plan.start, now, undefined, "final");
    yield* clearCollectionPeriod(organization, plan.start);
    return null;
  }
  if (plan.work === "release-waived-renewal") {
    // Only a confirmed decline with no collectible cancelled tail can be
    // released automatically. Preserve the failed attempt and close its
    // period in the same transaction; no rail submission or new key exists.
    if (yield* retryDeclined(organization, plan.sequence, now, false, plan.consent)) conflict();
    yield* closePeriod(organization, plan.start, now, undefined, "final");
    yield* clearCollectionPeriod(organization, plan.start);
    return null;
  }
  if (plan.work === "replenish") {
    if (plan.retryAfter !== undefined && Date.parse(now) < plan.retryAfter)
      return Math.min(Date.parse(plan.periodEnd), plan.retryAfter);
    const done = yield* replenishRuntime(
      ports.runtime,
      plan.order,
      plan.periodStart,
      now,
      plan.managementActive,
      {
        allowDeferral: true,
        retryAfter: Date.parse(now) + POLL_MS,
        paymentMethodId: plan.paymentMethodId,
      },
    );
    return done
      ? Date.parse(plan.periodEnd)
      : Math.min(Date.parse(plan.periodEnd), Date.parse(now) + POLL_MS);
  }
  return yield* enqueueCollection(
    plan.head,
    plan.consent,
    now,
    plan.kind,
    plan.start,
    plan.usage,
    plan.next,
  );
}

// Store confirmed payment first. Apply its effect and remove the admission
// fence atomically, without consulting the payment rail again on recovery.
export async function advanceThreshold(
  store: Store,
  organization: string,
  clock: () => string,
  rail: CollectionRail,
  ports: Ports,
): Promise<number | null> {
  const at = instant(clock);
  const attempt = await store.transact(organization, () => prepare(organization, at, ports));
  if (attempt === null || typeof attempt === "number") return attempt;
  if (attempt.item.status !== "paid") {
    const receipt = await resolveAttempt(attempt, rail, () => {
      const submitting = instant(clock);
      return store.transact(organization, () => authorizeRenewalSubmission(attempt, submitting));
    });
    const confirmed = instant(clock);
    await store.transact(organization, () => confirmAttempt(attempt, receipt, confirmed));
  }
  const now = instant(clock);
  return store.transact(organization, function* () {
    const effect = yield* applyConfirmed(organization, attempt.item.sequence, (kind) =>
      fundedPeriodStart(now, kind === "activation"),
    );
    if (effect) {
      const { item, enrollment } = effect;
      if (enrollment) {
        const order = yield* get<CheckoutOrder>(ORDER, enrollment.orderId);
        const currentConsent = (yield* checkoutState(now)).consent;
        if (
          !order ||
          order.organization !== organization ||
          order.id !== enrollment.orderId ||
          order.status !== "pending" ||
          order.approval !== null ||
          order.approvedAt !== null ||
          enrollment.approvedAt < order.createdAt ||
          enrollment.approvedAt >= order.expiresAt ||
          !currentConsent ||
          canonical({ ...attempt.consent, paymentMethodId: order.consent.paymentMethodId }) !==
            canonical(order.consent) ||
          canonical({ ...currentConsent, priceVersion: attempt.consent.priceVersion }) !==
            canonical(attempt.consent) ||
          !validCheckoutAgreement(order.terms, order.consent, order.services) ||
          enrollment.approval !==
            canonical({
              orderId: order.id,
              accepted: true,
              services: order.services,
              terms: order.terms,
              consent: order.consent,
            })
        )
          conflict();
        yield* ports.activate(order, enrollment.approval, now, attempt.consent);
      } else if (item.kind === "renewal") {
        if (!item.usagePeriodStart || !item.basePeriodStart) conflict();
        const { consent, active } = yield* checkoutState(now);
        if (!isThreshold(consent) || canonical(consent) !== canonical(attempt.consent)) conflict();
        yield* closePeriod(organization, item.usagePeriodStart, now, undefined, "renewal");
        const next = yield* openThresholdPeriod(organization, item.basePeriodStart);
        const recurring = yield* ports.recurring(consent, active, now);
        if (recurring)
          yield* replenishRuntime(ports.runtime, recurring, next.start, now, active.management, {
            allowDeferral: true,
            retryAfter: Date.parse(now) + POLL_MS,
            paymentMethodId: consent.paymentMethodId,
          });
      }
    }
    const plan = yield* inspect(organization, now, ports);
    if (plan === null || typeof plan === "number") return plan;
    if (plan.work === "resume" && plan.attempt.lookupAfter) return plan.attempt.lookupAfter;
    if (plan.work === "replenish" && plan.retryAfter !== undefined)
      return Math.min(Date.parse(plan.periodEnd), plan.retryAfter);
    return Date.parse(now) + 1;
  });
}
