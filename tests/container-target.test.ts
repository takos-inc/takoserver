import { expect, test } from "bun:test";
import type { Job } from "../src/core/model.ts";
import { CONTAINER_FORM } from "../src/edge/container-form.ts";
import {
  createContainerTarget,
  type ContainerExecutionPlan,
  type ContainerRuntimePort,
} from "../src/edge/container-target.ts";
import { memoryStore } from "./memory.ts";

const organization = "container-tests";
const spec = (revision: string, digest = "a") => ({
  image: `registry.example.test/app@sha256:${digest.repeat(64)}`,
  httpPort: 8080,
  healthPath: "/ready",
  workloadRevision: revision,
  environment: {},
  requiredSensitiveVars: [],
  outboundInternet: false,
});
const job = (
  action: Job["action"],
  generation: number,
  revision = `r${generation}`,
  digest = "a",
): Job => ({
  organization,
  form: CONTAINER_FORM,
  resourceUid: "container_1",
  operationId: `op_${action}_${generation}`,
  action,
  generation,
  spec: spec(revision, digest),
});

function fixture() {
  const store = memoryStore();
  let tick = 1000;
  let healthy = true,
    retire = true,
    references = false,
    loseSwitchAck = false,
    validMeter = true,
    expireSecrets = false;
  const native = {
    route: "open" as "open" | "closed",
    closedAtMillis: null as number | null,
    serving: null as null | {
      generation: number;
      executableDigest: string;
      healthy: boolean;
      switchedAtMillis: number;
    },
    executions: new Map<number, boolean>(),
    starts: [] as number[],
    retirements: [] as { generation: number; deadline: number }[],
    releases: [] as number[],
  };
  const port: ContainerRuntimePort = {
    resolveImage: async (_job, value) => ({
      executableDigest: value.image.slice(value.image.indexOf("@") + 1),
      imageRef: "image_ref",
    }),
    stageSecrets: async () => {
      if (expireSecrets)
        throw Object.assign(new Error("expired"), { code: "private_inputs_expired" });
      return "secret_ref";
    },
    start: async (plan: ContainerExecutionPlan) => {
      native.starts.push(plan.job.generation);
      native.executions.set(plan.job.generation, true);
    },
    probe: async () => healthy,
    switch: async (plan) => {
      native.serving = {
        generation: plan.job.generation,
        executableDigest: plan.executableDigest,
        healthy: true,
        switchedAtMillis: tick,
      };
      if (loseSwitchAck) {
        loseSwitchAck = false;
        throw new Error("lost switch ACK");
      }
    },
    close: async () => {
      native.route = "closed";
      native.closedAtMillis ??= tick;
      native.serving = null;
    },
    inspect: async () => ({
      route: native.route,
      closedAtMillis: native.closedAtMillis,
      serving: native.serving,
      executions: [...native.executions].map(([generation, physicallyPresent]) => ({
        generation,
        physicallyPresent,
      })),
    }),
    retire: async (_uid, generation, deadlineMillis) => {
      native.retirements.push({ generation, deadline: deadlineMillis });
      if (!retire) return null;
      native.executions.set(generation, false);
      return tick;
    },
    release: async (_uid, generation) => {
      native.releases.push(generation);
      return true;
    },
    fence: async () => true,
    noReferences: async () => !references,
    meter: async () => ({ runningMillis: validMeter ? 1 : -1, ingressBytes: 2, egressBytes: 3 }),
  };
  const open = () => createContainerTarget({ store, organization, port, now: () => tick });
  return {
    open,
    native,
    port,
    setHealthy: (v: boolean) => {
      healthy = v;
    },
    setRetire: (v: boolean) => {
      retire = v;
    },
    setMeter: (v: boolean) => {
      validMeter = v;
    },
    expireSecrets: () => {
      expireSecrets = true;
    },
    setReferences: (v: boolean) => {
      references = v;
    },
    loseSwitchAck: () => {
      loseSwitchAck = true;
    },
    advance: (ms: number) => {
      tick += ms;
    },
  };
}

test("CREATE is durable, idempotent, and never advertises a native endpoint", async () => {
  const f = fixture(),
    target = f.open();
  const create = job("create", 1);
  expect(await target.execute(create, {})).toMatchObject({
    status: "succeeded",
    observation: { observed: { ready: true, servingGeneration: 1 }, output: {} },
  });
  expect(await f.open().reconcile(create)).toMatchObject({ status: "succeeded" });
  expect(f.native.starts).toEqual([1]);
  expect(
    await target.observe(organization, { uid: "container_1", form: CONTAINER_FORM } as never),
  ).toMatchObject({ observed: { ready: true, servingGeneration: 1 } });
});

