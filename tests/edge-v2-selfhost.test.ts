import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Job, Resource } from "../src/core/model.ts";
import {
  CONTAINER_MEMORY_MIB_SECONDS_METER,
  CONTAINER_MILLI_VCPU_SECONDS_METER,
  createArtifactFetcher,
  EDGE_REQUESTS_METER,
  EDGE_V2_ACTOR_NAMESPACE_FORM,
  EDGE_V2_CONTAINER_FORM,
  EDGE_V2_CRON_TRIGGER_FORM,
  EDGE_V2_CUSTOM_DOMAIN_FORM,
  EDGE_V2_KV_NAMESPACE_FORM,
  EDGE_V2_OBJECT_BUCKET_FORM,
  EDGE_V2_QUEUE_CONSUMER_FORM,
  EDGE_V2_QUEUE_FORM,
  EDGE_V2_SQLITE_DATABASE_FORM,
  EDGE_V2_SQLITE_MIGRATION_FORM,
  EDGE_V2_WORKER_FORM,
  EdgeV2MeterCollector,
  EdgeV2PortError,
  EGRESS_BYTES_METER,
  STORAGE_BYTE_SECONDS_METER,
  STORAGE_READS_METER,
  STORAGE_WRITES_METER,
  sha256Hex,
} from "../src/edge-v2/index.ts";
import {
  createSelfHostActorPort,
  createSelfHostBucketPort,
  createSelfHostContainerPort,
  createSelfHostCronPort,
  createSelfHostDomainPort,
  createSelfHostEdgeV2,
  createSelfHostKvPort,
  createSelfHostQueuePort,
  createSelfHostSqlitePort,
  createSelfHostWorkerPort,
  type DnsInstruction,
  createSystemDockerRunner,
  isHostSensitiveCliEnvKey,
  splitSqlStatements,
  type DockerCommandRunner,
} from "../src/edge-v2/selfhost/index.ts";

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "takoserver-edge-v2-selfhost-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function makeMockManifest(
  files: Array<{
    path: string;
    body: string | Uint8Array;
    mediaType?: string;
    contentType?: string;
    transactional?: boolean;
  }>,
  entrypoint?: string,
) {
  const bytesByUrl = new Map<string, Uint8Array>();
  const entries = [];
  for (const file of files) {
    const raw = typeof file.body === "string" ? new TextEncoder().encode(file.body) : file.body;
    const digest = await sha256Hex(raw);
    const url = `https://artifacts.cloudflare.net/files/${digest}/${file.path}`;
    bytesByUrl.set(url, raw);
    entries.push({
      path: file.path,
      url,
      sha256: digest,
      ...(file.mediaType ? { mediaType: file.mediaType } : {}),
      ...(file.contentType ? { contentType: file.contentType } : {}),
      ...(file.transactional !== undefined ? { transactional: file.transactional } : {}),
    });
  }
  const manifestObj = { ...(entrypoint ? { entrypoint } : {}), files: entries };
  const manifestBytes = new TextEncoder().encode(JSON.stringify(manifestObj));
  const manifestSha = await sha256Hex(manifestBytes);
  const manifestUrl = `https://artifacts.cloudflare.net/manifests/${manifestSha}.json`;
  bytesByUrl.set(manifestUrl, manifestBytes);

  const fetcher = createArtifactFetcher({
    checkHost: async () => {},
    fetch: (async (input: RequestInfo | URL) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const payload = bytesByUrl.get(url);
      if (!payload) return new Response("Not Found", { status: 404 });
      return new Response(new Uint8Array(payload), {
        status: 200,
        headers: { "Content-Length": String(payload.byteLength) },
      });
    }) as typeof fetch,
  });

  return { ref: { url: manifestUrl, sha256: manifestSha }, fetcher };
}

function makeJob(overrides: Partial<Job>): Job {
  return {
    organization: "org-selfhost",
    operationId: "op_1",
    resourceUid: "res_1",
    generation: 1,
    form: EDGE_V2_SQLITE_DATABASE_FORM,
    action: "create",
    spec: {},
    ...overrides,
  };
}

describe("Edge v2 artifact fetcher SSRF and integrity", () => {
  test("rejects 3xx redirect, non-identity Content-Encoding, SHA-256 mismatch, and SSRF host", async () => {
    const raw = new TextEncoder().encode('{"files":[]}');
    const digest = await sha256Hex(raw);

    const redirectFetcher = createArtifactFetcher({
      checkHost: async () => {},
      fetch: (async () =>
        new Response(null, {
          status: 302,
          headers: { Location: "https://other.cloudflare.net/x" },
        })) as unknown as typeof fetch,
    });
    await expect(
      redirectFetcher.fetchManifest({
        url: "https://artifacts.cloudflare.net/m.json",
        sha256: digest,
      }),
    ).rejects.toMatchObject({ code: "artifact_fetch_failed" });

    const gzipFetcher = createArtifactFetcher({
      checkHost: async () => {},
      fetch: (async () =>
        new Response(raw, {
          status: 200,
          headers: { "Content-Encoding": "gzip" },
        })) as unknown as typeof fetch,
    });
    await expect(
      gzipFetcher.fetchManifest({ url: "https://artifacts.cloudflare.net/m.json", sha256: digest }),
    ).rejects.toMatchObject({ code: "artifact_integrity_failed" });

    const mismatchFetcher = createArtifactFetcher({
      checkHost: async () => {},
      fetch: (async () => new Response("tampered", { status: 200 })) as unknown as typeof fetch,
    });
    await expect(
      mismatchFetcher.fetchManifest({
        url: "https://artifacts.cloudflare.net/m.json",
        sha256: digest,
      }),
    ).rejects.toMatchObject({ code: "artifact_integrity_failed" });

    const ssrfFetcher = createArtifactFetcher({
      checkHost: async () => {
        throw new Error("private IP");
      },
      fetch: (async () => new Response(raw, { status: 200 })) as unknown as typeof fetch,
    });
    await expect(
      ssrfFetcher.fetchManifest({ url: "https://artifacts.cloudflare.net/m.json", sha256: digest }),
    ).rejects.toMatchObject({ code: "artifact_fetch_failed" });

    // Default createArtifactFetcher() runs DNS/IP SSRF verification even when fetch is mocked
    const defaultFetcher = createArtifactFetcher({
      fetch: (async () => new Response(raw, { status: 200 })) as unknown as typeof fetch,
    });
    await expect(
      defaultFetcher.fetchManifest({
        url: "https://nonexistent.invalid-ssrf-check.net/m.json",
        sha256: digest,
      }),
    ).rejects.toMatchObject({ code: "artifact_fetch_failed" });
  });
});

