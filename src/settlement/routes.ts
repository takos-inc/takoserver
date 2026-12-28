import type { Authorize, Principal } from "../core/access.ts";
import { identifier, object } from "../core/json.ts";
import type { HostKeys } from "../core/keys.ts";
import { invalid, invalidSpec, Problem } from "../core/problem.ts";
import { parseTimestamp } from "../core/time.ts";
import type { Context, Route } from "../http/transport.ts";
import { validAssetCode, validExactUrl } from "../http/urls.ts";
import { get, type Store, scan, type Transaction } from "../storage/transaction.ts";
import type { Settlement } from "./domain.ts";
import {
  applyFundingDecision,
  beginFund,
  beginOpen,
  cancelFunding,
  type FundingDecision,
  type FundingRequest,
  replayFunding,
} from "./funding.ts";
import type { Allowance, OfferingRef, UsageRecord } from "./model.ts";
import { decimal, amount as moneyAmount } from "./money.ts";

export type SettlementRoutesOptions = {
  settlement: Settlement;
  store: Store;
  keys: HostKeys;
  authorize: Authorize;
  clock?: () => number;
  formInterfaces?: Record<string, readonly string[]>;
  /** Read-only credit/entitlement decision by the Host's contract authority. Never a charge. */
  verifyPostpaid: (
    principal: Principal,
    method: string,
    asset: string,
    requestedCap: string,
  ) => Promise<boolean>;
  funding?: (request: FundingRequest) => Promise<FundingDecision>;
  switchResource: (context: Context) => Promise<{ status: 200; body: unknown }>;
};
function required(ctx: Context): Principal {
  if (!ctx.principal) throw new Problem(401, "unauthenticated");
  return ctx.principal;
}
function id(value: unknown): string {
  if (!identifier(value)) invalid();
  return value;
}
function str(value: unknown): string {
  if (typeof value !== "string") invalid();
  return value;
}
function ref(value: unknown): OfferingRef {
  if (
    !object(value) ||
    !identifier(value.id) ||
    !identifier(value.revision) ||
    Object.keys(value).some((k) => k !== "id" && k !== "revision")
  )
    invalid();
  return { id: value.id, revision: value.revision };
}
function ext(value: unknown) {
  if (value === undefined) return;
  if (!object(value)) invalid();
  if (Object.keys(value).length) invalidSpec();
}
function pageLimit(raw: string | undefined) {
  if (raw === undefined) return 50;
  if (!/^[1-9][0-9]*$/.test(raw) || Number(raw) > 50) invalid();
  return Number(raw);
}
function time(value: string): string {
  const parsed = parseTimestamp(value);
  if (!parsed) invalid();
  return parsed.canonical;
}
function reference(value: string) {
  if (Array.from(value).length > 128 || !value.isWellFormed()) invalid();
}
function amount(value: unknown): string {
  const s = str(value);
  if (!/^(0|[1-9][0-9]{0,25})(\.[0-9]{1,8})?$/.test(s)) invalid();
  return s;
}
function window(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (!Number.isSafeInteger(value) || typeof value !== "number" || value < 1) invalid();
  return value;
}