test("failed update retains old serving and successful cutover retires it within the separate 30 second deadline", async () => {
  const f = fixture();
  await f.open().execute(job("create", 1), {});
  f.setHealthy(false);
  expect(await f.open().execute(job("update", 2, "bad", "b"), {})).toMatchObject({
    status: "failed",
    effect: "none",
    code: "health_failed",
    observation: { observed: { servingGeneration: 1 } },
  });
  expect(f.native.serving?.generation).toBe(1);
  expect(f.native.retirements[0]?.generation).toBe(2);
  f.setHealthy(true);
  expect(await f.open().execute(job("update", 3, "good", "c"), {})).toMatchObject({
    status: "succeeded",
    observation: { observed: { servingGeneration: 3 } },
  });
  expect(f.native.retirements.at(-1)).toEqual({ generation: 1, deadline: 31_000 });
});

test("lost switch ACK is reconciled from durable intent without a second switch or request replay", async () => {
  const f = fixture();
  await f.open().execute(job("create", 1), {});
  f.loseSwitchAck();
  const update = job("update", 2, "new", "b");
  expect(await f.open().execute(update, {})).toEqual({ status: "unknown" });
  expect(f.native.serving?.generation).toBe(2);
  expect(await f.open().reconcile(update)).toMatchObject({
    status: "succeeded",
    observation: { observed: { servingGeneration: 2 } },
  });
  expect(f.native.retirements.at(-1)?.generation).toBe(1);
});

test("DELETE refuses references and remains pending until physical retirement proof", async () => {
  const f = fixture();
  await f.open().execute(job("create", 1), {});
  f.setReferences(true);
  expect(await f.open().execute(job("delete", 2), {})).toMatchObject({
    status: "failed",
    code: "dependency_conflict",
  });
  expect(f.native.route).toBe("open");
  f.setReferences(false);
  f.setRetire(false);
  const deletion = job("delete", 3);
  expect(await f.open().execute(deletion, {})).toEqual({ status: "unknown" });
  expect(f.native.route).toBe("closed");
  f.setRetire(true);
  expect(await f.open().reconcile(deletion)).toMatchObject({
    status: "succeeded",
    observation: { observed: { ready: false } },
  });
  expect(f.native.releases).toContain(1);
});

test("expired cutover records partial cleanup failure and later PUT repairs the same UID", async () => {
  const f = fixture();
  await f.open().execute(job("create", 1), {});
  f.setRetire(false);
  const update = job("update", 2, "new", "b");
  expect(await f.open().execute(update, {})).toEqual({ status: "unknown" });
  f.advance(30_001);
  expect(await f.open().fence?.(update)).toMatchObject({
    status: "failed",
    effect: "partial",
    code: "cleanup_failed",
  });
  expect(f.native.serving?.generation).toBe(2);
  f.setRetire(true);
  expect(await f.open().execute(job("update", 3, "repair", "c"), {})).toMatchObject({
    status: "succeeded",
  });
  expect(f.native.retirements.map((row) => row.generation)).toContain(1);
  expect(f.native.retirements.map((row) => row.generation)).toContain(2);
});

test("failed DELETE can be repaired with a new operation after its original deadline", async () => {
  const f = fixture();
  await f.open().execute(job("create", 1), {});
  f.setRetire(false);
  const deletion = job("delete", 2);
  expect(await f.open().execute(deletion, {})).toEqual({ status: "unknown" });
  f.advance(30_001);
  expect(await f.open().fence?.(deletion)).toMatchObject({
    status: "failed",
    effect: "partial",
    code: "cleanup_failed",
  });
  f.setRetire(true);
  expect(await f.open().execute(job("delete", 3), {})).toMatchObject({ status: "succeeded" });
});

test("missing native meter proof leaves CREATE pending instead of claiming success", async () => {
  const f = fixture();
  f.setMeter(false);
  const create = job("create", 1);
  expect(await f.open().execute(create, {})).toEqual({ status: "unknown" });
  f.setMeter(true);
  expect(await f.open().reconcile(create)).toMatchObject({ status: "succeeded" });
});

