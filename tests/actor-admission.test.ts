import { expect, test } from "bun:test";
import { createActorTarget, type ActorPreparation } from "../src/edge/actor-target.ts";
import { ACTOR_NAMESPACE_FORM } from "../src/edge/actor-form.ts";
import { applicationFixture, ref } from "./application-fixture.ts";
import { memoryStore } from "./memory.ts";

function fixture(
  options: { actorClasses?: (plan: { spec: Record<string, unknown> }) => string[] } = {},
) {
  let preparation: ActorPreparation = "no-deployment";
  const actor = createActorTarget({
    organization: "application-owner",
    store: memoryStore(),
    runtime: {
      async observe() {
        return { activeActorCount: 0, pendingAlarmCount: 0, openSocketCount: 0 };
      },
      async retire() {
        return true;
      },
    },
    async prepare() {
      return preparation;
    },
  });
  return applicationFixture(() => ({
    actor,
    prepared: async (plan) => ({
      fingerprint: plan.fingerprint,
      handlers: plan.spec.handlers as string[],
      actorClasses: options.actorClasses?.(plan) ?? [],
      workflowClasses: [],
      closureSha256: "a".repeat(64),
      implementationSha256: "b".repeat(64),
    }),
  })).then((host) => ({
    host,
    setPreparation: (value: ActorPreparation) => (preparation = value),
  }));
}

test("ActorNamespace admission enforces uniqueness and reference deletion protection", async () => {
  const { host: f } = await fixture();
  const worker = await f.newWorker();
  const spec = { worker: ref(worker), className: "Counter" };
  const pending = await f.accept(ACTOR_NAMESPACE_FORM, spec);
  await expect(f.accept(ACTOR_NAMESPACE_FORM, spec)).rejects.toMatchObject({
    code: "dependency-conflict",
  });
  expect(await f.dispatch(pending)).toMatchObject({ status: "succeeded" });
  const namespace = pending.resourceUid;

  await expect(f.accept(ACTOR_NAMESPACE_FORM, spec)).rejects.toMatchObject({
    code: "dependency-conflict",
  });
  await expect(f.remove(worker)).rejects.toMatchObject({ code: "dependency-conflict" });

  await f.remove(namespace);
  await f.install(ACTOR_NAMESPACE_FORM, spec);
});

test("ActorNamespace admission checks the class proof for every weighted Version", async () => {
  const { host: f } = await fixture({
    actorClasses: (plan) =>
      (plan.spec.vars as Record<string, unknown> | undefined)?.CLASS_PROOF === "missing"
        ? []
        : ["Counter"],
  });
  const worker = await f.newWorker();
  const verified = await f.version(worker);
  const unverified = await f.version(worker, { vars: { CLASS_PROOF: "missing" } });
  const deployment = await f.deploy(worker, verified, unverified);
  await f.grant(worker, deployment);

  await expect(
    f.accept(ACTOR_NAMESPACE_FORM, { worker: ref(worker), className: "Counter" }),
  ).rejects.toMatchObject({ code: "dependency-conflict" });
});

test("a no-effect failed initial operation releases its ActorNamespace uniqueness claim", async () => {
  const { host: f, setPreparation } = await fixture();
  const worker = await f.newWorker();
  const spec = { worker: ref(worker), className: "Counter" };
  setPreparation("class-abi-mismatch");

  const failed = await f.accept(ACTOR_NAMESPACE_FORM, spec);
  const outcome = await f.dispatch(failed);
  expect(outcome).toMatchObject({ status: "failed", effect: "none" });

  setPreparation("no-deployment");
  await f.install(ACTOR_NAMESPACE_FORM, spec);
});