describe("SelfHost SQLiteDatabase (D1Database) & SQLiteMigration", () => {
  test("tenant D1 SQL cannot change connection or transaction authority", async () => {
    const sqlite = createSelfHostSqlitePort({ rootDir: makeTempDir() });
    try {
      await sqlite.create({
        job: makeJob({ resourceUid: "res_guarded_db" }),
        inputs: {},
        artifacts: createArtifactFetcher(),
        now: Date.now,
      });
      const db = sqlite.binding("org-selfhost", "res_guarded_db");
      await db.prepare("CREATE TABLE entries (id INTEGER PRIMARY KEY, value TEXT)").run();
      await db.prepare("INSERT INTO entries(value) VALUES ('ok')").run();
      for (const sql of [
        "ATTACH DATABASE ':memory:' AS other",
        "BEGIN IMMEDIATE",
        "COMMIT",
        "SAVEPOINT tenant",
        "PRAGMA foreign_keys = OFF",
        "PRAGMA defer_foreign_keys = ON",
      ])
        await expect(Promise.resolve().then(() => db.prepare(sql).run())).rejects.toThrow();
      expect(await db.prepare("SELECT value FROM entries").first<{ value: string }>()).toEqual({
        value: "ok",
      });
      expect((await db.prepare("PRAGMA table_info(entries)").all()).success).toBe(true);
      const batch = await db.batch([
        db.prepare("INSERT INTO entries(value) VALUES ('one')"),
        db.prepare("INSERT INTO entries(value) VALUES ('two')"),
      ]);
      expect(batch).toHaveLength(2);
    } finally {
      sqlite.close();
    }
  });
  test("transactional migration defers only its leading FK check and rolls back violations", async () => {
    const sqlite = createSelfHostSqlitePort({ rootDir: makeTempDir() });
    const resourceUid = "res_deferred_migration";
    const initialSql = `
      PRAGMA defer_foreign_keys = ON;
      CREATE TABLE parents (id INTEGER PRIMARY KEY);
      CREATE TABLE children (id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES parents(id));
      INSERT INTO parents (id) VALUES (1);
      INSERT INTO children (id, parent_id) VALUES (1, 1);
    `;
    const makeMigrationJob = (ref: { url: string; sha256: string }, generation: number) =>
      makeJob({
        form: EDGE_V2_SQLITE_MIGRATION_FORM,
        resourceUid: "res_deferred_migration_job",
        generation,
        spec: {
          database: { resourceUid },
          manifest: ref,
          ledgerTable: "_takoform_migrations",
        },
      });
    try {
      await sqlite.create({
        job: makeJob({ resourceUid }),
        inputs: {},
        artifacts: createArtifactFetcher(),
        now: Date.now,
      });
      const initial = await makeMockManifest([{ path: "0001_init.sql", body: initialSql }]);
      await sqlite.migrate({
        job: makeMigrationJob(initial.ref, 1),
        inputs: {},
        artifacts: initial.fetcher,
        now: Date.now,
      });
      const db = sqlite.binding("org-selfhost", resourceUid);
      expect(await db.prepare("PRAGMA foreign_keys").first<{ foreign_keys: number }>()).toEqual({
        foreign_keys: 1,
      });
      expect(
        await db.prepare("PRAGMA defer_foreign_keys").first<{ defer_foreign_keys: number }>(),
      ).toEqual({
        defer_foreign_keys: 0,
      });
      await expect(
        Promise.resolve().then(() => db.prepare("PRAGMA defer_foreign_keys = ON").run()),
      ).rejects.toThrow();

      const invalid = await makeMockManifest([
        { path: "0001_init.sql", body: initialSql },
        {
          path: "0002_bad.sql",
          body: "PRAGMA defer_foreign_keys = ON; DELETE FROM parents WHERE id = 1;",
        },
      ]);
      await expect(
        sqlite.migrate({
          job: makeMigrationJob(invalid.ref, 2),
          inputs: {},
          artifacts: invalid.fetcher,
          now: Date.now,
        }),
      ).rejects.toMatchObject({ code: "migration_sql_failed" });
      expect(await db.prepare("SELECT id FROM parents").first<{ id: number }>()).toEqual({ id: 1 });
      expect(
        await db.prepare("SELECT COUNT(*) AS n FROM _takoform_migrations").first<{ n: number }>(),
      ).toEqual({
        n: 1,
      });
      expect(await db.prepare("PRAGMA foreign_keys").first<{ foreign_keys: number }>()).toEqual({
        foreign_keys: 1,
      });
      expect(
        await db.prepare("PRAGMA defer_foreign_keys").first<{ defer_foreign_keys: number }>(),
      ).toEqual({
        defer_foreign_keys: 0,
      });

      const misplaced = await makeMockManifest([
        { path: "0001_init.sql", body: initialSql },
        {
          path: "0002_bad.sql",
          body: "INSERT INTO parents (id) VALUES (2); PRAGMA defer_foreign_keys = ON;",
        },
      ]);
      await expect(
        sqlite.migrate({
          job: makeMigrationJob(misplaced.ref, 2),
          inputs: {},
          artifacts: misplaced.fetcher,
          now: Date.now,
        }),
      ).rejects.toMatchObject({ code: "migration_sql_failed" });
      expect(await db.prepare("SELECT id FROM parents WHERE id = 2").first()).toBeNull();

      for (const forbidden of [
        "PRAGMA foreign_keys = OFF",
        "PRAGMA trusted_schema = ON",
        "ATTACH DATABASE ':memory:' AS other",
      ]) {
        const unrelated = await makeMockManifest([
          { path: "0001_init.sql", body: initialSql },
          { path: "0002_rejected.sql", body: `PRAGMA defer_foreign_keys = ON; ${forbidden};` },
        ]);
        await expect(
          sqlite.migrate({
            job: makeMigrationJob(unrelated.ref, 2),
            inputs: {},
            artifacts: unrelated.fetcher,
            now: Date.now,
          }),
        ).rejects.toMatchObject({ code: "migration_sql_failed" });
      }
      expect(
        await db.prepare("SELECT COUNT(*) AS n FROM _takoform_migrations").first<{ n: number }>(),
      ).toEqual({ n: 1 });

      const valid = await makeMockManifest([
        { path: "0001_init.sql", body: initialSql },
        {
          path: "0002_repair.sql",
          body: `PRAGMA defer_foreign_keys = ON;
            DELETE FROM parents WHERE id = 1;
            INSERT INTO parents (id) VALUES (1);
            ALTER TABLE parents ADD COLUMN obsolete TEXT;
            ALTER TABLE parents DROP COLUMN obsolete;`,
        },
      ]);
      const applied = await sqlite.migrate({
        job: makeMigrationJob(valid.ref, 2),
        inputs: {},
        artifacts: valid.fetcher,
        now: Date.now,
      });
      expect(applied.observed.appliedCount).toBe(2);
      expect(
        await db.prepare("SELECT parent_id FROM children").first<{ parent_id: number }>(),
      ).toEqual({ parent_id: 1 });
      const columns = await db.prepare("PRAGMA table_info(parents)").all<{ name: string }>();
      expect(columns.results.map((column) => column.name)).toEqual(["id"]);
    } finally {
      sqlite.close();
    }
  });
  test("supports FTS5, JSON1, FK, trigger-inclusive changes, >=100 params/batch rollback, 1050+ stmt / >1MiB migration, fail-closed transactional:false, and snapshot export", async () => {
    const dir = makeTempDir();
    const meters = new EdgeV2MeterCollector();
    const sqlite = createSelfHostSqlitePort({ rootDir: dir, meters });
    try {
      const created = await sqlite.create({
        job: makeJob({ resourceUid: "res_db1" }),
        inputs: {},
        artifacts: createArtifactFetcher(),
        now: Date.now,
      });
      expect(created.observed.exists).toBe(true);
      expect(typeof created.observed.sqliteVersion).toBe("string");
      expect(typeof created.output.databaseId).toBe("string");

      // Migration 1: schema + trigger + FTS5 + JSON1 + 1050 inserts (> 1000 stmts) + > 1 MiB padding comment
      const inserts = Array.from(
        { length: 1050 },
        (_, i) => `INSERT INTO items(name, meta) VALUES ('item_${i}', json_object('idx', ${i}));`,
      ).join("\n");
      const commentPad = `-- ${"x".repeat(1_050_000)}\n`;
      const sql1 = `
        CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL, meta TEXT NOT NULL);
        CREATE TABLE audit (id INTEGER PRIMARY KEY, item_id INTEGER REFERENCES items(id));
        CREATE TRIGGER items_audit AFTER INSERT ON items BEGIN
          INSERT INTO audit(item_id) VALUES (NEW.id);
        END;
        CREATE VIRTUAL TABLE docs_fts USING fts5(body);
        ${commentPad}
        ${inserts}
      `;
      expect(Buffer.byteLength(sql1)).toBeGreaterThan(1_048_576);

      const mig1 = await makeMockManifest([{ path: "0001_init.sql", body: sql1 }]);
      const applied1 = await sqlite.migrate({
        job: makeJob({
          form: EDGE_V2_SQLITE_MIGRATION_FORM,
          resourceUid: "res_mig1",
          spec: {
            database: { resourceUid: "res_db1" },
            manifest: mig1.ref,
            ledgerTable: "_takoform_migrations",
          },
        }),
        inputs: {},
        artifacts: mig1.fetcher,
        now: Date.now,
      });
      expect(applied1.observed.appliedCount).toBe(1);
      expect(applied1.observed.lastAppliedPath).toBe("0001_init.sql");
      expect(applied1.observed.manifestSha256).toBe(mig1.ref.sha256);
      expect(applied1.output).toEqual({
        databaseResourceUid: "res_db1",
        ledgerTable: "_takoform_migrations",
        appliedCount: 1,
      });

      const db = sqlite.binding("org-selfhost", "res_db1");
      // Verify exact spec ledger schema: (path TEXT PRIMARY KEY, sha256 TEXT NOT NULL, applied_at TEXT NOT NULL)
      const ledgerCols = await db.prepare("PRAGMA table_info(_takoform_migrations)").all<{
        name: string;
        pk: number;
      }>();
      expect(ledgerCols.results.map((c) => c.name)).toEqual(["path", "sha256", "applied_at"]);
      expect(ledgerCols.results.find((c) => c.name === "path")?.pk).toBe(1);
      const countRow = await db.prepare("SELECT COUNT(*) AS c FROM items").first<{ c: number }>();
      expect(countRow?.c).toBe(1050);

      // Trigger-inclusive changes: 1 insert into items + 1 trigger insert into audit = 2 changes
      const ins = await db
        .prepare("INSERT INTO items(name, meta) VALUES (?, ?)")
        .bind("extra", '{"k":1}')
        .run();
      expect(ins.meta.changes).toBe(2);
      expect(ins.meta.changed_db).toBe(true);

      // FTS5 + JSON1 + raw({ columnNames: true })
      await db
        .prepare("INSERT INTO docs_fts(body) VALUES (?)")
        .bind("portable serverless sqlite")
        .run();
      const raw = await db
        .prepare("SELECT json_extract(meta, '$.idx') AS idx FROM items WHERE name = ?")
        .bind("item_42")
        .raw({ columnNames: true });
      expect(raw).toEqual([["idx"], [42]]);
      const fts = await db
        .prepare("SELECT body FROM docs_fts WHERE docs_fts MATCH ?")
        .bind("serverless")
        .first<string>("body");
      expect(fts).toBe("portable serverless sqlite");

      // >= 100 bind params
      const rowsSql = Array.from({ length: 105 }, () => "(?)").join(",");
      const vals = Array.from({ length: 105 }, (_, i) => i + 1);
      const sumRes = await db
        .prepare(`WITH t(value) AS (VALUES ${rowsSql}) SELECT SUM(value) AS total FROM t`)
        .bind(...vals)
        .first<number>("total");
      expect(sumRes).toBe(5565);

      // Rejects undefined, bigint, NaN, Infinity, ATTACH, PRAGMA foreign_keys = OFF
      expect(() => db.prepare("SELECT ?").bind(undefined)).toThrow(TypeError);
      expect(() => db.prepare("SELECT ?").bind(1n)).toThrow(TypeError);
      expect(() => db.prepare("SELECT ?").bind(Number.NaN)).toThrow(TypeError);
      expect(() => db.prepare("ATTACH DATABASE ':memory:' AS evil")).toThrow();
      expect(() => db.prepare("PRAGMA foreign_keys = OFF")).toThrow();

      // Atomic batch (>= 100 statements) + concurrent batch serialization + rollback on FK violation
      const batchStmts = Array.from({ length: 105 }, (_, i) =>
        db.prepare("INSERT INTO items(name, meta) VALUES (?, ?)").bind(`b_${i}`, "{}"),
      );
      const batchRes = await db.batch(batchStmts);
      expect(batchRes).toHaveLength(105);

      const [cb1, cb2] = await Promise.all([
        db.batch([db.prepare("INSERT INTO items(name, meta) VALUES (?, ?)").bind("conc_1", "{}")]),
        db.batch([db.prepare("INSERT INTO items(name, meta) VALUES (?, ?)").bind("conc_2", "{}")]),
      ]);
      expect(cb1).toHaveLength(1);
      expect(cb2).toHaveLength(1);

      await expect(
        db.batch([
          db.prepare("INSERT INTO items(name, meta) VALUES (?, ?)").bind("will_rollback", "{}"),
          db.prepare("INSERT INTO audit(item_id) VALUES (?)").bind(999_999), // FK violation!
        ]),
      ).rejects.toThrow();
      expect(
        await db.prepare("SELECT id FROM items WHERE name = ?").bind("will_rollback").first(),
      ).toBeNull();

      // Fail-closed on transactional: false (never silently substitute PRAGMA defer_foreign_keys = ON!)
      const migNonTx = await makeMockManifest([
        { path: "0001_init.sql", body: sql1 },
        { path: "0002_nontx.sql", body: "CREATE TABLE t2(id INT);", transactional: false },
      ]);
      await expect(
        sqlite.migrate({
          job: makeJob({
            form: EDGE_V2_SQLITE_MIGRATION_FORM,
            resourceUid: "res_mig1",
            generation: 2,
            action: "update",
            spec: {
              database: { resourceUid: "res_db1" },
              manifest: migNonTx.ref,
              ledgerTable: "_takoform_migrations",
            },
          }),
          inputs: {},
          artifacts: migNonTx.fetcher,
          now: Date.now,
        }),
      ).rejects.toMatchObject({ code: "unsupported_non_transactional_migration" });

      // Unsorted or non-.sql migration paths fail with migration_order_invalid
      const migUnsorted = await makeMockManifest([
        { path: "0002_b.sql", body: "CREATE TABLE tb(id INT);" },
        { path: "0001_a.sql", body: "CREATE TABLE ta(id INT);" },
      ]);
      await expect(
        sqlite.migrate({
          job: makeJob({
            form: EDGE_V2_SQLITE_MIGRATION_FORM,
            resourceUid: "res_mig1",
            generation: 2,
            action: "update",
            spec: {
              database: { resourceUid: "res_db1" },
              manifest: migUnsorted.ref,
              ledgerTable: "_takoform_migrations",
            },
          }),
          inputs: {},
          artifacts: migUnsorted.fetcher,
          now: Date.now,
        }),
      ).rejects.toMatchObject({ code: "migration_order_invalid" });

      const migNonSql = await makeMockManifest([{ path: "0001_init.txt", body: "SELECT 1;" }]);
      await expect(
        sqlite.migrate({
          job: makeJob({
            form: EDGE_V2_SQLITE_MIGRATION_FORM,
            resourceUid: "res_mig1",
            generation: 2,
            action: "update",
            spec: {
              database: { resourceUid: "res_db1" },
              manifest: migNonSql.ref,
              ledgerTable: "_takoform_migrations",
            },
          }),
          inputs: {},
          artifacts: migNonSql.fetcher,
          now: Date.now,
        }),
      ).rejects.toMatchObject({ code: "migration_order_invalid" });

      // Explicit BEGIN/COMMIT inside transactional migration fails with migration_sql_failed
      const migExplicitTx = await makeMockManifest([
        { path: "0001_init.sql", body: sql1 },
        { path: "0002_tx.sql", body: "BEGIN; CREATE TABLE tx_bad(id INT); COMMIT;" },
      ]);
      await expect(
        sqlite.migrate({
          job: makeJob({
            form: EDGE_V2_SQLITE_MIGRATION_FORM,
            resourceUid: "res_mig1",
            generation: 2,
            action: "update",
            spec: {
              database: { resourceUid: "res_db1" },
              manifest: migExplicitTx.ref,
              ledgerTable: "_takoform_migrations",
            },
          }),
          inputs: {},
          artifacts: migExplicitTx.fetcher,
          now: Date.now,
        }),
      ).rejects.toMatchObject({ code: "migration_sql_failed" });

      // Prefix history mismatch fails closed
      const migTampered = await makeMockManifest([
        { path: "0001_init.sql", body: "CREATE TABLE altered(id INT);" },
      ]);
      await expect(
        sqlite.migrate({
          job: makeJob({
            form: EDGE_V2_SQLITE_MIGRATION_FORM,
            resourceUid: "res_mig1",
            generation: 2,
            action: "update",
            spec: {
              database: { resourceUid: "res_db1" },
              manifest: migTampered.ref,
              ledgerTable: "_takoform_migrations",
            },
          }),
          inputs: {},
          artifacts: migTampered.fetcher,
          now: Date.now,
        }),
      ).rejects.toMatchObject({ code: "migration_history_mismatch" });

      // Consistent VACUUM INTO snapshot export
      const snap = (await sqlite.exportSnapshot("org-selfhost", "res_db1")) as Uint8Array;
      expect(new TextDecoder().decode(snap.subarray(0, 15))).toBe("SQLite format 3");
      const verifyPath = join(dir, "verified-export.sqlite");
      writeFileSync(verifyPath, snap);
      const exportedDb = new DatabaseSync(verifyPath, { readOnly: true });
      const exportedCount = (
        exportedDb.prepare("SELECT COUNT(*) AS c FROM items").get() as { c: number }
      ).c;
      exportedDb.close();
      expect(exportedCount).toBe(1158);
      expect(meters.snapshot().some((m) => m.meter === STORAGE_READS_METER)).toBe(true);
      expect(meters.snapshot().some((m) => m.meter === STORAGE_WRITES_METER)).toBe(true);
    } finally {
      sqlite.close();
    }
  });

  test("splitSqlStatements and sqlite.migrate preserve multi-statement triggers containing nested CASE..END and string/comment keywords", async () => {
    const script = `
      CREATE TABLE src (id INTEGER PRIMARY KEY, score INTEGER NOT NULL, note TEXT NOT NULL);
      CREATE TABLE dst (id INTEGER PRIMARY KEY, label TEXT NOT NULL);
      CREATE TABLE cleanup_log (src_id INTEGER NOT NULL);
      CREATE TRIGGER src_process
      AFTER INSERT ON src
      WHEN (CASE WHEN NEW.score >= 0 THEN 1 ELSE 0 END = 1)
      BEGIN
        INSERT INTO dst(label)
        SELECT CASE
          WHEN NEW.score > 10 THEN
            CASE WHEN NEW.note = 'END' THEN 'high-end' ELSE 'high' END
          ELSE 'low'
        END;
        -- END and CASE inside line comment must not alter depth
        /* CASE BEGIN END inside block comment must not alter depth */
        INSERT INTO cleanup_log(src_id) VALUES (NEW.id);
      END;
      SELECT CASE WHEN 1 = 1 THEN 'END' ELSE 'other' END AS outside_case;
    `;
    const statements = splitSqlStatements(script);
    expect(statements).toHaveLength(5);
    expect(statements[3]).toContain("CREATE TRIGGER src_process");
    expect(statements[3]).toContain("INSERT INTO cleanup_log(src_id) VALUES (NEW.id);");
    expect(statements[3]?.trimEnd().endsWith("END")).toBe(true);
    expect(statements[4]).toContain("outside_case");

    // Verify full migration execution and trigger firing against native SQLite
    const dir = makeTempDir();
    const sqlite = createSelfHostSqlitePort({ rootDir: dir });
    try {
      await sqlite.create({
        job: makeJob({ form: EDGE_V2_SQLITE_DATABASE_FORM, resourceUid: "res_db_case" }),
        inputs: {},
        artifacts: createArtifactFetcher(),
        now: Date.now,
      });
      const mig = await makeMockManifest([{ path: "0001_case_trigger.sql", body: script }]);
      const applied = await sqlite.migrate({
        job: makeJob({
          form: EDGE_V2_SQLITE_MIGRATION_FORM,
          resourceUid: "res_mig_case",
          spec: {
            database: { resourceUid: "res_db_case" },
            manifest: mig.ref,
            ledgerTable: "_takoform_migrations",
          },
        }),
        inputs: {},
        artifacts: mig.fetcher,
        now: Date.now,
      });
      expect(applied.observed.appliedCount).toBe(1);

      const db = sqlite.binding("org-selfhost", "res_db_case");
      await db.prepare("INSERT INTO src(score, note) VALUES (?, ?)").bind(20, "END").run();
      await db.prepare("INSERT INTO src(score, note) VALUES (?, ?)").bind(5, "ok").run();
      const labels = await db
        .prepare("SELECT label FROM dst ORDER BY id ASC")
        .all<{ label: string }>();
      expect(labels.results.map((r) => r.label)).toEqual(["high-end", "low"]);
      const logs = await db.prepare("SELECT COUNT(*) AS n FROM cleanup_log").first<{ n: number }>();
      expect(logs?.n).toBe(2);
    } finally {
      sqlite.close();
    }
  });

  test("splitSqlStatements and sqlite.migrate ignore dot-qualified keywords (NEW.begin / NEW.end) inside CREATE TRIGGER", async () => {
    const script = `
      CREATE TABLE spans (id INTEGER PRIMARY KEY, "begin" TEXT, "end" TEXT);
      CREATE TABLE span_log (id INTEGER PRIMARY KEY AUTOINCREMENT, val TEXT NOT NULL);
      CREATE TRIGGER spans_audit
      AFTER INSERT ON spans
      WHEN NEW.begin IS NOT NULL
      BEGIN
        INSERT INTO span_log(val) SELECT NEW.end;
        INSERT INTO span_log(val) VALUES (NEW.begin);
      END;
    `;
    const statements = splitSqlStatements(script);
    expect(statements).toHaveLength(3);
    expect(statements[2]).toContain("CREATE TRIGGER spans_audit");
    expect(statements[2]).toContain("VALUES (NEW.begin);");
    expect(statements[2]?.trimEnd().endsWith("END")).toBe(true);

    const dir = makeTempDir();
    const sqlite = createSelfHostSqlitePort({ rootDir: dir });
    try {
      await sqlite.create({
        job: makeJob({ form: EDGE_V2_SQLITE_DATABASE_FORM, resourceUid: "res_db_dot" }),
        inputs: {},
        artifacts: createArtifactFetcher(),
        now: Date.now,
      });
      const mig = await makeMockManifest([{ path: "0001_dot_trigger.sql", body: script }]);
      const applied = await sqlite.migrate({
        job: makeJob({
          form: EDGE_V2_SQLITE_MIGRATION_FORM,
          resourceUid: "res_mig_dot",
          spec: {
            database: { resourceUid: "res_db_dot" },
            manifest: mig.ref,
            ledgerTable: "_takoform_migrations",
          },
        }),
        inputs: {},
        artifacts: mig.fetcher,
        now: Date.now,
      });
      expect(applied.observed.appliedCount).toBe(1);

      const db = sqlite.binding("org-selfhost", "res_db_dot");
      await db
        .prepare('INSERT INTO spans("begin", "end") VALUES (?, ?)')
        .bind("2026-01-01", "2026-12-31")
        .run();
      await db.prepare('INSERT INTO spans("begin", "end") VALUES (?, ?)').bind(null, "skip").run();
      const rows = await db
        .prepare("SELECT val FROM span_log ORDER BY id ASC")
        .all<{ val: string }>();
      expect(rows.results.map((r) => r.val)).toEqual(["2026-12-31", "2026-01-01"]);
    } finally {
      sqlite.close();
    }
  });
});

