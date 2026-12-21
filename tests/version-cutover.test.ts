import { expect, test } from "bun:test";
import { versionSelectionStopped, type FetchPlan } from "../src/edge/index.ts";
import type { Job } from "../src/core/model.ts";
import { ACTIVE, type Active } from "../src/edge/selector-state.ts";
import { WORKER_DEPLOYMENT_FORM, WORKER_VERSION_FORM } from "../src/edge/static-forms.ts";
import { get } from "../src/storage/transaction.ts";
import {
  applicationFixture,
  compiler,
  distribution,
  organization,
  principal,
} from "./application-fixture.ts";

async function setup() {
  let duringInspection = async () => {};
  let stops = 0;
  const plans = new Map<string, FetchPlan>();
  let complete = false;
  const f = await applicationFixture(() => ({
    async prepared(plan) {
      plans.set(plan.versionUid, plan);
      return compiler(plan);
    },
    lifecycle: {
      async inspect(plan) {
        const result = compiler(plan);
        await duringInspection();
        return result;
      },
      async retire() {
        stops++;
        return complete;
      },
    },
  }));
  const worker = await f.newWorker();
  const first = await f.version(worker);
  const next = await f.version(worker);
  const deployment = await f.deploy(worker, first);
  const spec = (await f.host.read(principal, next)).spec;
  const remove: Job = {
    organization,
    operationId: crypto.randomUUID(),
    resourceUid: next,
    form: WORKER_VERSION_FORM,
    action: "delete",
    generation: 2,
    spec,
  };
  const replace: Job = {
    organization,
    operationId: crypto.randomUUID(),
    resourceUid: deployment,
    form: WORKER_DEPLOYMENT_FORM,
    action: "update",
    generation: 2,
    spec: distribution(worker, [next]),
  };
  const selected = () =>
    f.plane.selector.transact(f.plane.partition, () => get<Active>(ACTIVE, worker));
  return {
    worker,
    stopped(changes: Partial<FetchPlan> = {}) {
      const plan = plans.get(next);
      if (!plan) throw Error("Missing plan");
      return f.plane.selector.transact(f.plane.partition, () =>
        versionSelectionStopped({ ...plan, ...changes }),
      );
    },
    target: f.target,
    remove,
    replace,
    selected,
    first,
    next,
    stops: () => stops,
    finish() {
      complete = true;
    },
    interrupt(fn: () => Promise<void>) {
      duringInspection = fn;
    },
  };
}

test("a pending Version deletion fences a previously inspected cutover and preserves the prior route", async () => {
  const f = await setup();
  expect(await f.stopped()).toBe(false);
  f.interrupt(async () => {
    expect(await f.target.execute(f.remove, {})).toEqual({ status: "unknown" });
  });
  const result = await f.target.execute(f.replace, {});
  expect(await f.stopped()).toBe(true);
  for (const field of [
    "organization",
    "workerUid",
    "versionUid",
    "bundleUid",
    "manifestSha256",
    "fingerprint",
  ]) {
    expect(await f.stopped({ [field]: "other" })).toBe(false);
  }
  expect(result).toEqual({ status: "failed", effect: "none", fenced: true });
  expect((await f.selected())?.versions).toEqual([{ resourceUid: f.first, weight: 10000 }]);
  f.finish();
  expect((await f.target.reconcile(f.remove)).status).toBe("succeeded");
  expect(await f.stopped()).toBe(false);
  expect(await f.target.execute(f.replace, {})).toEqual(result);
  expect(f.stops()).toBe(2);
});

test("a published Version cannot be retired by a late delete while still selected", async () => {
  const f = await setup();
  expect((await f.target.execute(f.replace, {})).status).toBe("succeeded");
  f.finish();
  const denied = { status: "failed", effect: "none", fenced: true } as const;
  expect(await f.target.execute(f.remove, {})).toEqual(denied);
  expect(f.stops()).toBe(0);
  expect((await f.selected())?.versions).toEqual([{ resourceUid: f.next, weight: 10000 }]);
  const rollback: Job = {
    ...f.replace,
    operationId: crypto.randomUUID(),
    generation: 3,
    spec: distribution(f.worker, [f.first]),
  };
  expect((await f.target.execute(rollback, {})).status).toBe("succeeded");
  expect(await f.target.reconcile(f.remove)).toEqual(denied);
  expect(await f.target.execute(f.remove, {})).toEqual(denied);
  const retry = { ...f.remove, operationId: crypto.randomUUID(), generation: 3 };
  expect((await f.target.execute(retry, {})).status).toBe("succeeded");
  expect(f.stops()).toBe(1);
});
