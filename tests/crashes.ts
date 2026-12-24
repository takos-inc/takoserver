import { type ChildProcess, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { withPostgres } from "../scripts/postgres-test.ts";
import type { Evidence, Job, Operation, Resource, Target } from "../src/core/model.ts";
import type { Store, Transaction } from "../src/storage/transaction.ts";
import { create, fixture, key, operation } from "./host-contract.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function waitForReady(child: ChildProcess, expected: string): Promise<void> {
  if (!child.stdout) throw new Error("crash child stdout is unavailable");
  const lines = createInterface({ input: child.stdout });
  let timer: ReturnType<typeof setTimeout>;
  await new Promise<void>((resolve, reject) => {
    const fail = (message: string) => {
      clearTimeout(timer);
      lines.close();
      reject(new Error(message));
    };
    timer = setTimeout(() => fail(`timed out waiting for ${expected}`), 15_000);
    child.once("error", () => fail("crash child failed to start"));
    child.once("exit", (code, signal) =>
      fail(`crash child exited before ${expected}: ${code ?? signal}`),
    );
    lines.on("line", (line) => {
      if (line === expected) {
        clearTimeout(timer);
        lines.close();
        resolve();
      }
    });
  });
}

async function killOwned(child: ChildProcess): Promise<void> {
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("SIGKILL child did not exit within 5 seconds")),
        5_000,
      );
      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
    },
  );
  if (!child.kill("SIGKILL")) throw new Error("failed to SIGKILL the owned crash-test child");
  const result = await exited;
  assert(result.signal === "SIGKILL", `expected SIGKILL, got ${result.signal ?? result.code}`);
}

