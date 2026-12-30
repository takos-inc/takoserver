import { expect, test } from "bun:test";
import type { Job, Observation } from "../src/core/model.ts";
import {
  EDGE_V2_SQLITE_DATABASE_FORM,
  EDGE_V2_SQLITE_MIGRATION_FORM,
} from "../src/edge-v2/catalog.ts";
import {
  createEdgeV2Target,
  createMemoryReceiptStore,
  createStoreReceiptStore,
  EdgeV2PortError,
  type EdgeV2ReceiptStore,
  type SqlitePort,
} from "../src/edge-v2/ports.ts";
import type { Store } from "../src/storage/transaction.ts";
import { memoryStore } from "./memory.ts";

const digest = "a".repeat(64);
const job: Job = {
  organization: "org-migration-recovery",
  operationId: "op-migration-1",
  resourceUid: "migration-1",
  generation: 1,
  action: "create",
  form: EDGE_V2_SQLITE_MIGRATION_FORM,
  spec: {
    database: { resourceUid: "db-1" },
    manifest: { url: "https://example.test/migrations.json", sha256: digest },
    ledgerTable: "_takoform_migrations",
  },
};

function applied(): Observation {
  return {
    observed: { exists: true, manifestSha256: digest, appliedCount: 1 },
    output: {
      databaseResourceUid: "db-1",
      ledgerTable: "_takoform_migrations",
      appliedCount: 1,
    },
    observedAt: "2026-12-30T00:00:00.000Z",
  };
}

function sqlitePort(
  migrate: SqlitePort["migrate"],
  reconcileMigration?: NonNullable<SqlitePort["reconcileMigration"]>,
): SqlitePort {
  return {
    async create() {
      return applied();
    },
    async remove() {},
    async observe() {
      return applied();
    },
    migrate,
    ...(reconcileMigration ? { reconcileMigration } : {}),
    async observeMigration() {
      throw new Error("generic observation must not settle a migration");
    },
    async exportSnapshot() {
      return null;
    },
  };
}

test("lost migration ACK remains unknown until exact physical proof survives restart", async () => {
  const store = memoryStore();
  let writes = 0;
  let readbacks = 0;
  let proof: Observation | null = null;
  const port = sqlitePort(
    async () => {
      writes++;
      throw new EdgeV2PortError("migration_sql_failed", "commit reply lost", "unknown");
    },
    async (ctx) => {
      readbacks++;
      expect(ctx.inputs).toEqual({});
      expect(ctx.job).toEqual(job);
      return proof;
    },
  );
  const first = createEdgeV2Target({
    ports: { sqlite: port },
    receipts: createStoreReceiptStore(store, "migration_restart"),
  });
  expect(await first.execute(job, {})).toEqual({ status: "unknown" });
  expect(readbacks).toBe(1);
  expect(await first.reconcile(job)).toEqual({ status: "unknown" });
  expect(await first.fence?.(job)).toEqual({ status: "unknown" });
  expect(writes).toBe(1);
  expect(
    await createStoreReceiptStore(store, "migration_restart").readFence(
      job.organization,
      job.resourceUid,
    ),
  ).toBe(0);

  proof = applied();
  const resumed = createEdgeV2Target({
    ports: { sqlite: port },
    receipts: createStoreReceiptStore(store, "migration_restart"),
  });
  expect(await resumed.reconcile(job)).toEqual({ status: "succeeded", observation: applied() });
  expect(await resumed.execute(job, {})).toEqual({ status: "succeeded", observation: applied() });
  expect(
    await createStoreReceiptStore(store, "migration_restart").readFence(
      job.organization,
      job.resourceUid,
    ),
  ).toBe(1);
  expect(writes).toBe(1);
});

test("missing, throwing, and malformed proof never become a terminal migration receipt", async () => {
  const receipts = createMemoryReceiptStore();
  let readbacks = 0;
  const target = createEdgeV2Target({
    ports: {
      sqlite: sqlitePort(
        async () => {
          throw new EdgeV2PortError("migration_sql_failed", "unknown", "unknown");
        },
        async () => {
          readbacks++;
          if (readbacks === 1) throw new Error("readback unavailable");
          if (readbacks === 2)
            return {
              ...applied(),
              observed: { ...applied().observed, manifestSha256: "b".repeat(64) },
            };
          return { ...applied(), output: { ...applied().output, appliedCount: 0 } };
        },
      ),
    },
    receipts,
  });
  expect(await target.execute(job, {})).toEqual({ status: "unknown" });
  expect(await target.reconcile(job)).toEqual({ status: "unknown" });
  expect(await target.fence?.(job)).toEqual({ status: "unknown" });
  expect(await receipts.readReceipt(job.organization, job.operationId)).toBeNull();
  expect(await receipts.readFence(job.organization, job.resourceUid)).toBe(0);
});

test("definitively rejected SQL retains its partial effect and does not invoke readback", async () => {
  let readbacks = 0;
  const target = createEdgeV2Target({
    ports: {
      sqlite: sqlitePort(
        async () => {
          throw new EdgeV2PortError("migration_sql_failed", "SQL rejected", "partial");
        },
        async () => {
          readbacks++;
          return applied();
        },
      ),
    },
  });
  const expected = {
    status: "failed",
    effect: "partial",
    fenced: true,
    code: "migration_sql_failed",
  } as const;
  expect(await target.execute(job, {})).toEqual(expected);
  expect(await target.reconcile(job)).toEqual(expected);
  expect(readbacks).toBe(0);
});