test("expired temporary private inputs fail with the Core code and no serving execution", async () => {
  const f = fixture();
  f.expireSecrets();
  const create = { ...job("create", 1), spec: { ...spec("r1"), requiredSensitiveVars: ["TOKEN"] } };
  expect(await f.open().execute(create, { TOKEN: "private" })).toMatchObject({
    status: "failed",
    effect: "none",
    code: "private_inputs_expired",
  });
  expect(f.native.serving).toBeNull();
});

test("a typed loss after a switch cannot retire the new serving generation", async () => {
  const f = fixture();
  await f.open().execute(job("create", 1), {});
  const update = job("update", 2, "second", "b");
  const switchOnce = f.port.switch;
  let calls = 0;
  f.port.switch = async (plan) => {
    calls++;
    await switchOnce(plan);
    throw Object.assign(new Error("lost published reply"), { code: "health_failed" });
  };
  expect(await f.open().execute(update, {})).toEqual({ status: "unknown" });
  expect(f.native.executions.get(2)).toBe(true);
  expect(f.native.retirements).toEqual([]);
  expect(f.native.releases).toEqual([]);
  expect(await f.open().reconcile(update)).toMatchObject({
    status: "succeeded",
    observation: { observed: { servingGeneration: 2 } },
  });
  expect(calls).toBe(1);
  expect(f.native.releases).toEqual([1]);
});

test("a failed probe stays rejected across interrupted cleanup and a later healthy probe", async () => {
  const f = fixture();
  await f.open().execute(job("create", 1), {});
  const update = job("update", 2, "bad", "b");
  f.setHealthy(false);
  f.setRetire(false);
  expect(await f.open().execute(update, {})).toEqual({ status: "unknown" });
  expect(f.native.serving?.generation).toBe(1);
  f.advance(912);
  f.setRetire(true);
  f.setHealthy(true);
  const rejected = await f.open().reconcile(update);
  expect(rejected).toMatchObject({
    status: "failed",
    effect: "none",
    code: "health_failed",
    observation: { observed: { servingGeneration: 1 } },
  });
  expect(await f.open().reconcile(update)).toEqual(rejected);
  expect(f.native.starts).toEqual([1, 2]);
  expect(f.native.retirements).toEqual([
    { generation: 2, deadline: 31_000 },
    { generation: 2, deadline: 31_000 },
  ]);
  expect(f.native.releases).toEqual([2]);
  expect(f.native.serving?.generation).toBe(1);
});

test("a stale failing probe after another delivery has published must leave the published guest intact", async () => {
  const f = fixture();
  await f.open().execute(job("create", 1), {});
  const update = job("update", 2, "second", "b");
  const entered = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<boolean>();
  let calls = 0;
  f.port.probe = async () => {
    if (++calls > 1) return true;
    entered.resolve();
    return reply.promise;
  };
  const first = f.open().execute(update, {});
  await entered.promise;
  const published = await f.open().reconcile(update);
  expect(published.status).toBe("succeeded");
  reply.resolve(false);
  await first;
  expect(f.native.executions.get(2)).toBe(true);
  expect(f.native.releases).toEqual([1]);
  expect(await f.open().reconcile(update)).toEqual(published);
});

test("meter interruption on rejected cleanup cannot restart a rejected generation", async () => {
  const f = fixture();
  const create = job("create", 1);
  f.setHealthy(false);
  f.setMeter(false);
  expect(await f.open().execute(create, {})).toEqual({ status: "unknown" });
  f.setMeter(true);
  f.setHealthy(true);
  f.advance(31_000);
  const outcome = await f.open().reconcile(create);
  expect(outcome).toMatchObject({ status: "failed", code: "health_failed", effect: "none" });
  expect(f.native.starts).toEqual([1]);
  expect(f.native.serving).toBeNull();
  expect(f.native.retirements).toEqual([{ generation: 1, deadline: 31_000 }]);
  expect(f.native.releases).toEqual([1]);
});

test("fencing never reuses the receipt or backend of a different job", async () => {
  const f = fixture();
  const create = job("create", 1);
  expect((await f.open().execute(create, {})).status).toBe("succeeded");
  let fences = 0;
  f.port.fence = async () => {
    fences++;
    return true;
  };
  for (const other of [
    { ...create, resourceUid: "other" },
    { ...create, organization: "elsewhere", operationId: "different" },
    { ...create, operationId: "different", form: "foreign" },
    { ...create, generation: 4 },
  ]) {
    await expect(f.open().fence?.(other)).rejects.toThrow();
  }
  expect(fences).toBe(0);
});

