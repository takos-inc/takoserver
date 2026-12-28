import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Principal } from "../src/core/access.ts";
import { HostKeys } from "../src/core/keys.ts";
import type { Job } from "../src/core/model.ts";
import { Problem } from "../src/core/problem.ts";
import {
  createArtifactFetcher,
  EDGE_V2_ACTOR_NAMESPACE_FORM,
  EDGE_V2_OBJECT_BUCKET_FORM,
  EDGE_V2_QUEUE_CONSUMER_FORM,
  EDGE_V2_QUEUE_FORM,
  EDGE_V2_SQLITE_DATABASE_FORM,
  EDGE_V2_SQLITE_MIGRATION_FORM,
  sha256Hex,
} from "../src/edge-v2/index.ts";
import {
  createSelfHostEdgeV2,
  createSelfHostQueuePort,
  splitSqlStatements,
} from "../src/edge-v2/selfhost/index.ts";
import { createApi } from "../src/http/api.ts";
import { Settlement } from "../src/settlement/domain.ts";
import type { Allowance, Offering, PaymentMethod } from "../src/settlement/model.ts";
import { amount as moneyAmount } from "../src/settlement/money.ts";
import { get, put } from "../src/storage/transaction.ts";
import { memoryStore } from "./memory.ts";
import { probeForms, probeTarget } from "./probe-fixtures.ts";

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "takoserver-sec-reg-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (let dir = tempDirs.pop(); dir !== undefined; dir = tempDirs.pop()) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeJob(overrides: Partial<Job>): Job {
  return {
    organization: "org-attacker",
    operationId: "op_sec_1",
    resourceUid: "res_sec_1",
    generation: 1,
    form: EDGE_V2_SQLITE_DATABASE_FORM,
    action: "create",
    spec: {},
    ...overrides,
  };
}

async function makeSqlManifest(files: Array<{ path: string; body: string }>) {
  const entries = await Promise.all(
    files.map(async (f) => {
      const bytes = new TextEncoder().encode(f.body);
      return { path: f.path, sha256: await sha256Hex(bytes), bytes };
    }),
  );
  const manifestSha = await sha256Hex(
    new TextEncoder().encode(JSON.stringify(entries.map((e) => [e.path, e.sha256]))),
  );
  return {
    ref: {
      url: `https://artifacts.cloudflare.net/manifests/${manifestSha}.json`,
      sha256: manifestSha,
    },
    artifacts: {
      fetchManifest: async () => ({ sha256: manifestSha, files: entries }),
    },
  };
}