test("migration recovery does not use generic observation or re-execute stale generations", async () => {
  let writes = 0;
  const receipts = createMemoryReceiptStore();
  const port = sqlitePort(async () => {
    writes++;
    return applied();
  });
  const target = createEdgeV2Target({ ports: { sqlite: port }, receipts });
  expect(await target.execute(job, {})).toEqual({ status: "succeeded", observation: applied() });
  const stale: Job = { ...job, operationId: "op-migration-stale", generation: 0 };
  expect(await target.execute(stale, {})).toEqual({ status: "unknown" });
  expect(await target.reconcile(stale)).toEqual({ status: "unknown" });
  expect(writes).toBe(1);

  const other: Job = {
    ...stale,
    form: EDGE_V2_SQLITE_DATABASE_FORM,
    operationId: "op-database-stale",
  };
  expect(await target.execute(other, {})).toMatchObject({
    status: "failed",
    effect: "none",
    fenced: true,
  });
  expect(await target.reconcile(other)).toMatchObject({
    status: "failed",
    effect: "none",
    fenced: true,
  });
});

test("legacy fence without receipt can close only after migration readback", async () => {
  const base = createMemoryReceiptStore();
  await base.advanceFence(job.organization, job.resourceUid, job.generation);
  const legacyReceipts: EdgeV2ReceiptStore = {
    readReceipt: base.readReceipt,
    writeReceiptIfAbsent: base.writeReceiptIfAbsent,
    readFence: base.readFence,
    advanceFence: base.advanceFence,
  };
  let writes = 0;
  let readbacks = 0;
  const target = createEdgeV2Target({
    ports: {
      sqlite: sqlitePort(
        async () => {
          writes++;
          throw new Error("must not re-execute a fenced migration");
        },
        async () => {
          readbacks++;
          return applied();
        },
      ),
    },
    receipts: legacyReceipts,
  });
  expect(await target.fence?.(job)).toEqual({ status: "succeeded", observation: applied() });
  expect(await target.execute(job, {})).toEqual({ status: "succeeded", observation: applied() });
  expect(readbacks).toBe(1);
  expect(writes).toBe(0);
});

test("a newer fence blocks late positive readback before and during atomic commit", async () => {
  const receipts = createMemoryReceiptStore();
  let readbacks = 0;
  const target = createEdgeV2Target({
    ports: {
      sqlite: sqlitePort(
        async () => {
          throw new Error("must not migrate during reconciliation");
        },
        async () => {
          readbacks++;
          await receipts.advanceFence(job.organization, job.resourceUid, job.generation + 1);
          return applied();
        },
      ),
    },
    receipts,
  });
  expect(await target.reconcile(job)).toEqual({ status: "unknown" });
  expect(readbacks).toBe(1);
  expect(await target.reconcile(job)).toEqual({ status: "unknown" });
  expect(readbacks).toBe(1);
  expect(await receipts.readReceipt(job.organization, job.operationId)).toBeNull();
});

test("built-in Store success receipt and generation fence share one transaction", async () => {
  const backing = memoryStore();
  const writes: string[][] = [];
  const traced: Store = {
    async transact(organization, run) {
      const written: string[] = [];
      const result = await backing.transact(organization, function* () {
        const tx = run();
        let step = tx.next();
        while (!step.done) {
          if (step.value.op === "put") written.push(step.value.bucket);
          step = tx.next(yield step.value);
        }
        return step.value;
      });
      if (written.length) writes.push(written);
      return result;
    },
  };
  const receipts = createStoreReceiptStore(traced, "atomic_migration");
  const target = createEdgeV2Target({
    ports: { sqlite: sqlitePort(async () => applied()) },
    receipts,
  });
  expect(await target.execute(job, {})).toEqual({ status: "succeeded", observation: applied() });
  expect(writes).toEqual([["atomic_migration_fence", "atomic_migration_receipt"]]);
  expect(await receipts.readFence(job.organization, job.resourceUid)).toBe(1);
  expect(await receipts.readReceipt(job.organization, job.operationId)).toEqual({
    status: "succeeded",
    observation: applied(),
  });
});

test("receipt ACK loss after atomic commit resolves without another migration", async () => {
  const store = memoryStore();
  const base = createStoreReceiptStore(store, "migration_receipt_loss");
  let writes = 0;
  let loseAck = true;
  const target = createEdgeV2Target({
    ports: {
      sqlite: sqlitePort(async () => {
        writes++;
        return applied();
      }),
    },
    receipts: {
      ...base,
      async recordSuccess(...args) {
        if (!base.recordSuccess) throw new Error("atomic receipt store unavailable");
        const result = await base.recordSuccess(...args);
        if (loseAck) {
          loseAck = false;
          throw new Error("receipt ACK lost");
        }
        return result;
      },
    },
  });
  await expect(target.execute(job, {})).rejects.toThrow("receipt ACK lost");
  const restarted = createEdgeV2Target({
    ports: {
      sqlite: sqlitePort(async () => {
        writes++;
        return applied();
      }),
    },
    receipts: createStoreReceiptStore(store, "migration_receipt_loss"),
  });
  expect(await restarted.reconcile(job)).toEqual({ status: "succeeded", observation: applied() });
  expect(writes).toBe(1);
});