test("fencing an undelivered request never starts, publishes or closes a route", async () => {
  const f = fixture();
  const create = job("create", 1);
  expect(await f.open().fence?.(create)).toMatchObject({
    status: "failed",
    effect: "none",
    code: "execution_failed",
  });
  expect(f.native.starts).toEqual([]);
  expect(f.native.serving).toBeNull();
  expect(await f.open().execute(create, {})).toMatchObject({ status: "failed" });
  const live = fixture();
  await live.open().execute(create, {});
  const removal = job("delete", 2);
  expect(await live.open().fence?.(removal)).toMatchObject({
    status: "failed",
    effect: "none",
    code: "execution_failed",
  });
  expect(live.native.serving?.generation).toBe(1);
  expect(live.native.route).toBe("open");
  expect(live.native.retirements).toEqual([]);
});

test("a lost fence response leaves only cleanup available after an unacknowledged start", async () => {
  const f = fixture();
  const create = job("create", 1);
  const start = f.port.start;
  f.port.start = async (plan) => {
    await start(plan);
    throw new Error("lost start ACK");
  };
  expect(await f.open().execute(create, {})).toEqual({ status: "unknown" });
  f.port.start = start;
  f.port.fence = async () => false;
  expect(await f.open().fence?.(create)).toEqual({ status: "unknown" });
  expect(await f.open().reconcile(create)).toEqual({ status: "unknown" });
  expect(f.native.releases).toEqual([]);
  f.port.fence = async () => true;
  expect(await f.open().reconcile(create)).toMatchObject({
    status: "failed",
    code: "execution_failed",
    effect: "none",
  });
  expect(f.native.starts).toEqual([1]);
  expect(f.native.serving).toBeNull();
  expect(f.native.releases).toEqual([1]);
});

test("a fence reads back an uncertain switch and never creates a fresh switch", async () => {
  for (const applied of [true, false]) {
    const f = fixture();
    await f.open().execute(job("create", 1), {});
    const update = job("update", 2, "second", "b");
    let calls = 0;
    const switchTo = f.port.switch;
    f.port.switch = async (plan) => {
      calls++;
      if (applied) await switchTo(plan);
      throw new Error("unacknowledged");
    };
    expect(await f.open().execute(update, {})).toEqual({ status: "unknown" });
    const result = await f.open().fence?.(update);
    expect(result?.status).toBe(applied ? "succeeded" : "failed");
    expect(calls).toBe(1);
    expect(f.native.serving?.generation).toBe(applied ? 2 : 1);
    expect(f.native.releases).toEqual([applied ? 1 : 2]);
  }
});

test("after cutover a missing old meter preserves its original stop proof across restart", async () => {
  const f = fixture();
  await f.open().execute(job("create", 1), {});
  const update = job("update", 2, "second", "b");
  f.setMeter(false);
  expect(await f.open().execute(update, {})).toEqual({ status: "unknown" });
  expect(f.native.releases).toEqual([]);
  f.setMeter(true);
  f.advance(31_000);
  expect(await f.open().reconcile(update)).toMatchObject({ status: "succeeded" });
  expect(f.native.retirements).toEqual([{ generation: 1, deadline: 31_000 }]);
  expect(f.native.releases).toEqual([1]);
});

test("losing release acknowledgement never measures again after the original stop", async () => {
  const f = fixture();
  await f.open().execute(job("create", 1), {});
  const deletion = job("delete", 2);
  const meter = f.port.meter;
  const release = f.port.release;
  let samples = 0;
  f.port.meter = async (uid, generation) => {
    if (++samples !== 1) throw new Error("no live counter after release");
    return meter(uid, generation);
  };
  f.port.release = async (uid, generation) => {
    if (f.native.releases.includes(generation)) return true;
    await release(uid, generation);
    throw new Error("lost release ACK");
  };
  expect(await f.open().execute(deletion, {})).toEqual({ status: "unknown" });
  f.advance(90_000);
  expect(await f.open().reconcile(deletion)).toMatchObject({ status: "succeeded" });
  expect(samples).toBe(1);
  expect(f.native.releases).toEqual([1]);
});

