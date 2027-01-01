import { createHash } from "node:crypto";
import type { Observation, Resource } from "../../core/model.ts";
import { matchesEdgeCron, type ParsedEdgeCron, parseEdgeCron } from "../cron.ts";
import { EDGE_REQUESTS_METER, type EdgeV2MeterCollector } from "../meters.ts";
import { type CronPort, customerText, EdgeV2PortError, type PortContext } from "../ports.ts";

export interface EdgeV2ScheduledController {
  readonly scheduledTime: number;
  readonly cron: string;
  noRetry(): void;
}

export interface EdgeV2ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

export type ScheduledHandler = (
  controller: EdgeV2ScheduledController,
  ctx: EdgeV2ExecutionContext,
) => Promise<void> | void;

interface CronRecord {
  readonly organization: string;
  readonly uid: string;
  readonly workerUid: string;
  readonly parsed: ParsedEdgeCron;
  paused: boolean;
  lastFiredMinuteMs: number | null;
}

const observedOf = (active: boolean, cron: string) => ({
  exists: true,
  active,
  cron,
  capabilities: { automaticRetryOnError: false, vixieDomDowUnion: true },
});

export interface SelfHostCronOptions {
  readonly meters?: EdgeV2MeterCollector;
  readonly now?: () => number;
  readonly hasScheduledHandler?: (
    organization: string,
    workerUid: string,
  ) => Promise<boolean> | boolean;
}

export interface SelfHostCronPort extends CronPort {
  pause(organization: string, resourceUid?: string): void;
  resume(organization: string, resourceUid?: string): void;
  /** Evaluates all active cron triggers at `atMs` (UTC minute), never replaying missed ticks. */
  tick(
    atMs: number,
    dispatch: (
      organization: string,
      workerUid: string,
      controller: EdgeV2ScheduledController,
      ctx: EdgeV2ExecutionContext,
    ) => Promise<void> | void,
  ): Promise<
    Array<{ organization: string; resourceUid: string; workerUid: string; noRetry: boolean }>
  >;
}

export function createSelfHostCronPort(options: SelfHostCronOptions = {}): SelfHostCronPort {
  const now = options.now ?? Date.now;
  const triggers = new Map<string, CronRecord>();
  const key = (org: string, uid: string) => `${org}\0${uid}`;
  const triggerIdFor = (org: string, uid: string) =>
    `crn_${createHash("sha256").update(`${org}\0${uid}`).digest("hex").slice(0, 16)}`;

  return {
    pause(organization: string, resourceUid?: string) {
      for (const record of triggers.values()) {
        if (record.organization !== organization) continue;
        if (resourceUid !== undefined && record.uid !== resourceUid) continue;
        record.paused = true;
      }
    },

    resume(organization: string, resourceUid?: string) {
      const currentMinute = Math.floor(now() / 60_000) * 60_000;
      for (const record of triggers.values()) {
        if (record.organization !== organization) continue;
        if (resourceUid !== undefined && record.uid !== resourceUid) continue;
        record.paused = false;
        // Advance watermark to just before current minute so paused ticks are never replayed.
        if (
          record.lastFiredMinuteMs === null ||
          record.lastFiredMinuteMs < currentMinute - 60_000
        ) {
          record.lastFiredMinuteMs = currentMinute - 60_000;
        }
      }
    },

    async tick(atMs, dispatch) {
      const minuteMs = Math.floor(atMs / 60_000) * 60_000;
      const fired: Array<{
        organization: string;
        resourceUid: string;
        workerUid: string;
        noRetry: boolean;
      }> = [];

      for (const record of triggers.values()) {
        if (record.paused) continue;
        if (record.lastFiredMinuteMs !== null && minuteMs <= record.lastFiredMinuteMs) continue;
        if (!matchesEdgeCron(record.parsed, minuteMs)) continue;

        record.lastFiredMinuteMs = minuteMs;
        let noRetryCalled = false;
        const background: Promise<unknown>[] = [];
        const controller: EdgeV2ScheduledController = {
          scheduledTime: minuteMs,
          cron: record.parsed.expression,
          noRetry() {
            noRetryCalled = true;
          },
        };
        const execCtx: EdgeV2ExecutionContext = {
          waitUntil(promise: Promise<unknown>) {
            background.push(Promise.resolve(promise));
          },
          passThroughOnException() {},
        };

        options.meters?.record(record.organization, record.uid, EDGE_REQUESTS_METER, 1, minuteMs);
        await dispatch(record.organization, record.workerUid, controller, execCtx);
        if (background.length > 0) await Promise.allSettled(background);
        fired.push({
          organization: record.organization,
          resourceUid: record.uid,
          workerUid: record.workerUid,
          noRetry: noRetryCalled,
        });
      }

      return fired;
    },

    async upsert(ctx: PortContext): Promise<Observation> {
      const workerUid = (ctx.job.spec.worker as { resourceUid: string }).resourceUid;
      const cronExpr = String(ctx.job.spec.cron ?? "");
      const parsed = parseEdgeCron(cronExpr);
      if (!parsed) {
        throw new EdgeV2PortError(
          "invalid_cron_expression",
          customerText`The cron expression is not a valid 5-field UTC expression`,
        );
      }
      if (options.hasScheduledHandler) {
        const ok = await options.hasScheduledHandler(ctx.job.organization, workerUid);
        if (!ok) {
          throw new EdgeV2PortError(
            "worker_missing_scheduled_handler",
            customerText`Worker ${workerUid} does not export a scheduled handler`,
          );
        }
      }
      const existing = triggers.get(key(ctx.job.organization, ctx.job.resourceUid));
      triggers.set(key(ctx.job.organization, ctx.job.resourceUid), {
        organization: ctx.job.organization,
        uid: ctx.job.resourceUid,
        workerUid,
        parsed,
        paused: existing?.paused ?? false,
        lastFiredMinuteMs: existing?.lastFiredMinuteMs ?? null,
      });
      return {
        observed: observedOf(!(existing?.paused ?? false), cronExpr),
        output: {
          triggerId: triggerIdFor(ctx.job.organization, ctx.job.resourceUid),
          cron: cronExpr,
        },
        observedAt: new Date(ctx.now()).toISOString(),
      };
    },

    async remove(ctx: PortContext): Promise<void> {
      triggers.delete(key(ctx.job.organization, ctx.job.resourceUid));
    },

    async observe(organization: string, resource: Resource): Promise<Observation> {
      const record = triggers.get(key(organization, resource.uid));
      if (!record) {
        return {
          observed: { exists: false },
          output: {},
          observedAt: new Date(now()).toISOString(),
        };
      }
      return {
        observed: observedOf(!record.paused, record.parsed.expression),
        output: {
          triggerId: triggerIdFor(organization, resource.uid),
          cron: record.parsed.expression,
        },
        observedAt: new Date(now()).toISOString(),
      };
    },
  };
}