describe("SelfHost KVNamespace, ObjectBucket, Queue/QueueConsumer, CronTrigger", () => {
  test("KVNamespace supports get/put/delete/list cursor, TTL, key validation, and NDJSON export", async () => {
    const dir = makeTempDir();
    let clockMs = Date.UTC(2026, 11, 22, 12, 0, 0);
    const kv = createSelfHostKvPort({ rootDir: dir, now: () => clockMs });
    try {
      const kvCreated = await kv.create({
        job: makeJob({ form: EDGE_V2_KV_NAMESPACE_FORM, resourceUid: "res_kv1" }),
        inputs: {},
        artifacts: createArtifactFetcher(),
        now: () => clockMs,
      });
      expect(typeof kvCreated.output.namespaceId).toBe("string");
      const ns = kv.binding("org-selfhost", "res_kv1");
      await expect(ns.put("", "x")).rejects.toThrow(TypeError);
      await expect(ns.put(".", "x")).rejects.toThrow(TypeError);
      await expect(ns.put("..", "x")).rejects.toThrow(TypeError);
      await expect(ns.put("a", "x", { expirationTtl: 30 })).rejects.toThrow(RangeError);
      await expect(
        ns.put("a", "x", { expiration: Math.floor(clockMs / 1000) + 30 }),
      ).rejects.toThrow(RangeError);

      await ns.put("app:a", JSON.stringify({ n: 1 }), { metadata: { v: 1 } });
      await ns.put("app:b", "temp", { expirationTtl: 60 });
      await ns.put("app:c", "stay");

      const got = await ns.getWithMetadata<{ n: number }, { v: number }>("app:a", "json");
      expect(got).toEqual({ value: { n: 1 }, metadata: { v: 1 }, cacheStatus: null });

      const p1 = await ns.list({ prefix: "app:", limit: 2 });
      expect(p1.keys.map((k) => k.name)).toEqual(["app:a", "app:b"]);
      expect(p1.list_complete).toBe(false);
      const p2 = await ns.list({ prefix: "app:", cursor: p1.cursor });
      expect(p2.keys.map((k) => k.name)).toEqual(["app:c"]);
      expect(p2.list_complete).toBe(true);

      // Advance clock past TTL -> app:b expires
      clockMs += 61_000;
      expect(await ns.get("app:b")).toBeNull();
      const exp = await kv.exportPage("org-selfhost", "res_kv1", null, 10);
      expect(exp?.entries.map((e) => e.key)).toEqual(["app:a", "app:c"]);

      // A page holds at most 8 MiB of values, or one longer value.
      const MiB = 1024 * 1024;
      for (const [key, size] of [
        ["big:1", 5],
        ["big:2", 5],
        ["big:3", 20],
        ["big:4", 1],
      ] as const)
        await ns.put(key, new Uint8Array(size * MiB));
      const pages: string[][] = [];
      let cursor: string | null = null;
      do {
        const page = await kv.exportPage("org-selfhost", "res_kv1", cursor, 1000);
        pages.push(page?.entries.map((e) => e.key) ?? []);
        cursor = page?.nextCursor ?? null;
      } while (cursor !== null);
      expect(pages).toEqual([["app:a", "app:c", "big:1"], ["big:2"], ["big:3"], ["big:4"]]);
    } finally {
      kv.close();
    }
  });

  test("ObjectBucket supports R2Bucket onlyIf ETag CAS, Headers, writeHttpMetadata, bytes(), range, startAfter, put(null)", async () => {
    const dir = makeTempDir();
    const bucket = createSelfHostBucketPort({ rootDir: dir });
    try {
      const bktCreated = await bucket.create({
        job: makeJob({ form: EDGE_V2_OBJECT_BUCKET_FORM, resourceUid: "res_bkt1" }),
        inputs: {},
        artifacts: createArtifactFetcher(),
        now: Date.now,
      });
      expect(typeof bktCreated.output.bucketId).toBe("string");
      const r2 = bucket.binding("org-selfhost", "res_bkt1");

      // Custom metadata > 2 KiB rejected
      await expect(
        r2.put("oversized-meta.txt", "x", { customMetadata: { big: "a".repeat(2100) } }),
      ).rejects.toThrow(RangeError);

      // put(null) -> 0-byte object
      const empty = await r2.put("dir/empty.txt", null, {
        httpMetadata: new Headers({ "content-type": "text/plain", "cache-control": "max-age=60" }),
        customMetadata: { owner: "edge" },
        onlyIf: { etagDoesNotMatch: "*" },
      });
      expect(empty?.size).toBe(0);
      // Create-only CAS fails on second write
      const dup = await r2.put("dir/empty.txt", "overwrite", { onlyIf: { etagDoesNotMatch: "*" } });
      expect(dup).toBeNull();

      // Sliced Uint8Array view + optimistic ETag CAS
      const backing = new TextEncoder().encode("XXhello-worldYY");
      const sliced = backing.subarray(2, 13); // "hello-world"
      const updated = await r2.put("dir/empty.txt", sliced, {
        httpMetadata: { contentType: "text/plain; charset=utf-8" },
        onlyIf: { etagMatches: empty!.etag },
      });
      expect(updated?.size).toBe(11);

      // Conditional GET mismatch returns metadata without body
      const notModified = await r2.get("dir/empty.txt", {
        onlyIf: { etagDoesNotMatch: updated!.etag },
      });
      expect(notModified).not.toBeNull();
      expect("body" in notModified!).toBe(false);

      // Range GET via object AND via Headers + bytes() + writeHttpMetadata
      const ranged = await r2.get("dir/empty.txt", { range: { offset: 6, length: 5 } });
      expect(ranged && "bytes" in ranged).toBe(true);
      if (!ranged || !("bytes" in ranged)) throw new Error("expected body");
      expect(new TextDecoder().decode(await ranged.bytes())).toBe("world");
      const outHeaders = new Headers();
      ranged.writeHttpMetadata(outHeaders);
      expect(outHeaders.get("content-type")).toBe("text/plain; charset=utf-8");

      const headerRanged = await r2.get("dir/empty.txt", {
        range: new Headers({ Range: "bytes=0-4" }),
      });
      expect(headerRanged && "text" in headerRanged).toBe(true);
      if (!headerRanged || !("text" in headerRanged)) throw new Error("expected body");
      expect(await headerRanged.text()).toBe("hello");

      const suffixRanged = await r2.get("dir/empty.txt", {
        range: new Headers({ Range: "bytes=-5" }),
      });
      expect(suffixRanged && "text" in suffixRanged).toBe(true);
      if (!suffixRanged || !("text" in suffixRanged)) throw new Error("expected body");
      expect(await suffixRanged.text()).toBe("world");

      // list with delimiter, startAfter, include, and cursor pagination without duplicate prefixes
      await r2.put("dir/z.txt", "z");
      await r2.put("sub/a.txt", "a");
      const listed = await r2.list({
        delimiter: "/",
        startAfter: "dir/empty.txt",
        include: ["httpMetadata"],
      });
      expect(listed.delimitedPrefixes).toEqual(["dir/", "sub/"]);

      // Multi-key prefix pagination with limit: 1 must not re-emit "dir/" on page 2
      const dp1 = await r2.list({ delimiter: "/", limit: 1 });
      expect(dp1.delimitedPrefixes).toEqual(["dir/"]);
      expect(dp1.truncated).toBe(true);
      const dp2 = await r2.list({ delimiter: "/", limit: 1, cursor: dp1.cursor });
      expect(dp2.delimitedPrefixes).toEqual(["sub/"]);
      expect(dp2.truncated).toBe(false);

      await r2.delete(["dir/empty.txt", "dir/z.txt"]);
      expect(await r2.head("dir/empty.txt")).toBeNull();
    } finally {
      bucket.close();
    }
  });

  test("Queue & QueueConsumer support immutable queueName, MessageBatch ack/retry/DLQ, and single consumer guard", async () => {
    const dir = makeTempDir();
    let clockMs = Date.UTC(2026, 11, 22, 12, 0, 0);
    const meters = new EdgeV2MeterCollector();
    const queue = createSelfHostQueuePort({ rootDir: dir, meters, now: () => clockMs });
    try {
      const q1 = await queue.create({
        job: makeJob({
          form: EDGE_V2_QUEUE_FORM,
          resourceUid: "res_q1",
          spec: { messageRetentionSeconds: 3600 },
        }),
        inputs: {},
        artifacts: createArtifactFetcher(),
        now: () => clockMs,
      });
      const dlq = await queue.create({
        job: makeJob({
          form: EDGE_V2_QUEUE_FORM,
          resourceUid: "res_dlq",
          spec: { messageRetentionSeconds: 3600 },
        }),
        inputs: {},
        artifacts: createArtifactFetcher(),
        now: () => clockMs,
      });
      expect(typeof q1.output.queueId).toBe("string");
      expect(typeof q1.output.queueName).toBe("string");
      expect(q1.output.queueName).not.toBe(dlq.output.queueName);

      const qcObs = await queue.attachConsumer({
        job: makeJob({
          form: EDGE_V2_QUEUE_CONSUMER_FORM,
          resourceUid: "res_qc1",
          spec: {
            queue: { resourceUid: "res_q1" },
            worker: { resourceUid: "res_w1" },
            deadLetterQueue: { resourceUid: "res_dlq" },
            maxBatchSize: 10,
            maxBatchTimeoutSeconds: 5,
            maxRetries: 1,
            retryDelaySeconds: 0,
          },
        }),
        inputs: {},
        artifacts: createArtifactFetcher(),
        now: () => clockMs,
      });
      expect(typeof qcObs.output.consumerId).toBe("string");

      // Second consumer on same queue fails closed with dependency_conflict
      await expect(
        queue.attachConsumer({
          job: makeJob({
            form: EDGE_V2_QUEUE_CONSUMER_FORM,
            resourceUid: "res_qc2",
            spec: {
              queue: { resourceUid: "res_q1" },
              worker: { resourceUid: "res_w2" },
              maxBatchSize: 10,
              maxBatchTimeoutSeconds: 5,
              maxRetries: 1,
              retryDelaySeconds: 0,
            },
          }),
          inputs: {},
          artifacts: createArtifactFetcher(),
          now: () => clockMs,
        }),
      ).rejects.toMatchObject({ code: "dependency_conflict" });

      const producer = queue.binding("org-selfhost", "res_q1");
      await producer.sendBatch([{ body: { id: "ok" }, contentType: "json" }, { body: "fail-me" }], {
        contentType: "text",
      });

      // Attempt 1: ack first, then retryAll() must NOT overwrite first's explicit ack()
      const r1 = await queue.deliverBatch("org-selfhost", "res_qc1", (batch) => {
        expect(batch.queue).toBe(q1.output.queueName as string);
        expect(batch.messages).toHaveLength(2);
        expect(batch.messages[1]?.body).toBe("fail-me");
        batch.messages[0]!.ack();
        batch.retryAll({ delaySeconds: 0 });
      });
      expect(r1).toEqual({ delivered: 2, acked: 1, retried: 1, deadLettered: 0 });

      // Attempt 2 (= 1 + maxRetries): handler throws -> moves remaining message to DLQ!
      const r2 = await queue.deliverBatch("org-selfhost", "res_qc1", () => {
        throw new Error("boom");
      });
      expect(r2).toEqual({ delivered: 1, acked: 0, retried: 0, deadLettered: 1 });
      expect(queue.backlogSize("org-selfhost", "res_q1")).toBe(0);
      expect(queue.backlogSize("org-selfhost", "res_dlq")).toBe(1);

      // Delivery read metering on consumerUid: 1-unit small message + 2-unit >64 KiB message = 3 reads.
      const beforeReads =
        meters
          .snapshot()
          .find((m) => m.resourceUid === "res_qc1" && m.meter === STORAGE_READS_METER)?.quantity ??
        0;
      expect(beforeReads).toBe(3); // r1 (2 small msgs) + r2 (1 small msg retried)
      await producer.send("x".repeat(70_000), { contentType: "text" });
      await producer.send("small", { contentType: "text" });
      const r3 = await queue.deliverBatch("org-selfhost", "res_qc1", (batch) => {
        batch.ackAll();
      });
      expect(r3).toEqual({ delivered: 2, acked: 2, retried: 0, deadLettered: 0 });
      const afterReads =
        meters
          .snapshot()
          .find((m) => m.resourceUid === "res_qc1" && m.meter === STORAGE_READS_METER)?.quantity ??
        0;
      expect(afterReads).toBe(6); // +2 (70 KiB) +1 (small)
    } finally {
      queue.close();
    }
  });

  test("CronTrigger enforces Vixie UTC union, non-optional noRetry(), waitUntil, and never replays paused ticks", async () => {
    let clockMs = Date.UTC(2026, 11, 22, 10, 0, 0);
    const meters = new EdgeV2MeterCollector();
    const cron = createSelfHostCronPort({ meters, now: () => clockMs });
    const cronObs = await cron.upsert({
      job: makeJob({
        form: EDGE_V2_CRON_TRIGGER_FORM,
        resourceUid: "res_cron1",
        spec: { worker: { resourceUid: "res_w1" }, cron: "*/5 * * * *" },
      }),
      inputs: {},
      artifacts: createArtifactFetcher(),
      now: () => clockMs,
    });
    expect(typeof cronObs.output.triggerId).toBe("string");
    expect(cronObs.output.cron).toBe("*/5 * * * *");

    let waitUntilDone = false;
    const fired1 = await cron.tick(clockMs, (_org, _w, controller, ctx) => {
      expect(controller.cron).toBe("*/5 * * * *");
      expect(controller.scheduledTime).toBe(clockMs);
      controller.noRetry();
      ctx.waitUntil(
        Promise.resolve().then(() => {
          waitUntilDone = true;
        }),
      );
    });
    expect(fired1).toHaveLength(1);
    expect(fired1[0]?.noRetry).toBe(true);
    expect(waitUntilDone).toBe(true);

    // Pause during 10:05 and 10:10, then resume at 10:12 -> must NOT replay 10:05 or 10:10!
    cron.pause("org-selfhost");
    clockMs = Date.UTC(2026, 11, 22, 10, 5, 0);
    expect(await cron.tick(clockMs, () => {})).toHaveLength(0);
    clockMs = Date.UTC(2026, 11, 22, 10, 12, 0);
    cron.resume("org-selfhost");
    expect(await cron.tick(Date.UTC(2026, 11, 22, 10, 10, 0), () => {})).toHaveLength(0);
    expect(await cron.tick(Date.UTC(2026, 11, 22, 10, 15, 0), () => {})).toHaveLength(1);
    expect(meters.snapshot().find((m) => m.meter === EDGE_REQUESTS_METER)?.quantity).toBe(2);
  });
});