function launch(
  stage: string,
  organization: string,
  operationId: string,
  url: string,
): ChildProcess {
  return spawn(process.execPath, ["run", "tests/crash-child.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      TAKO_CRASH_STAGE: stage,
      TAKO_CRASH_ORGANIZATION: organization,
      TAKO_CRASH_OPERATION: operationId,
      TAKO_TEST_PG_URL: url,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

async function seed(
  store: Store,
  organization: string,
): Promise<{ operationId: string; uid: string }> {
  const { host, principal } = await fixture(store, organization);
  const accepted = operation(
    await host.mutate(principal, key(`crash-${organization}`), create("crash-recovery")),
  );
  return { operationId: accepted.id, uid: accepted.resourceUid };
}

async function getValue(
  store: Store,
  organization: string,
  bucket: string,
  id: string,
): Promise<string | undefined> {
  return store.transact(organization, function* (): Transaction<string | undefined> {
    const rows = yield { op: "get", bucket, key: id };
    return rows[0]?.value;
  });
}

async function increment(
  store: Store,
  organization: string,
  bucket: string,
  id: string,
): Promise<void> {
  await store.transact(organization, function* (): Transaction<void> {
    const rows = yield { op: "get", bucket, key: id };
    yield { op: "put", bucket, key: id, value: String(Number(rows[0]?.value ?? "0") + 1) };
  });
}

function recoveryTarget(store: Store, organization: string): Target {
  async function persist(job: Job): Promise<Evidence> {
    await increment(store, organization, "crash-test-attempts", job.operationId);
    return store.transact(organization, function* (): Transaction<Evidence> {
      const old = yield { op: "get", bucket: "crash-test-receipts", key: job.operationId };
      if (old[0]) return JSON.parse(old[0].value) as Evidence;
      const receipt: Evidence = {
        status: "succeeded",
        observation: {
          observed: { generation: job.generation },
          output: { operationId: job.operationId },
          observedAt: new Date().toISOString(),
        },
      };
      const total = yield { op: "get", bucket: "crash-test-effects", key: "total" };
      yield {
        op: "put",
        bucket: "crash-test-effects",
        key: "total",
        value: String(Number(total[0]?.value ?? "0") + 1),
      };
      yield {
        op: "put",
        bucket: "crash-test-receipts",
        key: job.operationId,
        value: JSON.stringify(receipt),
      };
      return receipt;
    });
  }

  return {
    execute: persist,
    async reconcile(job) {
      await increment(store, organization, "crash-test-reconciliations", job.operationId);
      const value = await getValue(store, organization, "crash-test-receipts", job.operationId);
      return value
        ? (JSON.parse(value) as Evidence)
        : { status: "failed", effect: "none", fenced: true };
    },
    async observe(_org, resource) {
      return {
        observed: { generation: resource.generation },
        output: {},
        observedAt: new Date().toISOString(),
      };
    },
  };
}

async function readHostState(
  store: Store,
  organization: string,
  operationId: string,
  uid: string,
): Promise<{ operation: Operation; resource: Resource }> {
  const { host, principal } = await fixture(store, organization);
  return {
    operation: await host.operation(principal, operationId),
    resource: await host.read(principal, uid),
  };
}

await withPostgres(async (initialStore, restart, connectInfo) => {
  const scenarios = [
    {
      stage: "after-acceptance",
      organization: "crash-after-acceptance",
      ready: "READY after-acceptance",
    },
    { stage: "before-effect", organization: "crash-before-effect", ready: "READY before-effect" },
    { stage: "after-receipt", organization: "crash-after-receipt", ready: "READY after-receipt" },
    { stage: "lost-effect", organization: "crash-lost-effect", ready: "READY lost-effect" },
  ];
  let store = initialStore;

  for (const scenario of scenarios) {
    const { operationId, uid } = await seed(store, scenario.organization);
    const child = launch(scenario.stage, scenario.organization, operationId, connectInfo());
    try {
      await waitForReady(child, scenario.ready);
    } catch (error) {
      if (child.exitCode === null && child.signalCode === null)
        await killOwned(child).catch(() => {});
      throw error;
    }
    await killOwned(child);

    store = await restart();
    const initial = await readHostState(store, scenario.organization, operationId, uid);
    let recoveryNow = Date.parse(initial.operation.createdAt) + 1_000;
    const { host } = await fixture(store, scenario.organization, 4, {
      clock: () => recoveryNow,
    });
    if (scenario.stage === "lost-effect") {
      let now = Date.parse(initial.operation.createdAt) + 1_000;
      const { host: timedHost } = await fixture(store, scenario.organization, 4, {
        operationTimeoutSeconds: 60,
        clock: () => now,
      });
      const counts = { reconciliations: 0, fences: 0 };
      const uncertain: Target = {
        ...recoveryTarget(store, scenario.organization),
        async execute() {
          throw new Error("claimed delivery must never execute again");
        },
        async reconcile() {
          counts.reconciliations++;
          return { status: "unknown" };
        },
        async fence() {
          counts.fences++;
          return { status: "failed", effect: "unknown", fenced: true };
        },
      };
      const leaseDeadline = await timedHost.nextMaintenance(scenario.organization);
      assert(
        leaseDeadline !== null && leaseDeadline > now,
        "crashed delivery must hold an active outbox lease and report its expiry deadline",
      );
      await timedHost.dispatch(scenario.organization, operationId, uncertain);
      const beforeExpiryReconciliations = counts.reconciliations;
      assert(
        beforeExpiryReconciliations === 0,
        "active outbox lease must prevent premature reconciliation",
      );
      now = leaseDeadline;
      for (let attempt = 0; attempt < 2; attempt++) {
        await timedHost.dispatch(scenario.organization, operationId, uncertain);
        const current = await readHostState(store, scenario.organization, operationId, uid);
        assert(
          current.operation.status === "pending" &&
            current.operation.reconciling &&
            current.operation.effect === "unknown",
          "unknown receipt must remain reconciling before the timeout",
        );
      }
      now = Date.parse(initial.operation.createdAt) + 60_000;
      await timedHost.dispatch(scenario.organization, operationId, uncertain);
      const current = await readHostState(store, scenario.organization, operationId, uid);
      assert(
        current.operation.status === "failed" &&
          !current.operation.reconciling &&
          current.operation.effect === "unknown" &&
          current.resource.confirmed === null,
        "deadline must commit a terminal unknown-effect failure",
      );
      await timedHost.dispatch(scenario.organization, operationId, uncertain);
      assert(
        counts.reconciliations === 2 && counts.fences === 1,
        "reconcile twice and fence exactly once",
      );
      assert(
        Number(await getValue(store, scenario.organization, "crash-test-attempts", operationId)) ===
          1 &&
          (await getValue(store, scenario.organization, "crash-test-effects", "total")) ===
            undefined,
        "terminal unknown result must not repeat execution or create an effect",
      );
      continue;
    }
    if (scenario.stage === "before-effect" || scenario.stage === "after-receipt") {
      const leaseDeadline = await host.nextMaintenance(scenario.organization);
      assert(
        leaseDeadline !== null && leaseDeadline > recoveryNow,
        `${scenario.stage}: crashed delivery must hold an active outbox lease`,
      );
      assert(
        (await host.dispatch(
          scenario.organization,
          operationId,
          recoveryTarget(store, scenario.organization),
        )) === undefined,
        `${scenario.stage}: active outbox lease must skip premature reconciliation`,
      );
      recoveryNow = leaseDeadline;
    }
    await host.dispatch(
      scenario.organization,
      operationId,
      recoveryTarget(store, scenario.organization),
    );
    const { operation: result, resource } = await readHostState(
      store,
      scenario.organization,
      operationId,
      uid,
    );
    const effects = Number(
      (await getValue(store, scenario.organization, "crash-test-effects", "total")) ?? "0",
    );
    const attempts = Number(
      (await getValue(store, scenario.organization, "crash-test-attempts", operationId)) ?? "0",
    );
    const reconciliations = Number(
      (await getValue(store, scenario.organization, "crash-test-reconciliations", operationId)) ??
        "0",
    );
    const receiptValue = await getValue(
      store,
      scenario.organization,
      "crash-test-receipts",
      operationId,
    );

    assert(
      result.generation === 1 && resource.generation === 1,
      `${scenario.stage}: generation must remain 1`,
    );
    if (scenario.stage === "before-effect") {
      assert(
        result.status === "failed" && result.effect === "none",
        "pre-effect crash must resolve as fenced no-effect failure",
      );
      assert(resource.confirmed === null, "pre-effect crash must not confirm the resource");
      assert(
        effects === 0 && receiptValue === undefined,
        "pre-effect crash must not create a target receipt or effect",
      );
      assert(
        attempts === 1 && reconciliations === 1,
        "pre-effect recovery must reconcile without re-executing",
      );
    } else {
      assert(
        result.status === "succeeded" && result.effect === "complete",
        `${scenario.stage}: recovered receipt must complete the operation`,
      );
      assert(
        resource.confirmed?.generation === 1,
        `${scenario.stage}: confirm recovered generation 1`,
      );
      assert(
        effects === 1 && receiptValue !== undefined,
        `${scenario.stage}: target effect must occur exactly once`,
      );
      assert(attempts === 1, `${scenario.stage}: no duplicate execute attempt`);
      assert(
        reconciliations === (scenario.stage === "after-receipt" ? 1 : 0),
        `${scenario.stage}: unexpected reconciliation count`,
      );
    }
  }
});

console.log("PostgreSQL abrupt-termination recovery tests passed");
console.log('QUALIFICATION_PASS {"id":"CORE-OP-03","source":"tests/crashes.ts"}');
