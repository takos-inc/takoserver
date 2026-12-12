import postgres from "postgres";
import type { Evidence, Job, Target } from "../src/core/model.ts";
import { postgresStore } from "../src/storage/postgres.ts";
import type { Transaction } from "../src/storage/transaction.ts";
import { fixture } from "./host-contract.ts";

const stage = process.env.TAKO_CRASH_STAGE;
const organization = process.env.TAKO_CRASH_ORGANIZATION;
const operationId = process.env.TAKO_CRASH_OPERATION;
const url = process.env.TAKO_TEST_PG_URL;

function requireEnv(value: string | undefined, name: string): string {
  if (!value) throw new Error(`missing ${name}`);
  return value;
}

const selectedStage = requireEnv(stage, "stage");
const selectedOrganization = requireEnv(organization, "organization");
const selectedOperation = requireEnv(operationId, "operation id");
const selectedUrl = requireEnv(url, "database URL");
const sql = postgres(selectedUrl, {
  max: 2,
  connect_timeout: 3,
  idle_timeout: 5,
  onnotice: () => {},
});
const store = await postgresStore(sql);
const { host, principal } = await fixture(store, selectedOrganization);

function waitForKill(): Promise<never> {
  return new Promise(() => {});
}

async function recordExecutionAttempt(job: Job): Promise<void> {
  await store.transact(job.organization, function* (): Transaction<void> {
    const rows = yield { op: "get", bucket: "crash-test-attempts", key: job.operationId };
    const count = Number(rows[0]?.value ?? "0");
    yield {
      op: "put",
      bucket: "crash-test-attempts",
      key: job.operationId,
      value: String(count + 1),
    };
  });
}

async function saveReceipt(job: Job): Promise<Evidence> {
  return store.transact(job.organization, function* (): Transaction<Evidence> {
    const prior = yield { op: "get", bucket: "crash-test-receipts", key: job.operationId };
    if (prior[0]) return JSON.parse(prior[0].value) as Evidence;
    const evidence: Evidence = {
      status: "succeeded",
      observation: {
        observed: { generation: job.generation },
        output: { operationId: job.operationId },
        observedAt: new Date().toISOString(),
      },
    };
    const totals = yield { op: "get", bucket: "crash-test-effects", key: "total" };
    yield {
      op: "put",
      bucket: "crash-test-effects",
      key: "total",
      value: String(Number(totals[0]?.value ?? "0") + 1),
    };
    yield {
      op: "put",
      bucket: "crash-test-receipts",
      key: job.operationId,
      value: JSON.stringify(evidence),
    };
    return evidence;
  });
}

async function readReceipt(job: Job): Promise<Evidence | undefined> {
  return store.transact(job.organization, function* (): Transaction<Evidence | undefined> {
    const rows = yield { op: "get", bucket: "crash-test-receipts", key: job.operationId };
    return rows[0] ? (JSON.parse(rows[0].value) as Evidence) : undefined;
  });
}

const target: Target = {
  async execute(job) {
    await recordExecutionAttempt(job);
    if (selectedStage === "before-effect" || selectedStage === "lost-effect") {
      console.log(`READY ${selectedStage}`);
      await waitForKill();
    }
    const receipt = await saveReceipt(job);
    if (selectedStage === "after-receipt") {
      console.log("READY after-receipt");
      await waitForKill();
    }
    return receipt;
  },
  async reconcile(job) {
    const receipt = await readReceipt(job);
    return receipt ?? { status: "failed", effect: "none", fenced: true };
  },
  async observe() {
    return { observed: {}, output: {}, observedAt: new Date().toISOString() };
  },
};

try {
  if (selectedStage === "after-acceptance") {
    const operation = await host.operation(principal, selectedOperation);
    if (operation.status !== "pending" || operation.reconciling) {
      throw new Error("operation was not pending after acceptance");
    }
    console.log("READY after-acceptance");
    await waitForKill();
  } else {
    await host.dispatch(selectedOrganization, selectedOperation, target);
  }
} catch {
  console.error("crash child failed");
  process.exitCode = 1;
} finally {
  await sql.end({ timeout: 3 }).catch(() => {});
}
