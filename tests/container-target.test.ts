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
