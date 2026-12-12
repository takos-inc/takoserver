import { get, type Store } from "../src/storage/transaction.ts";
import {
  fixture,
  operation,
  form,
  key,
  target,
  create,
  rejectCode,
  observed,
} from "./host-contract.ts";
import type { Target, Mutation } from "../src/core/model.ts";

function check(value: unknown, description: string): asserts value {
  if (!value) throw new Error(description);
}
export async function faultContract(store: Store, organization: string) {
  let now = Date.parse("2026-01-01T00:00:00.000Z");
  const { host, principal: p } = await fixture(store, organization, 8, {
    clock: () => now,
    temporaryInputSeconds: 1,
    operationTimeoutSeconds: 4,
  });
  const secrets: string[] = [];
  const recorder: Target = {
    ...target,
    async execute(job, inputs) {
      secrets.push(inputs.key ?? "");
      return {
        status: "succeeded",
        observation: { ...observed(job.spec.value), observedAt: new Date(now).toISOString() },
      };
    },
  };
  const op = operation(
    await host.mutate(p, key("first"), {
      action: "create",
      body: {
        form: form.form,
        name: "record",
        spec: { value: "old" },
        privateInputs: { key: "test-only-private-value" },
      },
    }),
  );
  const uid = op.resourceUid;
  const snapshot = await store.transact(organization, function* () {
    return JSON.stringify([
      yield* get("resource", uid),
      yield* get("replay", key("first")),
      yield* get("outbox", op.id),
    ]);
  });
  check(!snapshot.includes("test-only-private-value"), "encrypted storage and keyed replay");
  await host.dispatch(organization, op.id, recorder);
  const update = (
    generation: number,
    value: string,
    inputs?: Record<string, string>,
  ): Mutation => ({
    action: "update",
    uid,
    generation,
    body: { spec: { value }, ...(inputs ? { privateInputs: inputs } : {}) },
  });
  const change = operation(
    await host.mutate(p, key("replace"), update(1, "new", { key: "new-private-value" })),
  );
  await host.dispatch(organization, change.id, {
    ...target,
    async execute() {
      return { status: "failed", effect: "none", fenced: true };
    },
  });
  const failure = await host.read(p, uid);
  check(
    failure.phase === "error" &&
      failure.lastError?.code === "execution_failed" &&
      failure.confirmed?.generation === 1,
    "last confirmed state survives failure",
  );
  now += 86400000;
  check(
    (await host.maintain(organization)).pruned === 0,
    "keep replay through the exact retention boundary",
  );
  now += 1000;
  check((await host.maintain(organization, 1)).more, "bounded maintenance batch");
  await host.maintain(organization);
  await rejectCode(host.operation(p, change.id), "not-found");
  check(
    (await host.read(p, uid)).lastError?.action === "update",
    "CORE-RES-07 lastError independent of operation retention",
  );
  const retry = operation(await host.mutate(p, key("retry"), update(2, "new")));
  await rejectCode(host.mutate(p, key("retry"), update(2, "new", {})), "idempotency-conflict");
  await host.dispatch(organization, retry.id, recorder);
  check(
    (await host.read(p, uid)).lastError === null &&
      secrets[1] === secrets[0] &&
      secrets[0] === "test-only-private-value",
    "CORE-PRIV-02 preserve on failed replacement",
  );
  const expired = operation(
    await host.mutate(p, key("late"), update(3, "late", { key: "expired" })),
  );
  now += 1100;
  await host.dispatch(organization, expired.id, recorder);
  check(
    secrets.length === 2 &&
      (await host.operation(p, expired.id)).error?.code === "private_inputs_expired",
    "expired staged material never used",
  );
  const clear = operation(await host.mutate(p, key("clear"), update(4, "clear", {})));
  await host.dispatch(organization, clear.id, recorder);
  check(secrets[2] === "", "explicit empty clears previous inputs");
  const uncertain = operation(await host.mutate(p, key("timeout"), update(5, "uncertain")));
  await host.dispatch(organization, uncertain.id, {
    ...target,
    async execute() {
      throw new Error("lost response");
    },
  });
  now += 5000;
  await host.dispatch(organization, uncertain.id, {
    ...recorder,
    async fence() {
      return { status: "unknown" };
    },
  });
  check((await host.operation(p, uncertain.id)).reconciling, "timeout alone cannot end operation");
  await host.dispatch(organization, uncertain.id, {
    ...recorder,
    async fence() {
      return { status: "failed", effect: "unknown", fenced: true };
    },
  });
  const done = await host.operation(p, uncertain.id);
  check(
    done.status === "failed" && !done.reconciling && done.effect === "unknown",
    "CORE-OP-03 fenced terminal timeout",
  );
  const parent = operation(await host.mutate(p, key("parent"), create("parent")));
  await host.dispatch(organization, parent.id, target);
  const link = operation(
    await host.mutate(p, key("link"), {
      action: "update",
      uid,
      generation: 6,
      body: { spec: { value: "linked", parent: { resourceUid: parent.resourceUid } } },
    }),
  );
  const del: Mutation = { action: "delete", uid: parent.resourceUid, generation: 1 };
  await rejectCode(host.mutate(p, key("del"), del), "dependency-conflict");
  await host.dispatch(organization, link.id, {
    ...target,
    async execute() {
      return { status: "failed", effect: "partial", fenced: true };
    },
  });
  await rejectCode(host.mutate(p, key("del"), del), "dependency-conflict");
  const replace = operation(await host.mutate(p, key("unlink"), update(7, "unlink")));
  await host.dispatch(organization, replace.id, target);
  await host.mutate(p, key("del"), del);
}