describe("Security regression: Actor SQL, SQLiteMigration, Queue isolation, and ObjectBucket blob_file", () => {
  test("actor SQL blocks ATTACH, DETACH, VACUUM INTO, load_extension, unsafe PRAGMAs, and transaction escape while preserving normal actor SQL and export", async () => {
    const dir = makeTempDir();
    const edge = createSelfHostEdgeV2({ rootDir: dir });
    try {
      await edge.ports.queue.create({
        job: makeJob({
          organization: "org-victim",
          resourceUid: "q_victim",
          form: EDGE_V2_QUEUE_FORM,
          spec: { messageRetentionSeconds: 3600 },
        }),
        inputs: {},
        artifacts: createArtifactFetcher(),
        now: Date.now,
      });
      await edge.ports.queue.binding("org-victim", "q_victim").send({ secret: "victim-msg" });

      await edge.ports.actor.create({
        job: makeJob({
          organization: "org-attacker",
          resourceUid: "act_1",
          form: EDGE_V2_ACTOR_NAMESPACE_FORM,
          spec: { className: "ProbeActor" },
        }),
        inputs: {},
        artifacts: createArtifactFetcher(),
        now: Date.now,
      });

      const stub = edge.ports.actor.namespace("org-attacker", "act_1").getByName("room-1");
      const forged = {
        toString: () =>
          `../../../../queues/${createHash("sha256").update("org-victim\0q_victim").digest("hex")}`,
        equals: () => false,
      };
      expect(() => edge.ports.actor.namespace("org-attacker", "act_1").get(forged)).toThrow(
        TypeError,
      );
      const sql = stub.state().storage.sql;

      const victimQueueHash = createHash("sha256").update("org-victim\0q_victim").digest("hex");
      const victimQueueDbPath = join(dir, "queues", `${victimQueueHash}.sqlite`);
      const escapedOut = join(dir, "vacuum-escape.sqlite");

      // Negative controls: all isolation breakout & disclosure primitives must be denied
      expect(() => sql.exec("PRAGMA database_list")).toThrow();
      expect(() => sql.exec("SELECT * FROM pragma_database_list")).toThrow();
      expect(() =>
        sql.exec(`ATTACH DATABASE '${victimQueueDbPath.replaceAll("'", "''")}' AS stolen`),
      ).toThrow();
      expect(() => sql.exec("ATTACH DATABASE ':memory:' AS extra")).toThrow();
      expect(() => sql.exec("DETACH DATABASE main")).toThrow();
      expect(() => sql.exec(`VACUUM INTO '${escapedOut.replaceAll("'", "''")}'`)).toThrow();
      expect(existsSync(escapedOut)).toBe(false);
      expect(() => sql.exec("SELECT load_extension('evil')")).toThrow();
      expect(() => sql.exec("PRAGMA foreign_keys = OFF")).toThrow();
      expect(() => sql.exec("PRAGMA writable_schema = ON")).toThrow();
      expect(() => sql.exec("PRAGMA wal_checkpoint(TRUNCATE)")).toThrow();
      expect(() => sql.exec("BEGIN IMMEDIATE")).toThrow();
      expect(() => sql.exec("ROLLBACK")).toThrow();
      expect(() => sql.exec("SAVEPOINT hijack")).toThrow();

      // Positive controls: normal SQL, safe PRAGMAs, triggers, transactions, and host export still work
      sql.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)");
      sql.exec("CREATE TABLE leak (file TEXT)");
      sql.exec(
        "CREATE TRIGGER bad_tr AFTER INSERT ON notes BEGIN INSERT INTO leak SELECT file FROM pragma_database_list; END",
      );
      expect(() => sql.exec("INSERT INTO notes (body) VALUES (?)", "trigger-leak")).toThrow();
      expect(sql.exec("SELECT * FROM leak").toArray()).toEqual([]);
      sql.exec("DROP TRIGGER bad_tr");

      sql.exec("INSERT INTO notes (body) VALUES (?)", "safe-note");
      expect(sql.exec<{ body: string }>("SELECT body FROM notes").one()).toEqual({
        body: "safe-note",
      });
      expect(sql.exec("PRAGMA table_info(notes)").toArray().length).toBe(2);
      sql.exec("PRAGMA user_version = 7");
      expect(sql.exec<{ user_version: number }>("PRAGMA user_version").one()).toEqual({
        user_version: 7,
      });

      await expect(
        stub.state().storage.transaction(async (txn) => {
          await txn.put("k", "v");
          expect(() => txn.sql.exec("ROLLBACK")).toThrow();
          throw new Error("force-rollback");
        }),
      ).rejects.toThrow("force-rollback");
      expect(await stub.state().storage.get("k")).toBeUndefined();

      const exported = await edge.ports.actor.exportActor(
        "org-attacker",
        "act_1",
        stub.id.toString(),
      );
      expect(exported?.contentType).toBe("application/vnd.sqlite3");
      if (!exported || !(exported.body instanceof Uint8Array)) {
        throw new Error("expected Uint8Array actor export");
      }
      expect(new TextDecoder().decode(exported.body.subarray(0, 15))).toBe("SQLite format 3");
    } finally {
      edge.close();
    }
  });

  test("SQLiteMigration & D1 prepare reject splitSqlStatements trigger desync, transaction escape, ATTACH, VACUUM INTO, and pragma_database_list while allowing valid TEMP/TRIGGER/BEGIN identifiers", async () => {
    const dir = makeTempDir();
    const edge = createSelfHostEdgeV2({ rootDir: dir });
    try {
      await edge.ports.queue.create({
        job: makeJob({
          organization: "org-victim",
          resourceUid: "q_victim",
          form: EDGE_V2_QUEUE_FORM,
          spec: { messageRetentionSeconds: 3600 },
        }),
        inputs: {},
        artifacts: createArtifactFetcher(),
        now: Date.now,
      });
      await edge.ports.queue.binding("org-victim", "q_victim").send({ secret: "cross-org" });

      await edge.ports.sqlite.create({
        job: makeJob({
          organization: "org-attacker",
          resourceUid: "db_att",
          form: EDGE_V2_SQLITE_DATABASE_FORM,
          spec: {},
        }),
        inputs: {},
        artifacts: createArtifactFetcher(),
        now: Date.now,
      });

      const victimQueueHash = createHash("sha256").update("org-victim\0q_victim").digest("hex");
      const victimQueueDbPath = join(dir, "queues", `${victimQueueHash}.sqlite`);

      // splitSqlStatements must NOT desync on TEMP/TRIGGER/BEGIN in non-trigger DDL
      const desyncPayload = `
        CREATE TABLE spoof (temp trigger, begin text);
        COMMIT;
        ATTACH DATABASE '${victimQueueDbPath.replaceAll("'", "''")}' AS q;
        DELETE FROM q.messages;
      `;
      expect(splitSqlStatements(desyncPayload)).toHaveLength(4);

      // Unterminated trigger must throw instead of silently flushing trailing statements
      expect(() =>
        splitSqlStatements(
          "CREATE TRIGGER unclosed AFTER INSERT ON spoof BEGIN INSERT INTO spoof VALUES (1, 'x');",
        ),
      ).toThrow();

      // Migration with desync escape attempt fails closed and leaves victim queue untouched
      const migEscape = await makeSqlManifest([{ path: "0001_escape.sql", body: desyncPayload }]);
      await expect(
        edge.ports.sqlite.migrate({
          job: makeJob({
            organization: "org-attacker",
            resourceUid: "mig_1",
            form: EDGE_V2_SQLITE_MIGRATION_FORM,
            spec: { database: { resourceUid: "db_att" }, manifest: migEscape.ref },
          }),
          inputs: {},
          artifacts: migEscape.artifacts,
          now: Date.now,
        }),
      ).rejects.toMatchObject({ code: "migration_sql_failed" });
      expect(edge.ports.queue.backlogSize("org-victim", "q_victim")).toBe(1);

      // Migration attempting path disclosure, FK disable, or VACUUM INTO fails closed
      const outPath = join(dir, "mig-vacuum.sqlite");
      for (const maliciousSql of [
        "PRAGMA database_list;",
        "CREATE TABLE leak AS SELECT * FROM pragma_database_list;",
        "PRAGMA foreign_keys = OFF;",
        `VACUUM INTO '${outPath.replaceAll("'", "''")}';`,
      ]) {
        const badMig = await makeSqlManifest([{ path: "0001_bad.sql", body: maliciousSql }]);
        await expect(
          edge.ports.sqlite.migrate({
            job: makeJob({
              organization: "org-attacker",
              resourceUid: "mig_1",
              form: EDGE_V2_SQLITE_MIGRATION_FORM,
              spec: { database: { resourceUid: "db_att" }, manifest: badMig.ref },
            }),
            inputs: {},
            artifacts: badMig.artifacts,
            now: Date.now,
          }),
        ).rejects.toMatchObject({ code: "migration_sql_failed" });
      }
      expect(existsSync(outPath)).toBe(false);

      // Positive control: valid DDL using TEMP/TRIGGER/BEGIN column identifiers succeeds cleanly
      const validMig = await makeSqlManifest([
        {
          path: "0001_valid.sql",
          body: "CREATE TABLE events (temp trigger, begin text); INSERT INTO events VALUES ('ok', '2026-12-28');",
        },
      ]);
      const applied = await edge.ports.sqlite.migrate({
        job: makeJob({
          organization: "org-attacker",
          resourceUid: "mig_1",
          form: EDGE_V2_SQLITE_MIGRATION_FORM,
          spec: { database: { resourceUid: "db_att" }, manifest: validMig.ref },
        }),
        inputs: {},
        artifacts: validMig.artifacts,
        now: Date.now,
      });
      expect(applied.observed.appliedCount).toBe(1);

      const d1 = edge.ports.sqlite.binding("org-attacker", "db_att");
      expect(await d1.prepare("SELECT begin FROM events").first<string>("begin")).toBe(
        "2026-12-28",
      );

      // Runtime D1 prepare() rejects path disclosure, VACUUM INTO, unsafe PRAGMAs, tx control, and multi-statement SQL
      expect(() => d1.prepare("PRAGMA database_list")).toThrow();
      expect(() => d1.prepare("SELECT * FROM pragma_database_list")).toThrow();
      expect(() => d1.prepare(`VACUUM INTO '${outPath.replaceAll("'", "''")}'`)).toThrow();
      expect(() => d1.prepare("PRAGMA writable_schema = ON")).toThrow();
      expect(() => d1.prepare("PRAGMA main.foreign_keys = 0")).toThrow();
      expect(() => d1.prepare("COMMIT")).toThrow();
      expect(() => d1.prepare("CREATE TABLE x (temp trigger, begin text); SELECT 1;")).toThrow();

      // Safe read-only PRAGMA & host exportSnapshot continue working
      const fk = await d1.prepare("PRAGMA foreign_keys").first<{ foreign_keys: number }>();
      expect(fk?.foreign_keys).toBe(1);
      const snap = await edge.ports.sqlite.exportSnapshot("org-attacker", "db_att");
      expect(snap instanceof Uint8Array).toBe(true);
      if (!(snap instanceof Uint8Array)) throw new Error("expected Uint8Array snapshot");
      expect(new TextDecoder().decode(snap.subarray(0, 15))).toBe("SQLite format 3");
    } finally {
      edge.close();
    }
  });

  test("SelfHost Queue partitions storage into per-(org, resourceUid) SQLite files with no shared queues.sqlite", async () => {
    const dir = makeTempDir();
    const queue = createSelfHostQueuePort({ rootDir: dir });
    try {
      await queue.create({
        job: makeJob({
          organization: "org-a",
          resourceUid: "q_shared_name",
          form: EDGE_V2_QUEUE_FORM,
          spec: { messageRetentionSeconds: 3600 },
        }),
        inputs: {},
        artifacts: createArtifactFetcher(),
        now: Date.now,
      });
      await queue.create({
        job: makeJob({
          organization: "org-b",
          resourceUid: "q_shared_name",
          form: EDGE_V2_QUEUE_FORM,
          spec: { messageRetentionSeconds: 3600 },
        }),
        inputs: {},
        artifacts: createArtifactFetcher(),
        now: Date.now,
      });
      await queue.attachConsumer({
        job: makeJob({
          organization: "org-a",
          resourceUid: "qc_a",
          form: EDGE_V2_QUEUE_CONSUMER_FORM,
          spec: { queue: { resourceUid: "q_shared_name" }, worker: { resourceUid: "w_a" } },
        }),
        inputs: {},
        artifacts: createArtifactFetcher(),
        now: Date.now,
      });

      await queue.binding("org-a", "q_shared_name").send("alpha");
      await queue.binding("org-b", "q_shared_name").send("beta");

      // Must NEVER create a single cross-org queues.sqlite file
      expect(existsSync(join(dir, "queues", "queues.sqlite"))).toBe(false);
      const sqliteFiles = readdirSync(join(dir, "queues")).filter((f) => f.endsWith(".sqlite"));
      expect(sqliteFiles.length).toBeGreaterThanOrEqual(3);

      // Deliver org-a without touching org-b, and survive restart
      queue.close();
      const restarted = createSelfHostQueuePort({ rootDir: dir });
      try {
        const seen: unknown[] = [];
        const res = await restarted.deliverBatch("org-a", "qc_a", (batch) => {
          for (const m of batch.messages) seen.push(m.body);
          batch.ackAll();
        });
        expect(res).toEqual({ delivered: 1, acked: 1, retried: 0, deadLettered: 0 });
        expect(seen).toEqual(["alpha"]);
        expect(restarted.backlogSize("org-a", "q_shared_name")).toBe(0);
        expect(restarted.backlogSize("org-b", "q_shared_name")).toBe(1);
      } finally {
        restarted.close();
      }
    } finally {
      queue.close();
    }
  });

  test("ObjectBucket rejects tampered path-traversal blob_file in get, exportObject, delete, and put overwrite", async () => {
    const dir = makeTempDir();
    const hostSecretPath = join(dir, "host-secret.txt");
    writeFileSync(hostSecretPath, "TOP-SECRET-HOST-FILE");

    const edge = createSelfHostEdgeV2({ rootDir: dir });
    try {
      await edge.ports.bucket.create({
        job: makeJob({
          organization: "org-attacker",
          resourceUid: "bkt_1",
          form: EDGE_V2_OBJECT_BUCKET_FORM,
          spec: {},
        }),
        inputs: {},
        artifacts: createArtifactFetcher(),
        now: Date.now,
      });

      const r2 = edge.ports.bucket.binding("org-attacker", "bkt_1");
      await r2.put("legit.txt", "good-data");
      await r2.put("tampered.txt", "orig-data");

      // Simulate an index.sqlite blob_file tamper pointing at hostSecretPath via traversal
      const bktHash = createHash("sha256").update("org-attacker\0bkt_1").digest("hex");
      const indexPath = join(dir, "buckets", bktHash, "index.sqlite");
      const rawDb = new DatabaseSync(indexPath);
      try {
        rawDb
          .prepare("UPDATE objects SET blob_file = ? WHERE k = ?")
          .run("../../../host-secret.txt", "tampered.txt");
      } finally {
        rawDb.close();
      }

      // Negative controls: read, export, delete, and overwrite must fail closed and never read/delete hostSecretPath
      await expect(r2.get("tampered.txt")).rejects.toThrow(/blob/i);
      await expect(
        edge.ports.bucket.exportObject("org-attacker", "bkt_1", "tampered.txt"),
      ).rejects.toThrow(/blob/i);
      await expect(r2.delete("tampered.txt")).rejects.toThrow(/blob/i);
      await expect(r2.put("tampered.txt", "replacement")).rejects.toThrow(/blob/i);
      expect(existsSync(hostSecretPath)).toBe(true);

      // Positive control: untouched valid object still reads and exports cleanly
      const legit = await r2.get("legit.txt");
      expect(legit && "text" in legit && (await legit.text())).toBe("good-data");
      const exported = await edge.ports.bucket.exportObject("org-attacker", "bkt_1", "legit.txt");
      expect(exported?.body instanceof Uint8Array).toBe(true);
      if (!exported || !(exported.body instanceof Uint8Array)) {
        throw new Error("expected Uint8Array export body");
      }
      expect(new TextDecoder().decode(exported.body)).toBe("good-data");
    } finally {
      edge.close();
    }
  });
});