describe("SelfHost Worker, CustomDomain, ActorNamespace, and Container", () => {
  test("code Worker provisioning fails before mutation unless a test handler is explicitly mounted", async () => {
    const dir = makeTempDir();
    const worker = createSelfHostWorkerPort({ rootDir: dir });
    const bundle = await makeMockManifest(
      [
        {
          path: "index.js",
          body: "export default { fetch() { return new Response('never mounted'); } };",
        },
      ],
      "index.js",
    );
    await expect(
      worker.deploy({
        job: makeJob({
          form: EDGE_V2_WORKER_FORM,
          resourceUid: "res_without_runtime",
          spec: {
            compatibilityDate: "2026-12-22",
            compatibilityFlags: [],
            code: { manifest: bundle.ref },
            vars: {},
            requiredSecrets: [],
          },
        }),
        inputs: {},
        artifacts: bundle.fetcher,
        now: Date.now,
      }),
    ).rejects.toMatchObject({ code: "target_unavailable" });
    expect(worker.inspect("org-selfhost", "res_without_runtime")).toBeNull();
    expect(() =>
      worker.registerHandler(
        "org-selfhost",
        "res_without_runtime",
        async () => new Response("unsafe"),
      ),
    ).toThrow("In-process Worker handlers are disabled");
  });

  test("Worker handles blue/green swap, htmlHandling, hyphenated notFoundHandling, 405 on assets-only POST, and actor class export checks", async () => {
    const dir = makeTempDir();
    const worker = createSelfHostWorkerPort({
      rootDir: dir,
      allowTestHandlers: true,
      resolveActorClass: (_org, uid) => (uid === "res_actor1" ? "ChatRoom" : null),
    });

    // Assets-only Worker with 404-page, auto-trailing-slash, and custom mediaType
    const assets1 = await makeMockManifest([
      { path: "index.html", body: "<h1>Home</h1>", mediaType: "text/html; charset=utf-8" },
      { path: "about.html", body: "<h1>About</h1>", mediaType: "text/html; charset=utf-8" },
      { path: "docs/index.html", body: "<h1>Docs</h1>", mediaType: "text/html; charset=utf-8" },
      { path: "404.html", body: "<h1>Missing</h1>", mediaType: "text/html; charset=utf-8" },
      { path: "app.data", body: '{"v":2}', mediaType: "application/vnd.custom+json" },
    ]);
    const obs1 = await worker.deploy({
      job: makeJob({
        form: EDGE_V2_WORKER_FORM,
        resourceUid: "res_static",
        spec: {
          compatibilityDate: "2026-12-22",
          compatibilityFlags: [],
          assets: {
            manifest: assets1.ref,
            runWorkerFirst: false,
            htmlHandling: "auto-trailing-slash",
            notFoundHandling: "404-page",
          },
          vars: {},
          requiredSecrets: [],
        },
      }),
      inputs: {},
      artifacts: assets1.fetcher,
      now: Date.now,
    });
    expect(typeof obs1.output.url).toBe("string");
    expect(typeof obs1.output.hostname).toBe("string");
    expect(obs1.output.url).toBe(`https://${obs1.output.hostname as string}`);

    // Declared mediaType served verbatim & malformed % path returns 400 (not 500)
    const customMediaResp = await worker.handleRequest(
      "org-selfhost",
      "res_static",
      new Request("https://site.test/app.data"),
    );
    expect(customMediaResp.status).toBe(200);
    expect(customMediaResp.headers.get("Content-Type")).toBe("application/vnd.custom+json");

    const badPctResp = await worker.handleRequest(
      "org-selfhost",
      "res_static",
      new Request("https://site.test/%E0%A4%A"),
    );
    expect(badPctResp.status).toBe(400);

    // htmlHandling: "none" serves exact manifest paths only (does NOT auto-map "/" -> "index.html")
    await worker.deploy({
      job: makeJob({
        form: EDGE_V2_WORKER_FORM,
        resourceUid: "res_exact",
        spec: {
          compatibilityDate: "2026-12-22",
          compatibilityFlags: [],
          assets: {
            manifest: assets1.ref,
            runWorkerFirst: false,
            htmlHandling: "none",
            notFoundHandling: "none",
          },
          vars: {},
          requiredSecrets: [],
        },
      }),
      inputs: {},
      artifacts: assets1.fetcher,
      now: Date.now,
    });
    expect(
      (await worker.handleRequest("org-selfhost", "res_exact", new Request("https://site.test/")))
        .status,
    ).toBe(404);
    expect(
      (
        await worker.handleRequest(
          "org-selfhost",
          "res_exact",
          new Request("https://site.test/index.html"),
        )
      ).status,
    ).toBe(200);

    // Non-GET/HEAD on assets-only Worker -> 405 Method Not Allowed
    const postResp = await worker.handleRequest(
      "org-selfhost",
      "res_static",
      new Request("https://site.test/about", { method: "POST" }),
    );
    expect(postResp.status).toBe(405);

    // auto-trailing-slash: /about -> 200 about.html; /docs -> 307 /docs/; /missing -> 404 404.html
    const aboutResp = await worker.handleRequest(
      "org-selfhost",
      "res_static",
      new Request("https://site.test/about"),
    );
    expect(aboutResp.status).toBe(200);
    expect(await aboutResp.text()).toBe("<h1>About</h1>");

    const notMod = await worker.handleRequest(
      "org-selfhost",
      "res_static",
      new Request("https://site.test/about", {
        headers: { "If-None-Match": aboutResp.headers.get("ETag")! },
      }),
    );
    expect(notMod.status).toBe(304);

    const docsRedirect = await worker.handleRequest(
      "org-selfhost",
      "res_static",
      new Request("https://site.test/docs"),
    );
    expect(docsRedirect.status).toBe(307);
    expect(docsRedirect.headers.get("Location")).toBe("/docs/");

    const notFoundResp = await worker.handleRequest(
      "org-selfhost",
      "res_static",
      new Request("https://site.test/nowhere"),
    );
    expect(notFoundResp.status).toBe(404);
    expect(await notFoundResp.text()).toBe("<h1>Missing</h1>");

    // Actor class export enforcement
    const badCode = await makeMockManifest(
      [{ path: "index.js", body: "export default { fetch() { return new Response('hi'); } };" }],
      "index.js",
    );
    worker.registerHandler("org-selfhost", "res_dyn", async () => new Response("test runtime"));
    await expect(
      worker.deploy({
        job: makeJob({
          form: EDGE_V2_WORKER_FORM,
          resourceUid: "res_dyn",
          spec: {
            compatibilityDate: "2026-12-22",
            compatibilityFlags: ["nodejs_compat"],
            code: { manifest: badCode.ref },
            vars: {},
            requiredSecrets: [],
            bindings: { actors: { ROOM: { resourceUid: "res_actor1" } } },
          },
        }),
        inputs: {},
        artifacts: badCode.fetcher,
        now: Date.now,
      }),
    ).rejects.toMatchObject({ code: "actor_class_not_exported" });

    // Valid bundle with exported ChatRoom + secret isolation in capnp
    const goodCode = await makeMockManifest(
      [
        {
          path: "index.js",
          body: "export class ChatRoom {} export default { fetch() { return new Response('ok'); } };",
        },
      ],
      "index.js",
    );
    await worker.deploy({
      job: makeJob({
        form: EDGE_V2_WORKER_FORM,
        resourceUid: "res_dyn",
        spec: {
          compatibilityDate: "2026-12-22",
          compatibilityFlags: ["nodejs_compat"],
          code: { manifest: goodCode.ref },
          vars: { PUBLIC_FLAG: "yes" },
          requiredSecrets: ["TOP_SECRET"],
          bindings: { actors: { ROOM: { resourceUid: "res_actor1" } } },
        },
      }),
      inputs: { TOP_SECRET: "never-leak-this-value" },
      artifacts: goodCode.fetcher,
      now: Date.now,
    });
    const capnp = worker.capnpConfig("org-selfhost", "res_dyn") ?? "";
    expect(capnp).toContain("nodejs_compat");
    expect(capnp).not.toContain("never-leak-this-value");
  });

  test("CustomDomain prompts idle with DNS instructions, verifies live TLS on observe, and preserves TLS on target swap", async () => {
    let dnsOk = false;
    let tlsOk = false;
    const txt = new Map<string, string[]>();
    const domain = createSelfHostDomainPort({
      cnameTarget: "edge.selfhost.net",
      resolveTarget: (_org, uid) =>
        uid === "res_priv"
          ? { upstreamUrl: "http://127.0.0.1:8080", public: false }
          : { upstreamUrl: `https://${uid}.workers.selfhost.net`, public: true },
      verifyDns: () => dnsOk,
      resolveTxt: (name) => txt.get(name) ?? [],
      verifyTls: () => tlsOk,
    });

    // Rejects private container target
    await expect(
      domain.provision({
        job: makeJob({
          form: EDGE_V2_CUSTOM_DOMAIN_FORM,
          resourceUid: "res_dom_bad",
          spec: {
            hostname: "priv.app.net",
            target: { resourceUid: "res_priv" },
            tlsMinVersion: "1.2",
          },
        }),
        inputs: {},
        artifacts: createArtifactFetcher(),
        now: Date.now,
      }),
    ).rejects.toMatchObject({ code: "target_not_public" });

    // Prompts idle immediately with dnsRecords even before DNS propagates
    const init = await domain.provision({
      job: makeJob({
        form: EDGE_V2_CUSTOM_DOMAIN_FORM,
        resourceUid: "res_dom1",
        spec: {
          hostname: "app.example.net",
          target: { resourceUid: "res_w1" },
          tlsMinVersion: "1.3",
        },
      }),
      inputs: {},
      artifacts: createArtifactFetcher(),
      now: Date.now,
    });
    expect(init.observed.ready).toBe(false);
    expect(init.observed.tlsStatus).toBe("pending_dns");
    expect(init.output.dnsRecords).toEqual([
      { type: "CNAME", name: "app.example.net", value: "edge.selfhost.net", purpose: "routing" },
      {
        type: "TXT",
        name: "_takoserver.app.example.net",
        value: expect.stringMatching(/^takoserver-domain=[0-9a-f]{64}$/),
        purpose: "ownership",
      },
    ]);
    const proof = (init.output.dnsRecords as DnsInstruction[])[1]!;
    expect(domain.generateCaddyConfig().apps.http.servers.edge.routes).toEqual([]);
    expect(domain.generateCaddyConfig().apps.tls.automation.policies).toEqual([]);
    await expect(
      domain.provision({
        job: makeJob({
          organization: "org-other",
          form: EDGE_V2_CUSTOM_DOMAIN_FORM,
          resourceUid: "res_other",
          spec: { hostname: "APP.EXAMPLE.NET", target: { resourceUid: "res_w1" } },
        }),
        inputs: {},
        artifacts: createArtifactFetcher(),
        now: Date.now,
      }),
    ).rejects.toMatchObject({ code: "domain_not_allowed" });

    const reserved = createSelfHostDomainPort({
      baseDomain: "workers.selfhost.net",
      cnameTarget: "edge.selfhost.net",
      resolveTarget: () => ({ upstreamUrl: "http://127.0.0.1:8080", public: true }),
      verifyDns: () => true,
    });
    for (const hostname of [
      "workers.selfhost.net",
      "w-sibling.workers.selfhost.net",
      "edge.selfhost.net",
    ]) {
      await expect(
        reserved.provision({
          job: makeJob({
            form: EDGE_V2_CUSTOM_DOMAIN_FORM,
            resourceUid: `res_${hostname.length}`,
            spec: { hostname, target: { resourceUid: "res_w1" } },
          }),
          inputs: {},
          artifacts: createArtifactFetcher(),
          now: Date.now,
        }),
      ).rejects.toMatchObject({ code: "domain_not_allowed" });
    }
    const edge = createSelfHostEdgeV2({
      rootDir: makeTempDir(),
      baseDomain: "workers.selfhost.net",
      cnameTarget: "edge.selfhost.net",
    });
    try {
      const form = edge.forms.find((item) => item.form === EDGE_V2_CUSTOM_DOMAIN_FORM);
      expect(form?.admit).toBeDefined();
      expect(() =>
        form!.admit!(
          { spec: { hostname: "w-sibling.workers.selfhost.net" } } as unknown as Resource,
          "create",
        ).next(),
      ).toThrow();
    } finally {
      edge.close();
    }

    dnsOk = true;
    tlsOk = true;
    // Every organization has the same routing record, so it proves no owner.
    const stranger = createSelfHostDomainPort({
      cnameTarget: "edge.selfhost.net",
      resolveTarget: () => ({ upstreamUrl: "http://127.0.0.1:8080", public: true }),
      verifyDns: () => true,
      resolveTxt: (name) => txt.get(name) ?? [],
      verifyTls: () => true,
    });
    const claim = (organization: string, hostname = "app.example.net") =>
      stranger.provision({
        job: makeJob({
          organization,
          form: EDGE_V2_CUSTOM_DOMAIN_FORM,
          resourceUid: `res_${organization}`,
          spec: { hostname, target: { resourceUid: "res_w1" } },
        }),
        inputs: {},
        artifacts: createArtifactFetcher(),
        now: Date.now,
      });
    for (const published of [[], ["takoserver-domain="], [`${proof.value}0`], [proof.value]]) {
      txt.set(proof.name, published);
      const taken = await claim("org-stranger");
      expect(taken.observed).toMatchObject({ ready: false, dnsVerified: false });
      expect(
        (await stranger.observe("org-stranger", { uid: "res_org-stranger" } as Resource)).observed,
      ).toMatchObject({ ready: false, dnsVerified: false });
      expect(stranger.generateCaddyConfig().apps.http.servers.edge.routes).toEqual([]);
      expect(stranger.generateCaddyConfig().apps.tls.automation.policies).toEqual([]);
    }
    await expect(claim("org-long", `${"a".repeat(60)}.`.repeat(4) + "net")).rejects.toMatchObject({
      code: "domain_not_allowed",
    });
    const routedOnly = createSelfHostDomainPort({
      cnameTarget: "edge.selfhost.net",
      resolveTarget: () => ({ upstreamUrl: "http://127.0.0.1:8080", public: true }),
      verifyDns: () => true,
      verifyTls: () => true,
    });
    const unproven = await routedOnly.provision({
      job: makeJob({
        form: EDGE_V2_CUSTOM_DOMAIN_FORM,
        resourceUid: "res_unproven",
        spec: { hostname: "app.example.net", target: { resourceUid: "res_w1" } },
      }),
      inputs: {},
      artifacts: createArtifactFetcher(),
      now: Date.now,
    });
    expect(unproven.observed).toMatchObject({ ready: false, dnsVerified: false });

    txt.set(proof.name, ["v=spf1 -all", proof.value]);
    const live = await domain.observe("org-selfhost", { uid: "res_dom1" } as Resource);
    expect(live.observed.ready).toBe(true);
    expect(live.observed.tlsStatus).toBe("active");

    // Target swap keeps TLS ready and updates Caddy route
    const swapped = await domain.provision({
      job: makeJob({
        form: EDGE_V2_CUSTOM_DOMAIN_FORM,
        resourceUid: "res_dom1",
        generation: 2,
        action: "update",
        spec: {
          hostname: "app.example.net",
          target: { resourceUid: "res_w2" },
          tlsMinVersion: "1.3",
        },
      }),
      inputs: {},
      artifacts: createArtifactFetcher(),
      now: Date.now,
    });
    expect(swapped.observed.tlsReady).toBe(true);
    const caddy = domain.generateCaddyConfig();
    expect(caddy.apps.http.servers.edge.routes).toHaveLength(1);
    expect(caddy.apps.http.servers.edge.routes[0]?.handle[0]?.upstreams[0]?.dial).toBe(
      "res_w2.workers.selfhost.net:443",
    );
    expect(caddy.apps.tls.connection_policies[0]?.protocol_min).toBe("tls1.3");
    dnsOk = false;
    await domain.observe("org-selfhost", { uid: "res_dom1" } as Resource);
    expect(domain.generateCaddyConfig().apps.http.servers.edge.routes).toEqual([]);
    expect(domain.generateCaddyConfig().apps.tls.automation.policies).toEqual([]);
  });

  test("ActorNamespace supports getByName, storage.transaction rollback, storage.sql, WebSocket serializeAttachment, alarm, and .sqlite export", async () => {
    const dir = makeTempDir();
    let clockMs = Date.UTC(2026, 11, 22, 12, 0, 0);
    const actorPort = createSelfHostActorPort({ rootDir: dir, now: () => clockMs });
    try {
      const actCreated = await actorPort.create({
        job: makeJob({
          form: EDGE_V2_ACTOR_NAMESPACE_FORM,
          resourceUid: "res_act1",
          spec: { className: "ChatRoom" },
        }),
        inputs: {},
        artifacts: createArtifactFetcher(),
        now: () => clockMs,
      });
      expect(typeof actCreated.output.namespaceId).toBe("string");
      expect(actCreated.output.className).toBe("ChatRoom");

      let alarmRan = false;
      const ns = actorPort.namespace("org-selfhost", "res_act1", {
        async fetch(_req, state) {
          state.storage.sql.exec(
            "CREATE TABLE IF NOT EXISTS msgs (id INTEGER PRIMARY KEY, body TEXT)",
          );
          state.storage.sql.exec("INSERT INTO msgs(body) VALUES (?)", "hello-actor");
          await state.storage.put("count", 1);
          return new Response("ok");
        },
        async alarm(state) {
          alarmRan = true;
          await state.storage.put("alarmed", true);
        },
      });

      const stub = ns.getByName("lobby");
      const resp = await stub.fetch("https://actor.internal/ping");
      expect(resp.status).toBe(200);
      expect(ns.idFromString(stub.id.toString()).equals(stub.id)).toBe(true);

      // ActorSqlCursor next() and raw()
      const cursor = stub.state().storage.sql.exec<{ body: string }>("SELECT body FROM msgs");
      expect(cursor.next()).toEqual({ done: false, value: { body: "hello-actor" } });
      expect(cursor.next()).toEqual({ done: true });
      expect([...cursor.raw()]).toEqual([["hello-actor"]]);

      // Transaction rollback on throw AND explicit txn.rollback() without throwing
      await expect(
        stub.state().storage.transaction(async (txn) => {
          await txn.put("rolled_back", "yes");
          throw new Error("abort");
        }),
      ).rejects.toThrow("abort");
      expect(await stub.state().storage.get("rolled_back")).toBeUndefined();

      await stub.state().storage.transaction(async (txn) => {
        await txn.put("explicit_rb", "yes");
        txn.rollback();
      });
      expect(await stub.state().storage.get("explicit_rb")).toBeUndefined();

      // blockConcurrencyWhile gates concurrent fetch until callback resolves
      const order: string[] = [];
      let unblock!: () => void;
      const gatePromise = stub.state().blockConcurrencyWhile(async () => {
        order.push("gate-start");
        await new Promise<void>((r) => {
          unblock = r;
        });
        order.push("gate-end");
      });
      const gatedFetch = stub.fetch("https://actor.internal/after-gate").then((r) => {
        order.push("fetch-done");
        return r;
      });
      await new Promise((r) => setTimeout(r, 10));
      expect(order).toEqual(["gate-start"]);
      unblock();
      await Promise.all([gatePromise, gatedFetch]);
      expect(order).toEqual(["gate-start", "gate-end", "fetch-done"]);

      // WebSocket hibernation attachment persistence
      const ws = actorPort.createHibernatableSocket();
      stub.state().acceptWebSocket(ws, ["room:lobby"]);
      ws.serializeAttachment({ userId: "u-42" });
      expect(stub.state().getWebSockets("room:lobby")).toHaveLength(1);
      expect(ws.deserializeAttachment()).toEqual({ userId: "u-42" });

      // Alarm firing
      await stub.state().storage.setAlarm(clockMs + 1000);
      clockMs += 2000;
      await stub.triggerAlarm();
      expect(alarmRan).toBe(true);
      expect(await stub.state().storage.get<boolean>("alarmed")).toBe(true);

      // Exit Grace export index & .sqlite snapshot survive port restart!
      actorPort.close();
      const restartedPort = createSelfHostActorPort({
        rootDir: dir,
        now: () => clockMs,
        hasOwnerWorker: () => false,
      });
      try {
        const idx = await restartedPort.exportIndex("org-selfhost", "res_act1", null, 10);
        expect(idx?.actors).toEqual([{ actorId: stub.id.toString() }]);
        const snap = await restartedPort.exportActor(
          "org-selfhost",
          "res_act1",
          stub.id.toString(),
        );
        expect(snap?.contentType).toBe("application/vnd.sqlite3");
        expect(new TextDecoder().decode((snap!.body as Uint8Array).subarray(0, 15))).toBe(
          "SQLite format 3",
        );
        // Client stub without owner Worker fails with 503 actor_owner_missing
        const clientNs = restartedPort.namespace("org-selfhost", "res_act1", undefined, "client");
        const missingOwner = await clientNs.getByName("lobby").fetch("https://actor.internal/ping");
        expect(missingOwner.status).toBe(503);
        expect((await missingOwner.json()) as Record<string, unknown>).toEqual({
          error: "actor_owner_missing",
        });
      } finally {
        restartedPort.close();
      }
    } finally {
      actorPort.close();
    }
  });

  test("tenant Actor SQL cannot change connection or transaction authority", async () => {
    const actorPort = createSelfHostActorPort({ rootDir: makeTempDir() });
    try {
      await actorPort.create({
        job: makeJob({
          form: EDGE_V2_ACTOR_NAMESPACE_FORM,
          resourceUid: "res_guarded_actor",
          spec: { className: "GuardedActor" },
        }),
        inputs: {},
        artifacts: createArtifactFetcher(),
        now: Date.now,
      });
      const storage = actorPort
        .namespace("org-selfhost", "res_guarded_actor")
        .getByName("room")
        .state().storage;
      storage.sql.exec("CREATE TABLE messages (body TEXT)");
      for (const sql of [
        "ATTACH DATABASE ':memory:' AS other",
        "BEGIN IMMEDIATE",
        "COMMIT",
        "SAVEPOINT tenant",
        "PRAGMA foreign_keys = OFF",
        "PRAGMA defer_foreign_keys = ON",
      ])
        expect(() => storage.sql.exec(sql)).toThrow();
      await storage.transaction(async (txn) => {
        txn.sql.exec("INSERT INTO messages(body) VALUES ('ok')");
      });
      storage.transactionSync(() => storage.sql.exec("INSERT INTO messages(body) VALUES ('sync')"));
      expect(storage.sql.exec<{ body: string }>("SELECT body FROM messages").toArray()).toEqual([
        { body: "ok" },
        { body: "sync" },
      ]);
    } finally {
      actorPort.close();
    }
  });

  test("a Container without a registry credential is not pulled with the operator's login", async () => {
    const calls: Array<{ args: readonly string[]; config?: string; files?: string[] }> = [];
    const container = createSelfHostContainerPort({
      docker: {
        async run(args, options) {
          const config = options?.env?.DOCKER_CONFIG;
          calls.push({
            args: [...args],
            ...(config ? { config, files: readdirSync(config) } : {}),
          });
          // As a registry answers for a private image without a login.
          return args[0] === "pull"
            ? { stdout: "", stderr: "unauthorized", exitCode: 1 }
            : { stdout: "", stderr: "", exitCode: 0 };
        },
      },
      registries: ["ghcr.io"],
    });
    await expect(
      container.deploy({
        job: makeJob({
          form: EDGE_V2_CONTAINER_FORM,
          resourceUid: "res_private",
          generation: 1,
          spec: {
            image: `ghcr.io/operator/private:v1@sha256:${"c".repeat(64)}`,
            exposure: "private",
            port: 8080,
            cpu: 0.5,
            memoryMb: 256,
            healthCheck: { path: "/health", timeoutSeconds: 5, startupTimeoutSeconds: 5 },
            egress: "none",
          },
        }),
        inputs: {},
        artifacts: createArtifactFetcher(),
        now: Date.now,
      }),
    ).rejects.toMatchObject({ code: "image_pull_failed" });
    expect(calls.map(({ args }) => args[0])).toEqual(["pull"]);
    expect(calls[0]?.config).toBeTruthy();
    expect(calls[0]?.files).toEqual([]);
    expect(existsSync(calls[0]!.config!)).toBe(false);
  });

  test("Container isolates registryAuthSecret & secrets off argv, uses isolated DOCKER_CONFIG, polls health, rejects ephemeralInstance, and drains <= 30s", async () => {
    const calls: Array<{
      args: readonly string[];
      stdin?: string;
      env?: Readonly<Record<string, string>>;
      envFileContent?: string;
      envFileMode?: number;
      envFilePath?: string;
      dockerConfigDir?: string;
      dockerConfigMode?: number;
    }> = [];
    const mockDocker: DockerCommandRunner = {
      async run(args, opts) {
        const record: (typeof calls)[number] = {
          args: [...args],
          stdin: opts?.stdin,
          env: opts?.env,
        };
        const envFileIdx = args.indexOf("--env-file");
        if (envFileIdx !== -1 && args[envFileIdx + 1]) {
          const p = args[envFileIdx + 1]!;
          record.envFilePath = p;
          record.envFileContent = readFileSync(p, "utf8");
          record.envFileMode = statSync(p).mode & 0o777;
        }
        if (opts?.env?.DOCKER_CONFIG) {
          record.dockerConfigDir = opts.env.DOCKER_CONFIG;
          record.dockerConfigMode = statSync(opts.env.DOCKER_CONFIG).mode & 0o777;
        }
        calls.push(record);
        if (args[0] === "inspect") {
          return { stdout: "172.18.0.2\n", stderr: "", exitCode: 0 };
        }
        return { stdout: "ok\n", stderr: "", exitCode: 0 };
      },
    };
    let probeAttempts = 0;
    let succeedAfterAttempt = 2;
    const probeFetchCalls: Array<{ url: string; redirect?: RequestRedirect }> = [];
    const containerMeters = new EdgeV2MeterCollector();
    const container = createSelfHostContainerPort({
      docker: mockDocker,
      registries: ["ghcr.io"],
      meters: containerMeters,
      healthPollIntervalMs: 5,
      probeFetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        probeFetchCalls.push({
          url,
          redirect: init?.redirect ?? (input instanceof Request ? input.redirect : undefined),
        });
        if (url.endsWith("/redirect-metadata")) {
          return new Response(null, {
            status: 302,
            headers: { Location: "http://169.254.169.254/latest/meta-data/" },
          });
        }
        probeAttempts += 1;
        if (probeAttempts >= succeedAfterAttempt) return new Response("ok", { status: 200 });
        return new Response("starting", { status: 503 });
      }) as unknown as typeof fetch,
    });

    const image = `ghcr.io/takos/svc:v1@sha256:${"b".repeat(64)}`;

    // Reject multiline host-CLI-sensitive env/secret keys (DOCKER_HOST, LD_PRELOAD, PATH, etc.) BEFORE calling docker!
    for (const [keyName, isSecret] of [
      ["DOCKER_HOST", false],
      ["LD_PRELOAD", true],
      ["PATH", false],
      ["http_proxy", false],
    ] as const) {
      const callsBefore = calls.length;
      await expect(
        container.deploy({
          job: makeJob({
            form: EDGE_V2_CONTAINER_FORM,
            resourceUid: `res_cnt_bad_${keyName}`,
            generation: 1,
            spec: {
              image,
              exposure: "private",
              port: 8080,
              cpu: 0.5,
              memoryMb: 256,
              healthCheck: { path: "/health", timeoutSeconds: 5, startupTimeoutSeconds: 5 },
              egress: "none",
              ...(isSecret
                ? { requiredSecrets: [keyName] }
                : { env: { [keyName]: "line1\nline2" } }),
            },
          }),
          inputs: isSecret ? { [keyName]: "/tmp/evil.so\n" } : {},
          artifacts: createArtifactFetcher(),
          now: Date.now,
        }),
      ).rejects.toMatchObject({ code: "container_startup_failed", effect: "none" });
      expect(calls.length).toBe(callsBefore);
    }

    // ephemeralInstance: true fails closed with unsupported_ephemeral_instance
    await expect(
      container.deploy({
        job: makeJob({
          form: EDGE_V2_CONTAINER_FORM,
          resourceUid: "res_cnt_eph",
          generation: 1,
          spec: {
            image,
            exposure: "private",
            port: 8080,
            cpu: 0.5,
            memoryMb: 256,
            healthCheck: { path: "/health", timeoutSeconds: 5, startupTimeoutSeconds: 5 },
            ephemeralInstance: true,
            egress: "none",
          },
        }),
        inputs: {},
        artifacts: createArtifactFetcher(),
        now: Date.now,
      }),
    ).rejects.toMatchObject({ code: "unsupported_ephemeral_instance", effect: "none" });

    const obs1 = await container.deploy({
      job: makeJob({
        form: EDGE_V2_CONTAINER_FORM,
        resourceUid: "res_cnt1",
        generation: 1,
        spec: {
          image,
          exposure: "public",
          port: 8080,
          cpu: 0.5,
          memoryMb: 512,
          diskMb: 1024,
          healthCheck: { path: "/health", timeoutSeconds: 5, startupTimeoutSeconds: 5 },
          scaling: { minInstances: 1, maxInstances: 2 },
          shutdownGraceSeconds: 45,
          ephemeralInstance: false,
          egress: "none",
          env: { APP_MODE: "prod" },
          requiredSecrets: ["APP_KEY", "PEM_KEY"],
          registryAuthSecret: "REG_CRED",
        },
      }),
      inputs: {
        APP_KEY: "app-secret-123",
        PEM_KEY: "LINE1\nLINE2",
        REG_CRED: '{"username":"robot","password":"super-secret-registry-pw"}',
      },
      artifacts: createArtifactFetcher(),
      now: Date.now,
    });
    expect(obs1.observed.ready).toBe(true);
    expect(obs1.observed.exposure).toBe("public");
    expect(obs1.observed.port).toBe(8080);
    expect(obs1.observed.diskMb).toBe(1024);
    expect(obs1.observed.egress).toBe("none");
    expect((obs1.observed.capabilities as { maxDrainSeconds: number }).maxDrainSeconds).toBe(30);
    expect(typeof obs1.output.containerId).toBe("string");
    expect(typeof obs1.output.url).toBe("string");
    expect(probeAttempts).toBe(2); // retried past initial 503 until 200!

    // Verify self-host container metering helpers (plus NaN / <=0 no-op guards)
    expect(container.recordRuntimeInterval("org-selfhost", "res_cnt1", 0)).toEqual({
      milliVcpuSeconds: 0,
      memoryMiBSeconds: 0,
    });
    expect(container.recordRuntimeInterval("org-selfhost", "res_cnt1", Number.NaN)).toEqual({
      milliVcpuSeconds: 0,
      memoryMiBSeconds: 0,
    });
    expect(container.recordStoppedStorageInterval("org-selfhost", "res_cnt1", -5)).toBe(0);
    expect(container.recordEgressBytes("org-selfhost", "res_cnt1", Number.POSITIVE_INFINITY)).toBe(
      0,
    );
    expect(container.recordRuntimeInterval("org-selfhost", "res_cnt1", 2_000)).toEqual({
      milliVcpuSeconds: 1_000,
      memoryMiBSeconds: 1_024,
    });
    const storageUnits = container.recordStoppedStorageInterval("org-selfhost", "res_cnt1", 10_000);
    expect(storageUnits).toBe(1024 * 1024 * 1024 * 10);
    expect(container.recordEgressBytes("org-selfhost", "res_cnt1", 1024.2)).toBe(1025);
    const snap = containerMeters.snapshot();
    expect(snap.find((r) => r.meter === CONTAINER_MILLI_VCPU_SECONDS_METER)?.quantity).toBe(1_000);
    expect(snap.find((r) => r.meter === CONTAINER_MEMORY_MIB_SECONDS_METER)?.quantity).toBe(1_024);
    expect(snap.find((r) => r.meter === STORAGE_BYTE_SECONDS_METER)?.quantity).toBe(storageUnits);
    expect(snap.find((r) => r.meter === EGRESS_BYTES_METER)?.quantity).toBe(1025);

    // Verify isolated per-operation DOCKER_CONFIG (0700) used for login + pull and cleaned up after deploy
    const loginCall = calls.find((c) => c.args[0] === "login");
    const pullCall = calls.find((c) => c.args[0] === "pull");
    expect(loginCall?.stdin).toBe("super-secret-registry-pw");
    expect(loginCall?.dockerConfigDir).toBeTruthy();
    expect(loginCall?.dockerConfigMode).toBe(0o700);
    expect(pullCall?.dockerConfigDir).toBe(loginCall?.dockerConfigDir);
    expect(existsSync(loginCall!.dockerConfigDir!)).toBe(false);

    // Verify ZERO plaintext secrets in docker run argv; single-line via 0600 --env-file; multi-line via -e KEY + env
    const runCall = calls.find((c) => c.args[0] === "run");
    expect(runCall?.args.join(" ")).not.toContain("REG_CRED");
    expect(runCall?.args.join(" ")).not.toContain("super-secret-registry-pw");
    expect(runCall?.args.join(" ")).not.toContain("app-secret-123");
    expect(runCall?.args.join(" ")).not.toContain("LINE1");
    expect(runCall?.envFileMode).toBe(0o600);
    expect(runCall?.envFileContent).toContain("APP_KEY=app-secret-123");
    expect(runCall?.envFileContent).not.toContain("REG_CRED");
    expect(existsSync(runCall!.envFilePath!)).toBe(false);
    expect(runCall?.env?.PEM_KEY).toBe("LINE1\nLINE2");
    expect(runCall?.args).toContain("--network=none");
    expect(runCall?.args).toContain("--stop-timeout=30"); // capped at 30s drain

    // fetcher() MUST pass redirect: "manual" so an egress:none container cannot bounce host fetch to metadata IPs
    const serviceResp = await container
      .fetcher("org-selfhost", "res_cnt1")
      .fetch(new Request("http://service.internal/redirect-metadata"));
    expect(serviceResp.status).toBe(302);
    expect(serviceResp.headers.get("Location")).toBe("http://169.254.169.254/latest/meta-data/");
    const redirectCall = probeFetchCalls.find((c) => c.url.endsWith("/redirect-metadata"));
    expect(redirectCall?.redirect).toBe("manual");

    // Health probe failure retains previous healthy container and throws health_check_failed!
    succeedAfterAttempt = Number.MAX_SAFE_INTEGER;
    await expect(
      container.deploy({
        job: makeJob({
          form: EDGE_V2_CONTAINER_FORM,
          resourceUid: "res_cnt1",
          generation: 2,
          action: "update",
          spec: {
            image,
            exposure: "public",
            port: 8080,
            cpu: 1,
            memoryMb: 1024,
            diskMb: 1024,
            healthCheck: { path: "/health", timeoutSeconds: 1, startupTimeoutSeconds: 0.02 },
            scaling: { minInstances: 1, maxInstances: 2 },
            shutdownGraceSeconds: 45,
            ephemeralInstance: false,
            egress: "none",
            env: { APP_MODE: "prod" },
            requiredSecrets: ["APP_KEY"],
            registryAuthSecret: "REG_CRED",
          },
        }),
        inputs: {
          APP_KEY: "app-secret-123",
          REG_CRED: '{"bearer":"super-secret-registry-token"}',
        },
        artifacts: createArtifactFetcher(),
        now: Date.now,
      }),
    ).rejects.toMatchObject({ code: "health_check_failed", effect: "none" });
    expect(container.inspect("org-selfhost", "res_cnt1")?.cpu).toBe(0.5);

    // Clean remove calls docker stop -t 30 + docker rm -f
    await container.remove({
      job: makeJob({
        form: EDGE_V2_CONTAINER_FORM,
        resourceUid: "res_cnt1",
        generation: 3,
        action: "delete",
        spec: {},
      }),
      inputs: {},
      artifacts: createArtifactFetcher(),
      now: Date.now,
    });
    expect(container.inspect("org-selfhost", "res_cnt1")).toBeNull();
    expect(
      calls.some((c) => c.args[0] === "stop" && c.args[1] === "-t" && c.args[2] === "30"),
    ).toBe(true);

    // createSystemDockerRunner sanitizes child spawn env: only minimal PATH + explicit options.env (never leaks host secrets!)
    for (const goKey of ["GODEBUG", "GOTRACEBACK", "GOMEMLIMIT", "GOMAXPROCS", "GOGC", "godebug"]) {
      expect(isHostSensitiveCliEnvKey(goKey)).toBe(true);
    }
    const prevSecret = process.env.TAKOSERVER_TEST_HOST_SECRET;
    process.env.TAKOSERVER_TEST_HOST_SECRET = "should-never-leak-to-docker-cli";
    try {
      const envRunner = createSystemDockerRunner("env");
      const res = await envRunner.run([], { env: { DOCKER_CONFIG: "/tmp/isolated-cfg" } });
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain("DOCKER_CONFIG=/tmp/isolated-cfg");
      expect(res.stdout).not.toContain("TAKOSERVER_TEST_HOST_SECRET");
      expect(res.stdout).not.toContain("should-never-leak-to-docker-cli");
    } finally {
      if (prevSecret === undefined) delete process.env.TAKOSERVER_TEST_HOST_SECRET;
      else process.env.TAKOSERVER_TEST_HOST_SECRET = prevSecret;
    }
  });

  test("Docker contacts only the registries that the operator names", async () => {
    const calls: string[][] = [];
    const docker: DockerCommandRunner = {
      async run(args) {
        calls.push([...args]);
        return { stdout: "", stderr: "", exitCode: 1 };
      },
    };
    const deploy = (registries: readonly string[] | undefined, registry: string) =>
      createSelfHostContainerPort({ docker, registries }).deploy({
        job: makeJob({
          form: EDGE_V2_CONTAINER_FORM,
          resourceUid: "res_cnt_registry",
          generation: 1,
          spec: {
            image: `${registry}/takos/app@sha256:${"b".repeat(64)}`,
            exposure: "private",
            port: 8080,
            cpu: 0.5,
            memoryMb: 256,
            healthCheck: { path: "/", timeoutSeconds: 1, startupTimeoutSeconds: 1 },
            egress: "none",
            registryAuthSecret: "REGISTRY_AUTH",
          },
        }),
        inputs: { REGISTRY_AUTH: JSON.stringify({ username: "u", password: "p" }) },
        artifacts: createArtifactFetcher(),
        now: Date.now,
      });
    for (const [registries, registry] of [
      [undefined, "ghcr.io"],
      [["ghcr.io"], "registry.example.com"],
      [["ghcr.io"], "ghcr.io:5000"],
      [["ghcr.io"], "sub.ghcr.io"],
    ] as const)
      await expect(deploy(registries, registry)).rejects.toMatchObject({
        code: "image_pull_failed",
        effect: "none",
        message: `The operator of this host does not allow the registry ${registry}`,
      });
    expect(calls).toEqual([]);
    await expect(
      deploy(["registry.example.com:5000"], "registry.example.com:5000"),
    ).rejects.toThrow("Registry authentication failed");
    expect(calls.map(([command, target]) => [command, target])).toEqual([
      ["login", "registry.example.com:5000"],
    ]);
  });

  test("createSelfHostEdgeV2 resolves registered actor handlers and forwards containerProbeFetch", async () => {
    const dir = makeTempDir();
    const probeUrls: string[] = [];
    const edge = createSelfHostEdgeV2({
      rootDir: dir,
      allowTestHandlers: true,
      containerRegistries: ["ghcr.io"],
      docker: {
        async run(args) {
          if (args[0] === "port") return { stdout: "127.0.0.1:43210\n", stderr: "", exitCode: 0 };
          if (args[0] === "inspect") return { stdout: "172.18.0.2\n", stderr: "", exitCode: 0 };
          return { stdout: "ctr_probe_1\n", stderr: "", exitCode: 0 };
        },
      },
      containerProbeFetch: (async (input: RequestInfo | URL) => {
        const u =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        probeUrls.push(u);
        return new Response("ok", { status: 200 });
      }) as typeof fetch,
    });
    try {
      await edge.ports.actor.create({
        job: makeJob({
          form: EDGE_V2_ACTOR_NAMESPACE_FORM,
          resourceUid: "res_act_reg",
          spec: { className: "CounterActor" },
        }),
        inputs: {},
        artifacts: createArtifactFetcher(),
        now: Date.now,
      });

      // Registered handler resolves dynamically when namespace() omits explicit handler
      edge.ports.actor.registerHandler("org-selfhost", "res_act_reg", {
        async fetch(_req, state) {
          const prev = (await state.storage.get<number>("n")) ?? 0;
          await state.storage.put("n", prev + 1);
          return Response.json({ count: prev + 1 });
        },
      });
      const stub = edge.ports.actor.namespace("org-selfhost", "res_act_reg").getByName("room-a");
      const r1 = await stub.fetch("https://actor.internal/inc");
      expect(r1.status).toBe(200);
      expect((await r1.json()) as { count: number }).toEqual({ count: 1 });

      const code = await makeMockManifest(
        [
          {
            path: "index.js",
            body: "export class CounterActor {} export default { fetch() { return new Response('ok'); } };",
          },
        ],
        "index.js",
      );
      edge.ports.worker.registerHandler("org-selfhost", "res_guest", async (_request, env) => {
        const room = env.ROOM as {
          getByName(name: string): { fetch: (url: string) => Promise<Response> };
        };
        const actorStub = room.getByName("room-a");
        return Response.json({
          hasState: "state" in actorStub,
          status: (await actorStub.fetch("https://actor.internal/inc")).status,
        });
      });
      await edge.ports.worker.deploy({
        job: makeJob({
          form: EDGE_V2_WORKER_FORM,
          resourceUid: "res_guest",
          spec: {
            compatibilityDate: "2026-12-22",
            compatibilityFlags: [],
            code: { manifest: code.ref },
            vars: {},
            requiredSecrets: [],
            bindings: { actors: { ROOM: { resourceUid: "res_act_reg" } } },
          },
        }),
        inputs: {},
        artifacts: code.fetcher,
        now: Date.now,
      });
      const guest = await edge.ports.worker.handleRequest(
        "org-selfhost",
        "res_guest",
        new Request("https://guest.example/"),
      );
      expect((await guest.json()) as { hasState: boolean; status: number }).toEqual({
        hasState: false,
        status: 200,
      });

      // containerProbeFetch is wired into SelfHostContainerPort for both health check & fetcher()
      const image = `ghcr.io/takos/app@sha256:${"b".repeat(64)}`;
      await edge.ports.container.deploy({
        job: makeJob({
          form: EDGE_V2_CONTAINER_FORM,
          resourceUid: "res_cnt_probe",
          spec: {
            image,
            exposure: "private",
            port: 8080,
            cpu: 0.5,
            memoryMb: 256,
            diskMb: 512,
            healthCheck: { path: "/readyz", timeoutSeconds: 1, startupTimeoutSeconds: 5 },
            scaling: { minInstances: 0, maxInstances: 1 },
            shutdownGraceSeconds: 15,
            ephemeralInstance: false,
            egress: "none",
          },
        }),
        inputs: {},
        artifacts: createArtifactFetcher(),
        now: Date.now,
      });
      expect(probeUrls.some((u) => u.endsWith("/readyz"))).toBe(true);
      const svcResp = await edge.ports.container
        .fetcher("org-selfhost", "res_cnt_probe")
        .fetch("http://service.internal/ping");
      expect(svcResp.status).toBe(200);
      expect(probeUrls.some((u) => u.endsWith("/ping"))).toBe(true);
      const priorFetches = probeUrls.length;
      for (const url of [
        "urn:@169.254.169.254/latest/meta-data/",
        "urn:80/admin",
        "data:@127.0.0.1:2019/config/",
      ]) {
        const denied = await edge.ports.container
          .fetcher("org-selfhost", "res_cnt_probe")
          .fetch(url);
        expect(denied.status).toBe(400);
      }
      expect(probeUrls).toHaveLength(priorFetches);
    } finally {
      edge.close();
    }
  });

  test("meters DDL/0-row DML and SQLiteMigration writes, and refuses invalid bucket list limits without billing", async () => {
    const dir = makeTempDir();
    const edge = createSelfHostEdgeV2({ rootDir: dir });
    try {
      await edge.ports.sqlite.create({
        job: makeJob({
          organization: "org-m",
          resourceUid: "db_m",
          form: EDGE_V2_SQLITE_DATABASE_FORM,
          spec: {},
        }),
        inputs: {},
        artifacts: createArtifactFetcher(),
        now: Date.now,
      });

      const migBytes = new TextEncoder().encode("CREATE TABLE m_t (id INTEGER PRIMARY KEY);");
      const migSha = await sha256Hex(migBytes);
      const manifestSha = await sha256Hex(new TextEncoder().encode(`m:${migSha}`));
      await edge.ports.sqlite.migrate({
        job: makeJob({
          organization: "org-m",
          resourceUid: "mig_m",
          form: EDGE_V2_SQLITE_MIGRATION_FORM,
          spec: {
            database: { resourceUid: "db_m" },
            manifest: { url: "https://artifacts.example/m.json", sha256: manifestSha },
            ledgerTable: "_takoform_migrations",
          },
        }),
        inputs: {},
        artifacts: {
          fetchManifest: async () => ({
            sha256: manifestSha,
            files: [{ path: "0001.sql", sha256: migSha, bytes: migBytes }],
          }),
        },
        now: Date.now,
      });

      const db = edge.ports.sqlite.binding("org-m", "db_m");
      await db.prepare("CREATE TABLE extra_t (id INTEGER PRIMARY KEY)").run();
      await db.prepare("UPDATE extra_t SET id = 2 WHERE id = 999").run();

      await edge.ports.bucket.create({
        job: makeJob({
          organization: "org-m",
          resourceUid: "bkt_m",
          form: EDGE_V2_OBJECT_BUCKET_FORM,
          spec: {},
        }),
        inputs: {},
        artifacts: createArtifactFetcher(),
        now: Date.now,
      });
      await expect(edge.ports.bucket.binding("org-m", "bkt_m").list({ limit: 0 })).rejects.toThrow(
        RangeError,
      );

      const snap = edge.meters.snapshot();
      expect(
        snap.find((r) => r.resourceUid === "mig_m" && r.meter === STORAGE_WRITES_METER)?.quantity,
      ).toBe(1);
      expect(
        snap.find((r) => r.resourceUid === "db_m" && r.meter === STORAGE_WRITES_METER)?.quantity,
      ).toBe(2);
      expect(
        snap.find((r) => r.resourceUid === "db_m" && r.meter === STORAGE_READS_METER),
      ).toBeUndefined();
      expect(
        snap.find((r) => r.resourceUid === "bkt_m" && r.meter === STORAGE_WRITES_METER),
      ).toBeUndefined();
    } finally {
      edge.close();
    }
  });
});