/** All profile routes. Core supplies the atomic Resource switch implementation. */
export function settlementRoutes(options: SettlementRoutesOptions): Route[] {
  const { settlement, store, keys, authorize } = options;
  const clock = options.clock ?? Date.now;
  const run = <T>(p: Principal, fn: (billing: boolean, write: boolean) => Transaction<T>) =>
    store.transact(p.organization, function* () {
      const grants = yield* authorize(p);
      return yield* fn(grants.billing, grants.write);
    });
  const presentAllowance = (allowance: Allowance, write: boolean): Allowance =>
    write ? allowance : { ...allowance, nextAction: null };
  // Only look up the checkout for a persisted attempt. A lost response is retried
  // with that same ID, even after a restart. The lookup cannot move funds.
  const resolveAttempt = async (p: Principal, request: FundingRequest) => {
    if (request.organization !== p.organization) throw new Problem(403, "forbidden");
    if (!options.funding) throw new Problem(503, "temporarily-unavailable");
    const decision = await options.funding({ ...request });
    const result = await run(p, (billing, write) => {
      if (!billing || !write) throw new Problem(403, "forbidden");
      return applyFundingDecision(
        settlement,
        request.attemptId,
        decision,
        new Date(clock()).toISOString(),
      );
    });
    if (result.status === 402) throw new Problem(402, "payment-failed", undefined, result.detail);
    return result;
  };
  const page = async <T>(
    ctx: Context,
    path: string,
    prefix: string,
    bucket: string,
    filter: (value: T) => boolean,
    present: (value: T, write: boolean) => T = (value) => value,
  ) => {
    const p = required(ctx);
    const { cursor, limit: raw, ...filters } = ctx.query;
    const limit = pageLimit(raw);
    const scope = [path, p.organization, filters];
    const after = await keys.resume(scope, cursor, clock());
    const result = await run(p, function* (billing, write) {
      if (!billing) throw new Problem(403, "forbidden");
      const items: T[] = [];
      let pos = after;
      while (true) {
        const rows = yield* scan<T>(bucket, prefix, pos, 64);
        for (const row of rows) {
          if (filter(row.value)) {
            if (items.length === limit) return { items, next: pos };
            items.push(present(row.value, write));
          }
          pos = row.key;
        }
        if (rows.length < 64) return { items, next: null };
      }
    });
    return {
      status: 200,
      body: {
        items: result.items,
        nextCursor: result.next ? await keys.cursor(scope, result.next, clock()) : null,
      },
    };
  };
  const publicOfferings = settlement.config.publicOfferings ?? false;
  return [
    {
      method: "GET",
      path: "/offerings",
      public: publicOfferings,
      query: ["cursor", "limit", "form", "interface", "asset", "pricing"],
      handle: async (c) => {
        let organization: string | null = null;
        if (!publicOfferings) {
          const p = required(c);
          await run(p, function* () {});
          organization = p.organization;
        }
        const { cursor, limit: raw, ...filters } = c.query;
        const limit = pageLimit(raw);
        if (
          (filters.form && !validExactUrl(filters.form)) ||
          (filters.interface && !validExactUrl(filters.interface)) ||
          (filters.asset && !validAssetCode(filters.asset)) ||
          (filters.pricing &&
            !(["metered", "free", "included"] as string[]).includes(filters.pricing))
        )
          invalid();
        const scope =
          organization === null ? ["offerings", filters] : ["offerings", organization, filters];
        const after = await keys.resume(scope, cursor, clock());
        const visible = settlement
          .listing(filters)
          .filter(
            (o) =>
              (!filters.interface ||
                options.formInterfaces?.[o.form]?.includes(filters.interface)) &&
              (!after || o.id > after),
          );
        const items = visible.slice(0, limit);
        const next = visible.length > limit ? (items.at(-1)?.id ?? null) : null;
        return {
          status: 200,
          body: { items, nextCursor: next ? await keys.cursor(scope, next, clock()) : null },
        };
      },
    },
    {
      method: "GET",
      path: "/offerings/:id/revisions/:revision",
      public: publicOfferings,
      handle: async (c) => {
        if (!publicOfferings) {
          await run(required(c), function* () {});
        }
        return {
          status: 200,
          body: settlement.offering({ id: c.params.id ?? "", revision: c.params.revision ?? "" }),
        };
      },
    },
    {
      method: "GET",
      path: "/billing/summary",
      handle: async (c) => ({
        status: 200,
        body: await run(required(c), (billing) =>
          settlement.summary(billing, required(c).organization, new Date(clock()).toISOString()),
        ),
      }),
    },
    {
      method: "POST",
      path: "/allowances",
      body: ["method", "asset", "maxAmount", "windowSeconds", "clientReference", "extensions"],
      idempotent: true,
      handle: async (c) => {
        const p = required(c);
        ext(c.body.extensions);
        const method = str(c.body.method),
          asset = str(c.body.asset),
          maxAmount = amount(c.body.maxAmount),
          windowSeconds = window(c.body.windowSeconds);
        if (!validExactUrl(method) || !validAssetCode(asset)) invalid();
        const clientReference =
          c.body.clientReference === undefined ? undefined : str(c.body.clientReference);
        if (clientReference !== undefined) reference(clientReference);
        const body = {
          method,
          asset,
          maxAmount,
          windowSeconds,
          ...(clientReference === undefined ? {} : { clientReference }),
        };
        const digest = await keys.digest("settlement-open", [p.organization, c.body]);
        const policy = settlement.methods.find((m) => m.method === method && m.asset === asset);
        const plan = await run(p, function* (billing, write) {
          if (!billing) throw new Problem(403, "forbidden");
          const prior = yield* get<{ attemptId?: string; id?: string }>("replay", c.key);
          if (prior) {
            if (prior.attemptId) {
              const replay = yield* replayFunding(c.key, digest, "open");
              if (!replay) throw new Error("Missing funding replay");
              if ("resume" in replay) {
                if (!write) {
                  const existing = yield* get<Allowance>("allowance", replay.resume.allowanceId);
                  if (!existing) throw new Error("Missing pending allowance");
                  return {
                    kind: "response" as const,
                    response: {
                      status: 202 as const,
                      body: presentAllowance(existing, false),
                      headers: { "Retry-After": "1" },
                    },
                  };
                }
                return { kind: "resolve" as const, request: replay.resume };
              }
              return {
                kind: "response" as const,
                response: { ...replay, body: presentAllowance(replay.body, write) },
              };
            }
            const existing = yield* settlement.open(
              billing,
              c.key,
              digest,
              "",
              body,
              new Date(clock()).toISOString(),
              false,
              write,
            );
            return {
              kind: "response" as const,
              response: { status: 200 as const, body: presentAllowance(existing, write) },
            };
          }
          if (!write) throw new Problem(403, "forbidden");
          if (policy && !policy.autonomous) {
            if (!options.funding) throw new Problem(503, "temporarily-unavailable");
            const now = new Date(clock()).toISOString();
            const request: FundingRequest = {
              organization: p.organization,
              allowanceId: `alw_${crypto.randomUUID()}`,
              attemptId: `fat_${crypto.randomUUID()}`,
              method,
              asset,
              amount: maxAmount,
              kind: "open",
            };
            yield* beginOpen(
              settlement.methods,
              request,
              c.key,
              digest,
              maxAmount,
              windowSeconds,
              clientReference ?? null,
              now,
            );
            return { kind: "resolve" as const, request };
          }
          return { kind: "autonomous" as const };
        });
        if (plan.kind === "response") return plan.response;
        if (plan.kind === "resolve") return resolveAttempt(p, plan.request);
        const backed = policy ? await options.verifyPostpaid(p, method, asset, maxAmount) : false;
        const result = await run(p, (billing, write) =>
          settlement.open(
            billing,
            c.key,
            digest,
            `alw_${crypto.randomUUID()}`,
            body,
            new Date(clock()).toISOString(),
            backed,
            write,
          ),
        );
        return { status: 200, body: result };
      },
    },
    {
      method: "GET",
      path: "/allowances",
      query: ["cursor", "limit", "status", "clientReference"],
      handle: async (c) => {
        const { status, clientReference } = c.query;
        if (
          status &&
          !(["pending", "active", "exhausted", "closing", "closed"] as string[]).includes(status)
        )
          invalid();
        if (clientReference !== undefined) reference(clientReference);
        return page<Allowance>(
          c,
          "allowances",
          "",
          "allowance",
          (a) =>
            (!status || a.status === status) &&
            (clientReference === undefined || a.clientReference === clientReference),
          (a, write) => (write ? a : { ...a, nextAction: null }),
        );
      },
    },
    {
      method: "GET",
      path: "/allowances/:id",
      handle: async (c) => ({
        status: 200,
        body: await run(required(c), function* (billing, write) {
          const a = yield* settlement.allowance(billing, id(c.params.id));
          return write ? a : { ...a, nextAction: null };
        }),
      }),
    },
    {
      method: "POST",
      path: "/allowances/:id/fund",
      body: ["addAmount", "extendSeconds", "extensions"],
      idempotent: true,
      handle: async (c) => {
        const p = required(c);
        ext(c.body.extensions);
        const allowanceId = id(c.params.id);
        const addAmount = c.body.addAmount === undefined ? undefined : amount(c.body.addAmount);
        const extendSeconds =
          c.body.extendSeconds === undefined ? undefined : window(c.body.extendSeconds);
        if (extendSeconds === null) invalid();
        const body = {
          ...(addAmount === undefined ? {} : { addAmount }),
          ...(extendSeconds === undefined ? {} : { extendSeconds }),
        };
        const digest = await keys.digest("settlement-fund", [p.organization, allowanceId, c.body]);
        const plan = await run(p, function* (billing, write) {
          if (!billing) throw new Problem(403, "forbidden");
          const current = yield* settlement.allowance(billing, allowanceId);
          const prior = yield* get<{ attemptId?: string }>("replay", c.key);
          if (prior) {
            if (prior.attemptId) {
              const replay = yield* replayFunding(c.key, digest, "fund", allowanceId);
              if (!replay) throw new Error("Missing funding replay");
              if ("resume" in replay) {
                if (!write) {
                  return {
                    kind: "response" as const,
                    response: {
                      status: 202 as const,
                      body: presentAllowance(current, false),
                      headers: { "Retry-After": "1" },
                    },
                  };
                }
                return { kind: "resolve" as const, request: replay.resume };
              }
              return {
                kind: "response" as const,
                response: { ...replay, body: presentAllowance(replay.body, write) },
              };
            }
            const existing = yield* settlement.fund(
              billing,
              c.key,
              digest,
              allowanceId,
              body,
              new Date(clock()).toISOString(),
              false,
              write,
            );
            return {
              kind: "response" as const,
              response: { status: 200 as const, body: presentAllowance(existing, write) },
            };
          }
          if (!write) throw new Problem(403, "forbidden");
          const policy = settlement.methods.find(
            (m) => m.method === current.method && m.asset === current.asset,
          );
          if (policy && !policy.autonomous) {
            if (!options.funding) throw new Problem(503, "temporarily-unavailable");
            const request: FundingRequest = {
              organization: p.organization,
              allowanceId,
              attemptId: `fat_${crypto.randomUUID()}`,
              method: current.method,
              asset: current.asset,
              amount: addAmount ?? "0",
              kind: "fund",
            };
            yield* beginFund(
              settlement.methods,
              request,
              c.key,
              digest,
              addAmount,
              extendSeconds,
              new Date(clock()).toISOString(),
            );
            return { kind: "resolve" as const, request };
          }
          return { kind: "autonomous" as const, current };
        });
        if (plan.kind === "response") return plan.response;
        if (plan.kind === "resolve") return resolveAttempt(p, plan.request);
        let current = plan.current;
        const requestedAdd = addAmount === undefined ? 0n : moneyAmount(addAmount);
        const maxAttempts = 4;
        for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
          const newCap =
            addAmount === undefined
              ? current.maxAmount
              : decimal(moneyAmount(current.maxAmount) + requestedAdd);
          const backed = await options.verifyPostpaid(p, current.method, current.asset, newCap);
          const step = await run(p, function* (billing, write) {
            const replay = yield* get("replay", c.key);
            if (!replay && backed && billing && write) {
              const latest = yield* settlement.allowance(billing, allowanceId);
              if (latest.method !== current.method || latest.asset !== current.asset) {
                throw new Problem(409, "allowance-state-conflict");
              }
              if (
                (latest.status === "active" || latest.status === "exhausted") &&
                moneyAmount(latest.maxAmount) + requestedAdd > moneyAmount(newCap)
              ) {
                return { kind: "retry" as const, current: latest };
              }
            }
            const funded = yield* settlement.fund(
              billing,
              c.key,
              digest,
              allowanceId,
              body,
              new Date(clock()).toISOString(),
              backed,
              write,
              backed ? newCap : undefined,
            );
            return { kind: "done" as const, result: funded };
          });
          if (step.kind === "done") return { status: 200, body: step.result };
          current = step.current;
        }
        throw new Problem(409, "allowance-state-conflict");
      },
    },
    {
      method: "POST",
      path: "/allowances/:id/close",
      idempotent: true,
      handle: async (c) => {
        const p = required(c),
          allowanceId = id(c.params.id);
        const digest = await keys.digest("settlement-close", [p.organization, allowanceId]);
        const result = await run(p, function* (billing, write) {
          if (!billing) throw new Problem(403, "forbidden");
          const existing = yield* get<Allowance>("allowance", allowanceId);
          if (!existing) throw new Problem(404, "not-found");
          const prior = yield* get<{
            digest: string;
            profile?: string;
            kind?: string;
            id?: string;
          }>("replay", c.key);
          if (prior) {
            if (
              prior.digest !== digest ||
              prior.profile !== "settlement" ||
              prior.kind !== "close" ||
              prior.id !== allowanceId
            )
              throw new Problem(409, "idempotency-conflict");
            return presentAllowance(existing, write);
          }
          if (!write) throw new Problem(403, "forbidden");
          const now = new Date(clock()).toISOString();
          const cancelled = yield* cancelFunding(allowanceId, now, c.key, digest);
          if (cancelled) return cancelled;
          return yield* settlement.close(billing, c.key, digest, allowanceId, now, write);
        });
        return {
          status: result.status === "closed" ? 200 : 202,
          body: result,
          ...(result.status === "closed" ? {} : { headers: { "Retry-After": "1" } }),
        };
      },
    },
    {
      method: "GET",
      path: "/allowances/:id/usage",
      query: ["cursor", "limit", "resourceUid", "from", "to"],
      handle: async (c) => {
        const allowanceId = id(c.params.id),
          { resourceUid, from: rawFrom, to: rawTo } = c.query;
        if (resourceUid !== undefined) id(resourceUid);
        const from = rawFrom !== undefined ? time(rawFrom) : undefined;
        const to = rawTo !== undefined ? time(rawTo) : undefined;
        if (from && to && from > to) invalid();
        const p = required(c);
        await run(p, (billing) => settlement.allowance(billing, allowanceId));
        return page<UsageRecord>(c, `usage:${allowanceId}`, `${allowanceId}:`, "usage", (r) => {
          const recordedAt = parseTimestamp(r.recordedAt)?.canonical ?? r.recordedAt;
          return (
            (!resourceUid || r.resourceUid === resourceUid) &&
            (!from || recordedAt >= from) &&
            (!to || recordedAt < to)
          );
        });
      },
    },
    {
      method: "POST",
      path: "/resources/:uid/billing",
      body: ["allowanceId", "offering", "extensions"],
      idempotent: true,
      generation: true,
      handle: (c) => {
        ext(c.body.extensions);
        id(c.params.uid);
        if (c.body.offering !== undefined) ref(c.body.offering);
        if (c.body.allowanceId !== undefined && c.body.allowanceId !== null) id(c.body.allowanceId);
        return options.switchResource(c);
      },
    },
  ];
}