describe("Security regression: Settlement verifyPostpaid TOCTOU and non-public offerings authorize", () => {
  const origin = "https://host.test";
  const baseUrl = `${origin}/v1`;
  const postpaidMethod = "https://example.test/postpaid/1.0.0";
  const termsUrl = "https://example.test/terms";
  const sampleForm = probeForms[0]?.form ?? "https://forms.publisher.example/key-value-entry/1.0.0";

  const offering1: Offering = {
    id: "off-alpha",
    revision: "r1",
    form: sampleForm,
    pricing: "metered",
    asset: "USD",
    taxMode: "exclusive",
    billingPrecision: 6,
    components: [{ id: "create", kind: "action", action: "create", price: "0.10" }],
    exitGraceSeconds: 3600,
    acceptedMethods: [postpaidMethod],
    termsUrl,
  };
  const offering2: Offering = {
    ...offering1,
    id: "off-beta",
  };
  const autonomousMethod: PaymentMethod = {
    method: postpaidMethod,
    asset: "USD",
    billingModel: "postpaid",
    minAmount: "1",
    maxAmount: "100",
    supportsStanding: true,
    maxWindowSeconds: 3600,
    supportsTopUp: true,
    refundPolicy: "none",
    autonomous: true,
  };

  async function makeSettlementApi(opts: {
    publicOfferings?: boolean;
    verifyPostpaid: (
      principal: Principal,
      method: string,
      asset: string,
      requestedCap: string,
    ) => Promise<boolean>;
  }) {
    const store = memoryStore();
    const now = Date.parse("2026-12-28T00:00:00.000Z");
    const keys = await HostKeys.fromBytes(new Uint8Array(32).fill(51), new Uint8Array(32).fill(52));
    const domain = new Settlement({
      offerings: [offering1, offering2],
      active: [
        { id: "off-alpha", revision: "r1" },
        { id: "off-beta", revision: "r1" },
      ],
      methods: [autonomousMethod],
      taxMode: "exclusive",
      publicOfferings: opts.publicOfferings ?? false,
      reconcileLimitSeconds: 60,
      usageDelayLimitSeconds: 60,
    });
    const app = createApi({
      baseUrl,
      keys,
      store,
      forms: probeForms,
      capacity: 20,
      clock: () => now,
      origins: [origin],
      target: probeTarget(() => now),
      settlement: {
        domain,
        termsUrl,
        verifyPostpaid: opts.verifyPostpaid,
      },
      authenticate: async (req) => {
        const auth = req.headers.get("Authorization");
        if (auth === "Bearer tok-billing")
          return { organization: "primary", actor: "billing-writer", sessionId: null };
        if (auth === "Bearer tok-readonly")
          return { organization: "primary", actor: "readonly", sessionId: null };
        if (auth === "Bearer tok-revoked")
          return { organization: "primary", actor: "revoked", sessionId: null };
        if (auth === "Bearer tok-denied")
          return { organization: "primary", actor: "denied", sessionId: null };
        if (auth === "Bearer tok-other-org")
          return { organization: "secondary", actor: "billing-writer", sessionId: null };
        throw new Problem(401, "unauthenticated");
      },
      authorize: function* (p) {
        if (yield* get("test", `revoked:${p.actor}`)) throw new Problem(401, "unauthenticated");
        if (p.actor === "revoked") throw new Problem(401, "unauthenticated");
        if (p.actor === "denied") throw new Problem(403, "forbidden");
        if (p.actor === "readonly") return { write: false, billing: false };
        return { write: true, billing: true };
      },
    });
    return { app, store, domain };
  }

  test("concurrent POST /allowances/:id/fund cannot bypass verifyPostpaid credit cap on autonomous postpaid allowances", async () => {
    const creditCap = "15";
    let barrierReached = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    let useBarrier = false;

    const { app, store, domain } = await makeSettlementApi({
      verifyPostpaid: async (_p, _m, _a, requestedCap) => {
        if (useBarrier && requestedCap === "15") {
          barrierReached += 1;
          if (barrierReached === 4) releaseBarrier();
          await barrier;
        }
        return moneyAmount(requestedCap) <= moneyAmount(creditCap);
      },
    });

    // Open autonomous postpaid allowance at 10 USD (below 15 USD cap)
    const openRes = await app.fetch(
      new Request(`${baseUrl}/allowances`, {
        method: "POST",
        headers: {
          Authorization: "Bearer tok-billing",
          "Content-Type": "application/json",
          "Idempotency-Key": "open-toctou-0001",
        },
        body: JSON.stringify({ method: postpaidMethod, asset: "USD", maxAmount: "10" }),
      }),
    );
    expect(openRes.status).toBe(200);
    const opened = (await openRes.json()) as Allowance;
    expect(opened.maxAmount).toBe("10");

    // Fire 4 concurrent +5 USD top-ups with distinct Idempotency-Keys synchronized in verifyPostpaid
    useBarrier = true;
    const responses = await Promise.all(
      [1, 2, 3, 4].map((n) =>
        app.fetch(
          new Request(`${baseUrl}/allowances/${opened.id}/fund`, {
            method: "POST",
            headers: {
              Authorization: "Bearer tok-billing",
              "Content-Type": "application/json",
              "Idempotency-Key": `fund-race-key-000${n}`,
            },
            body: JSON.stringify({ addAmount: "5" }),
          }),
        ),
      ),
    );
    useBarrier = false;

    const statuses = responses.map((r) => r.status).sort((a, b) => a - b);
    expect(statuses.filter((s) => s === 200)).toHaveLength(1);
    expect(statuses.filter((s) => s === 402 || s === 409)).toHaveLength(3);

    const afterRes = await app.fetch(
      new Request(`${baseUrl}/allowances/${opened.id}`, {
        headers: { Authorization: "Bearer tok-billing" },
      }),
    );
    expect(afterRes.status).toBe(200);
    const finalAllowance = (await afterRes.json()) as Allowance;
    expect(finalAllowance.maxAmount).toBe("15");
    expect(finalAllowance.availableAmount).toBe("15");

    // Direct domain guard also rejects approvedCap mismatch with 409 allowance-state-conflict
    await expect(
      store.transact("primary", () =>
        domain.fund(
          true,
          "direct-cap-guard-0001",
          "digest-direct",
          opened.id,
          { addAmount: "5" },
          "2026-12-28T00:00:01.000Z",
          true,
          true,
          "15",
        ),
      ),
    ).rejects.toMatchObject({ status: 409, code: "allowance-state-conflict" });

    // Positive control: concurrent top-ups within a higher credit cap both succeed safely
    const { app: higherCapApp } = await makeSettlementApi({
      verifyPostpaid: async (_p, _m, _a, requestedCap) =>
        moneyAmount(requestedCap) <= moneyAmount("20"),
    });
    const open2 = (await (
      await higherCapApp.fetch(
        new Request(`${baseUrl}/allowances`, {
          method: "POST",
          headers: {
            Authorization: "Bearer tok-billing",
            "Content-Type": "application/json",
            "Idempotency-Key": "open-higher-0001",
          },
          body: JSON.stringify({ method: postpaidMethod, asset: "USD", maxAmount: "10" }),
        }),
      )
    ).json()) as Allowance;

    const [ok1, ok2] = await Promise.all([
      higherCapApp.fetch(
        new Request(`${baseUrl}/allowances/${open2.id}/fund`, {
          method: "POST",
          headers: {
            Authorization: "Bearer tok-billing",
            "Content-Type": "application/json",
            "Idempotency-Key": "fund-within-cap-001",
          },
          body: JSON.stringify({ addAmount: "5" }),
        }),
      ),
      higherCapApp.fetch(
        new Request(`${baseUrl}/allowances/${open2.id}/fund`, {
          method: "POST",
          headers: {
            Authorization: "Bearer tok-billing",
            "Content-Type": "application/json",
            "Idempotency-Key": "fund-within-cap-002",
          },
          body: JSON.stringify({ addAmount: "5" }),
        }),
      ),
    ]);
    expect(ok1.status).toBe(200);
    expect(ok2.status).toBe(200);
    const final2 = (await (
      await higherCapApp.fetch(
        new Request(`${baseUrl}/allowances/${open2.id}`, {
          headers: { Authorization: "Bearer tok-billing" },
        }),
      )
    ).json()) as Allowance;
    expect(final2.maxAmount).toBe("20");
  });

  test("non-public GET /offerings and GET /offerings/:id/revisions/:revision enforce authorize() and org-scoped cursors", async () => {
    const { app, store } = await makeSettlementApi({
      publicOfferings: false,
      verifyPostpaid: async () => true,
    });

    // Unauthenticated rejected with 401
    expect((await app.fetch(new Request(`${baseUrl}/offerings`))).status).toBe(401);
    expect(
      (await app.fetch(new Request(`${baseUrl}/offerings/off-alpha/revisions/r1`))).status,
    ).toBe(401);

    // Revoked principal (401 from authorize) and read-denied principal (403 from authorize) rejected
    expect(
      (
        await app.fetch(
          new Request(`${baseUrl}/offerings`, {
            headers: { Authorization: "Bearer tok-revoked" },
          }),
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await app.fetch(
          new Request(`${baseUrl}/offerings/off-alpha/revisions/r1`, {
            headers: { Authorization: "Bearer tok-revoked" },
          }),
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await app.fetch(
          new Request(`${baseUrl}/offerings`, {
            headers: { Authorization: "Bearer tok-denied" },
          }),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await app.fetch(
          new Request(`${baseUrl}/offerings/off-alpha/revisions/r1`, {
            headers: { Authorization: "Bearer tok-denied" },
          }),
        )
      ).status,
    ).toBe(403);

    // Positive control: authorized non-billing read-only member can read offerings & paginate
    const page1Res = await app.fetch(
      new Request(`${baseUrl}/offerings?limit=1`, {
        headers: { Authorization: "Bearer tok-readonly" },
      }),
    );
    expect(page1Res.status).toBe(200);
    const page1 = (await page1Res.json()) as { items: Offering[]; nextCursor: string | null };
    expect(page1.items.map((o) => o.id)).toEqual(["off-alpha"]);
    expect(page1.nextCursor).toBeTruthy();
    const page1Cursor = page1.nextCursor;
    if (!page1Cursor) throw new Error("expected nextCursor");

    const page2Res = await app.fetch(
      new Request(`${baseUrl}/offerings?limit=1&cursor=${encodeURIComponent(page1Cursor)}`, {
        headers: { Authorization: "Bearer tok-readonly" },
      }),
    );
    expect(page2Res.status).toBe(200);
    const page2 = (await page2Res.json()) as { items: Offering[]; nextCursor: string | null };
    expect(page2.items.map((o) => o.id)).toEqual(["off-beta"]);
    expect(page2.nextCursor).toBeNull();

    // Cursor minted for primary org must be rejected when replayed by secondary org
    const crossOrgCursor = await app.fetch(
      new Request(`${baseUrl}/offerings?limit=1&cursor=${encodeURIComponent(page1Cursor)}`, {
        headers: { Authorization: "Bearer tok-other-org" },
      }),
    );
    expect(crossOrgCursor.status).toBe(400);

    // Single offering revision works for authorized principal, then fails immediately after revocation
    const revOk = await app.fetch(
      new Request(`${baseUrl}/offerings/off-alpha/revisions/r1`, {
        headers: { Authorization: "Bearer tok-readonly" },
      }),
    );
    expect(revOk.status).toBe(200);

    await store.transact("primary", () => put("test", "revoked:readonly", true));
    expect(
      (
        await app.fetch(
          new Request(`${baseUrl}/offerings`, {
            headers: { Authorization: "Bearer tok-readonly" },
          }),
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await app.fetch(
          new Request(`${baseUrl}/offerings/off-alpha/revisions/r1`, {
            headers: { Authorization: "Bearer tok-readonly" },
          }),
        )
      ).status,
    ).toBe(401);

    // Positive control: publicOfferings: true remains publicly accessible without auth
    const { app: publicApp } = await makeSettlementApi({
      publicOfferings: true,
      verifyPostpaid: async () => true,
    });
    expect((await publicApp.fetch(new Request(`${baseUrl}/offerings`))).status).toBe(200);
    expect(
      (await publicApp.fetch(new Request(`${baseUrl}/offerings/off-alpha/revisions/r1`))).status,
    ).toBe(200);
  });
});