test("an active serving generation is not a missed cleanup when only measurement is pending", async () => {
  const f = fixture();
  f.setMeter(false);
  const create = job("create", 1);
  expect(await f.open().execute(create, {})).toEqual({ status: "unknown" });
  f.advance(31_000);
  expect(await f.open().fence?.(create)).toEqual({ status: "unknown" });
  f.setMeter(true);
  expect((await f.open().reconcile(create)).status).toBe("succeeded");
  expect(f.native.retirements).toEqual([]);
});

test("a failed candidate still running at its cleanup deadline stays attributed for a repair", async () => {
  const f = fixture();
  await f.open().execute(job("create", 1), {});
  f.setHealthy(false);
  f.setRetire(false);
  const update = job("update", 2, "denied", "b");
  expect(await f.open().execute(update, {})).toEqual({ status: "unknown" });
  f.advance(30_001);
  expect(await f.open().fence?.(update)).toMatchObject({
    status: "failed",
    effect: "partial",
    code: "cleanup_failed",
  });
  expect(f.native.serving?.generation).toBe(1);
  expect(f.native.releases).toEqual([]);
  f.setRetire(true);
  f.setHealthy(true);
  expect(await f.open().execute(job("update", 3, "repair", "c"), {})).toMatchObject({
    status: "succeeded",
  });
  expect([...f.native.releases].sort()).toEqual([1, 2]);
  expect(f.native.starts).toEqual([1, 2, 3]);
});

test("a physically verified stop after the deadline fails the original switch and can be repaired", async () => {
  const f = fixture();
  await f.open().execute(job("create", 1), {});
  const update = job("update", 2, "second", "b");
  f.setRetire(false);
  expect(await f.open().execute(update, {})).toEqual({ status: "unknown" });
  f.advance(30_001);
  f.setRetire(true);
  const failure = await f.open().fence?.(update);
  if (!failure) throw new Error("Missing fencing result");
  expect(failure).toMatchObject({
    status: "failed",
    fenced: true,
    effect: "partial",
    code: "cleanup_failed",
  });
  expect(f.native.serving?.generation).toBe(2);
  expect(f.native.releases).toEqual([]);
  expect((await f.open().execute(job("delete", 3), {})).status).toBe("succeeded");
  expect(f.native.releases).toEqual([1, 2]);
  expect(await f.open().reconcile(update)).toEqual(failure);
  expect(f.native.retirements.filter((v) => v.generation === 1).map((v) => v.deadline)).toEqual([
    31_000, 31_000,
  ]);
});

test("late metering and DELETE replay do not release a previous generation twice", async () => {
  const f = fixture();
  await f.open().execute(job("create", 1), {});
  const update = job("update", 2, "updated", "b");
  const meter = f.port.meter;
  f.port.meter = async (uid, generation) => {
    if (generation === 2) throw new Error("delayed evidence");
    return meter(uid, generation);
  };
  expect(await f.open().execute(update, {})).toEqual({ status: "unknown" });
  expect(f.native.releases).toEqual([1]);
  f.advance(30_001);
  f.port.meter = meter;
  expect((await f.open().reconcile(update)).status).toBe("succeeded");
  expect((await f.open().execute(job("delete", 3), {})).status).toBe("succeeded");
  expect(f.native.releases).toEqual([1, 2]);
  expect(f.native.retirements.map((v) => v.generation)).toEqual([1, 2]);
});

test("retirement never releases an execution still observed as present", async () => {
  const f = fixture();
  await f.open().execute(job("create", 1), {});
  const stop = f.port.retire;
  f.port.retire = async () => 1000;
  const deletion = job("delete", 2);
  expect(await f.open().execute(deletion, {})).toEqual({ status: "unknown" });
  expect(f.native.releases).toEqual([]);
  f.port.retire = stop;
  expect((await f.open().reconcile(deletion)).status).toBe("succeeded");
});

test("a close that lost its acknowledgement is only inspected after fencing", async () => {
  for (const applied of [false, true]) {
    const f = fixture();
    await f.open().execute(job("create", 1), {});
    const original = f.port.close;
    let closes = 0;
    f.port.close = async (j) => {
      closes++;
      if (applied) await original(j);
      throw new Error("lost close reply");
    };
    const deletion = job("delete", 2);
    expect(await f.open().execute(deletion, {})).toEqual({ status: "unknown" });
    const result = await f.open().fence?.(deletion);
    expect(result?.status).toBe(applied ? "succeeded" : "failed");
    expect(closes).toBe(1);
    expect(f.native.route).toBe(applied ? "closed" : "open");
    expect(f.native.releases).toEqual(applied ? [1] : []);
  }
});
