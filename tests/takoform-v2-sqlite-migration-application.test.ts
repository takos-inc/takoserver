import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { bytesDigest } from "../src/json.ts";
import { createSelfhostV2SQLiteStore } from "../src/providers/selfhost-v2-sqlite-store.ts";
import { createSqliteSql } from "../src/sql-sqlite.ts";
import { createTakoformV2Engine } from "../src/takoform-v2/engine.ts";
import type { V2ArtifactSource } from "../src/takoform-v2/forms/artifact-source.ts";
import { SQLITE_DATABASE_FORM_URL } from "../src/takoform-v2/forms/sqlite-database.ts";
import { createSQLiteDatabaseForm } from "../src/takoform-v2/forms/sqlite-database-backend.ts";
import {
  SQLITE_MIGRATION_APPLICATION_FORM_URL,
  SQLITE_MIGRATION_APPLICATION_FORM_URL_0_2_0,
  SQLITE_MIGRATION_APPLICATION_FORM_URL_0_3_0,
  type SQLiteMigrationApplicationFormUrl,
} from "../src/takoform-v2/forms/sqlite-migration-application.ts";
import {
  createSQLiteMigrationApplicationForm,
  runSQLiteMigrationApplication,
} from "../src/takoform-v2/forms/sqlite-migration-application-backend.ts";
import type {
  SQLiteMigrationApplicationPort,
  SQLiteMigrationBatchFileResult,
  SQLiteMigrationRecord,
} from "../src/takoform-v2/forms/sqlite-migration-application-port.ts";
import {
  SQLITE_MIGRATION_SET_FORM_URL,
  SQLITE_MIGRATION_SET_FORM_URL_0_2_0,
  SQLITE_MIGRATION_SET_FORM_URL_0_3_0,
} from "../src/takoform-v2/forms/sqlite-migration-set.ts";
import {
  createSQLiteMigrationSetCustody,
  createSQLiteMigrationSetForm,
} from "../src/takoform-v2/forms/sqlite-migration-set-backend.ts";
import { createSQLiteMigrationApplicationNativePort } from "../src/takoform-v2/sqlite-migration-application-native.ts";
import type { V2Form } from "../src/takoform-v2/types.ts";

const MANIFEST_URL = "https://artifacts.example.test/migrations.json";
const FILE_URL = "https://artifacts.example.test/0001.sql";

interface NativeAuthorizedSQLiteStore {
  withAuthorizedDatabase<T>(input: {
    readonly resourceUid: string;
    readonly stillAuthorized: () => Promise<boolean>;
    readonly use: (database: DatabaseSync) => Promise<T> | T;
  }): Promise<T>;
}

async function fixture(
  sqlText: string | readonly string[],
  portFactory?: (native: SQLiteMigrationApplicationPort) => SQLiteMigrationApplicationPort,
  applicationFormUrl: SQLiteMigrationApplicationFormUrl = SQLITE_MIGRATION_APPLICATION_FORM_URL,
) {
  const setFormUrl =
    applicationFormUrl === SQLITE_MIGRATION_APPLICATION_FORM_URL_0_2_0
      ? SQLITE_MIGRATION_SET_FORM_URL_0_2_0
      : applicationFormUrl === SQLITE_MIGRATION_APPLICATION_FORM_URL_0_3_0
        ? SQLITE_MIGRATION_SET_FORM_URL_0_3_0
        : SQLITE_MIGRATION_SET_FORM_URL;
  const root = mkdtempSync(join(tmpdir(), "v2-sqlite-app-"));
  const database = new Database(join(root, "control.sqlite"));
  database.exec("PRAGMA foreign_keys = ON");
  for (const name of [
    "0070_takoform_v2.sql",
    "0071_v2_sqlite_migration_set_custody.sql",
    "0072_v2_artifact_custody.sql",
    "0073_v2_reference_acceptance.sql",
    "0075_v2_artifact_progress.sql",
    "0081_v2_private_inputs.sql",
  ]) {
    database.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), "utf8"));
  }
  const sql = createSqliteSql(database);
  let nowMs = Date.now();
  const clock = () => new Date(nowMs);
  const store = createSelfhostV2SQLiteStore({
    root: join(root, "native"),
    sql,
    targetKey: "selfhost-sqlite-target-1",
    now: clock,
  });
  const texts = typeof sqlText === "string" ? [sqlText] : sqlText;
  const fileBytes = texts.map((text) => new TextEncoder().encode(text));
  const fileSha256 = await Promise.all(
    fileBytes.map(async (bytes) => (await bytesDigest(bytes)).slice(7)),
  );
  const manifestFiles = fileBytes.map((_, index) => ({
    path: `migrations/${String(index + 1).padStart(4, "0")}.sql`,
    url:
      index === 0
        ? FILE_URL
        : `https://artifacts.example.test/${String(index + 1).padStart(4, "0")}.sql`,
    sha256: fileSha256[index] as string,
    mediaType: "application/sql",
  }));
  const manifestBytes = new TextEncoder().encode(
    JSON.stringify({
      files: manifestFiles,
    }),
  );
  const manifestSha256 = (await bytesDigest(manifestBytes)).slice(7);
  const blobs = new Map<string, Uint8Array>([[MANIFEST_URL, manifestBytes]]);
  for (const [index, file] of manifestFiles.entries())
    blobs.set(file.url, fileBytes[index] as Uint8Array);
  let sourceReads = 0;
  const source: V2ArtifactSource = {
    async read(input) {
      sourceReads += 1;
      if (input.principal !== "alice" || input.space !== "default") throw new Error("denied");
      const bytes = blobs.get(input.url);
      if (!bytes || bytes.byteLength > input.maxBytes) throw new Error("missing");
      if ((await bytesDigest(bytes)) !== `sha256:${input.sha256}`) throw new Error("changed");
      return bytes;
    },
  };
  const custody = createSQLiteMigrationSetCustody({ sql, source, now: clock, formUrl: setFormUrl });
  const dbForm = createSQLiteDatabaseForm({ store });
  const setForm = createSQLiteMigrationSetForm({
    sql,
    source,
    targetKey: "selfhost-set-target-1",
    formUrl: setFormUrl,
    now: clock,
  });
  const appForm = createSQLiteMigrationApplicationForm({
    sql,
    migrationPort: portFactory
      ? portFactory(createSQLiteMigrationApplicationNativePort(store))
      : createSQLiteMigrationApplicationNativePort(store),
    custody,
    targetKey: "selfhost-application-target-1",
    formUrl: applicationFormUrl,
    now: clock,
  });
  const forms: Record<string, V2Form> = {
    [SQLITE_DATABASE_FORM_URL]: dbForm,
    [setFormUrl]: setForm,
    [applicationFormUrl]: appForm,
  };
  const engine = createTakoformV2Engine({
    sql,
    now: clock,
    leaseMilliseconds: 1_000,
    replayWindowSeconds: 120,
    async authorize(principal, space) {
      return principal === "alice" && space === "default";
    },
    forms,
  });
  async function drive(id: string) {
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const next = await engine.runNext();
      const current = await engine.getOperation({ principal: "alice", id });
      if (current.status === "succeeded" || current.status === "failed") return current;
      if (next === null || current.status === "reconciling") nowMs += 1_001;
    }
    throw new Error("Operation did not settle");
  }
  const setSpec = { artifact: { url: MANIFEST_URL, sha256: manifestSha256 } };
  async function prepare() {
    const createdDb = await engine.acceptCreate({
      principal: "alice",
      key: "sqlite-app-db-create-00000001",
      input: { form: SQLITE_DATABASE_FORM_URL, space: "default", name: "database", spec: {} },
    });
    expect((await drive(createdDb.id)).status).toBe("succeeded");
    const createdSet = await engine.acceptCreate({
      principal: "alice",
      key: "sqlite-app-set-create-0000001",
      input: {
        form: setFormUrl,
        space: "default",
        name: "migration-set",
        spec: setSpec,
      },
    });
    expect((await drive(createdSet.id)).status).toBe("succeeded");
    return { databaseUid: createdDb.resourceUid, setUid: createdSet.resourceUid };
  }
  function createApplication(
    databaseUid: string,
    setUid: string,
    key = "sqlite-app-create-key-000001",
  ) {
    return engine.acceptCreate({
      principal: "alice",
      key,
      input: {
        form: applicationFormUrl,
        space: "default",
        name: "application",
        spec: {
          database: { resourceUid: databaseUid },
          migrationSet: { resourceUid: setUid },
        },
      },
    });
  }
  return {
    root,
    database,
    sql,
    engine,
    store,
    custody,
    blobs,
    setSpec,
    appForm,
    forms,
    prepare,
    drive,
    createApplication,
    fileSha256: fileSha256[0] as string,
    fileBytes,
    manifestFiles,
    clock,
    get sourceReads() {
      return sourceReads;
    },
    advance(ms: number) {
      nowMs += ms;
    },
    close() {
      database.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

for (const legacy of [
  {
    label: "0.2",
    application: SQLITE_MIGRATION_APPLICATION_FORM_URL_0_2_0,
    set: SQLITE_MIGRATION_SET_FORM_URL_0_2_0,
    prefix: "",
  },
  {
    label: "0.3",
    application: SQLITE_MIGRATION_APPLICATION_FORM_URL_0_3_0,
    set: SQLITE_MIGRATION_SET_FORM_URL_0_3_0,
    prefix: "PRAGMA defer_foreign_keys=ON; ",
  },
] as const) {
  test(`retained ${legacy.label} reconciles its lost ACK and deletes without fresh admission or SQL replay`, async () => {
    let loseAck = true;
    const f = await fixture(
      legacy.prefix +
        "CREATE TABLE retained_item(value TEXT); INSERT INTO retained_item VALUES('once');",
      (native) => ({
        async withAuthorizedMigrationSession(input) {
          const result = await native.withAuthorizedMigrationSession(input);
          if (loseAck) {
            loseAck = false;
            throw new Error("historical ACK lost after durable file/ledger commit");
          }
          return result;
        },
      }),
      legacy.application,
    );
    try {
      const { databaseUid, setUid } = await f.prepare();
      const accepted = await f.createApplication(databaseUid, setUid);
      expect((await f.engine.runNext())?.status).toBe("reconciling");
      const databaseForm = f.forms[SQLITE_DATABASE_FORM_URL];
      const setForm = f.forms[legacy.set];
      if (!databaseForm || !setForm) throw new Error("retained fixture Forms missing");
      const retained = createTakoformV2Engine({
        sql: f.sql,
        now: f.clock,
        leaseMilliseconds: 1_000,
        replayWindowSeconds: 120,
        authorize: async (principal, space) => principal === "alice" && space === "default",
        forms: { [SQLITE_DATABASE_FORM_URL]: databaseForm },
        retainedForms: {
          [legacy.set]: setForm,
          [legacy.application]: f.appForm,
        },
      });
      const request = {
        principal: "alice",
        key: "sqlite-app-create-key-000001",
        input: {
          form: legacy.application,
          space: "default",
          name: "application",
          spec: { database: { resourceUid: databaseUid }, migrationSet: { resourceUid: setUid } },
        },
      };
      expect(retained.supportsForm(legacy.application)).toBe(false);
      expect(retained.supportsForm(legacy.set)).toBe(false);
      expect(await retained.acceptCreate(request)).toMatchObject({
        id: accepted.id,
        resourceUid: accepted.resourceUid,
      });
      await expect(
        retained.acceptCreate({ ...request, key: "new-legacy-application-key-0001" }),
      ).rejects.toMatchObject({ code: "unsupported_form" });
      f.advance(1_001);
      expect((await retained.runNext())?.status).toBe("succeeded");
      const resource = await retained.getResource({
        principal: "alice",
        uid: accepted.resourceUid,
      });
      expect(resource).toMatchObject({
        form: legacy.application,
        observed: { ready: true },
      });
      await expect(
        retained.acceptUpdate({
          principal: "alice",
          key: "new-legacy-update-key-00000001",
          uid: accepted.resourceUid,
          expectedGeneration: 1,
          spec: request.input.spec,
        }),
      ).rejects.toMatchObject({ code: "unsupported_form" });
      await expect(
        retained.acceptDelete({
          principal: "alice",
          key: "referenced-old-set-delete-key-0001",
          uid: setUid,
          expectedGeneration: 1,
        }),
      ).rejects.toMatchObject({ code: "dependency_conflict" });
      const removed = await retained.acceptDelete({
        principal: "alice",
        key: "retained-old-app-delete-key-00001",
        uid: accepted.resourceUid,
        expectedGeneration: 1,
      });
      expect((await retained.runNext())?.status).toBe("succeeded");
      expect(
        await retained.acceptDelete({
          principal: "alice",
          key: "retained-old-app-delete-key-00001",
          uid: accepted.resourceUid,
          expectedGeneration: 1,
        }),
      ).toMatchObject({ id: removed.id });
      await retained.acceptDelete({
        principal: "alice",
        key: "retained-old-set-delete-key-00001",
        uid: setUid,
        expectedGeneration: 1,
      });
      expect((await retained.runNext())?.status).toBe("succeeded");
      expect(
        await f.store.withAuthorizedDatabase({
          resourceUid: databaseUid,
          stillAuthorized: async () => true,
          use(database) {
            return {
              rows: database.prepare("SELECT value FROM retained_item").all(),
              ledger: database
                .prepare("SELECT operation_id FROM _takoform_sqlite_migrations")
                .all(),
            };
          },
        }),
      ).toEqual({ rows: [{ value: "once" }], ledger: [{ operation_id: accepted.id }] });
    } finally {
      f.close();
    }
  });
}

test("held migration applies atomically with ledger and never refetches or reruns on same-spec update", async () => {
  const f = await fixture(
    "CREATE TABLE item (value TEXT NOT NULL); INSERT INTO item VALUES ('once');",
  );
  try {
    const { databaseUid, setUid } = await f.prepare();
    f.blobs.clear();
    const readsBefore = f.sourceReads;
    const application = await f.createApplication(databaseUid, setUid);
    expect((await f.drive(application.id)).status).toBe("succeeded");
    expect(f.sourceReads).toBe(readsBefore);
    const resource = await f.engine.getResource({
      principal: "alice",
      uid: application.resourceUid,
    });
    expect(resource.observed).toMatchObject({
      databaseUid,
      migrationSetUid: setUid,
      ready: true,
      appliedEntries: [{ path: "migrations/0001.sql", sha256: f.fileSha256 }],
    });
    expect(
      await f.store.withAuthorizedDatabase({
        resourceUid: databaseUid,
        stillAuthorized: async () => true,
        use(database) {
          return database.prepare("SELECT value FROM item").all();
        },
      }),
    ).toEqual([{ value: "once" }]);
    const sameSpec = await f.engine.acceptUpdate({
      principal: "alice",
      key: "sqlite-app-update-key-000001",
      uid: application.resourceUid,
      expectedGeneration: 1,
      spec: {
        migrationSet: { resourceUid: setUid },
        database: { resourceUid: databaseUid },
      },
    });
    expect((await f.drive(sameSpec.id)).status).toBe("succeeded");
    expect(
      await f.store.withAuthorizedDatabase({
        resourceUid: databaseUid,
        stillAuthorized: async () => true,
        use(database) {
          return database.prepare("SELECT count(*) AS count FROM item").get();
        },
      }),
    ).toEqual({ count: 1 });
    await expect(
      f.engine.acceptDelete({
        principal: "alice",
        key: "sqlite-app-db-delete-blocked-01",
        uid: databaseUid,
        expectedGeneration: 1,
      }),
    ).rejects.toMatchObject({ code: "dependency_conflict", status: 409 });
    const appDeletion = await f.engine.acceptDelete({
      principal: "alice",
      key: "sqlite-app-delete-key-000001",
      uid: application.resourceUid,
      expectedGeneration: 2,
    });
    expect((await f.drive(appDeletion.id)).status).toBe("succeeded");
    expect(
      await f.store.withAuthorizedDatabase({
        resourceUid: databaseUid,
        stillAuthorized: async () => true,
        use(database) {
          return database.prepare("SELECT count(*) AS count FROM item").get();
        },
      }),
    ).toEqual({ count: 1 });
  } finally {
    f.close();
  }
});

test("invalid migration SQL rolls back file and ledger; custody refuses foreign or changed material", async () => {
  const f = await fixture(
    "CREATE TABLE item (value TEXT); INSERT INTO item VALUES ('no'); PRAGMA user_version = 7;",
  );
  try {
    const { databaseUid, setUid } = await f.prepare();
    const set = await f.engine.getResource({ principal: "alice", uid: setUid });
    await expect(
      f.custody.readHeldVerified({
        targetResourceUid: setUid,
        principal: "bob",
        space: "default",
        expectedSpec: set.spec,
        expectedObserved: set.observed,
        stillAuthorized: async () => true,
      }),
    ).rejects.toThrow();
    const application = await f.createApplication(databaseUid, setUid);
    expect(await f.drive(application.id)).toMatchObject({
      status: "failed",
      effect: "none",
      error: { code: "migration_sql_error" },
    });
    expect(
      await f.store.withAuthorizedDatabase({
        resourceUid: databaseUid,
        stillAuthorized: async () => true,
        use(database) {
          return {
            table: database.prepare("SELECT name FROM sqlite_schema WHERE name = 'item'").get(),
            ledger: database
              .prepare("SELECT count(*) AS count FROM _takoform_sqlite_migrations")
              .get(),
          };
        },
      }),
    ).toEqual({ table: undefined, ledger: { count: 0 } });
    f.database.query("DELETE FROM tf_v2_migration_set_chunks WHERE resource_uid = ?").run(setUid);
    await expect(
      f.custody.readHeldVerified({
        targetResourceUid: setUid,
        principal: "alice",
        space: "default",
        expectedSpec: set.spec,
        expectedObserved: set.observed,
        stillAuthorized: async () => true,
      }),
    ).rejects.toThrow();
  } finally {
    f.close();
  }
});

test("lost Application acknowledgement resumes from committed ledger without rerunning SQL", async () => {
  const f = await fixture("CREATE TABLE item (value TEXT); INSERT INTO item VALUES ('once');");
  try {
    const { databaseUid, setUid } = await f.prepare();
    let loseAck = true;
    const original = f.appForm.backend.execute;
    const wrapped: V2Form = {
      ...f.appForm,
      backend: {
        ...f.appForm.backend,
        async execute(input) {
          const result = await original(input);
          if (loseAck && result.kind === "complete") {
            loseAck = false;
            throw new Error("lost ACK after file and ledger commit");
          }
          return result;
        },
      },
    };
    const engine = createTakoformV2Engine({
      sql: f.sql,
      now: f.clock,
      leaseMilliseconds: 1_000,
      replayWindowSeconds: 120,
      async authorize(principal, space) {
        return principal === "alice" && space === "default";
      },
      forms: { ...f.forms, [SQLITE_MIGRATION_APPLICATION_FORM_URL]: wrapped },
    });
    const accepted = await engine.acceptCreate({
      principal: "alice",
      key: "sqlite-app-lost-ack-key-0001",
      input: {
        form: SQLITE_MIGRATION_APPLICATION_FORM_URL,
        space: "default",
        name: "application",
        spec: {
          database: { resourceUid: databaseUid },
          migrationSet: { resourceUid: setUid },
        },
      },
    });
    expect((await engine.runNext())?.status).toBe("reconciling");
    f.advance(1_001);
    expect((await f.engine.runNext())?.status).toBe("succeeded");
    expect((await f.engine.getOperation({ principal: "alice", id: accepted.id })).status).toBe(
      "succeeded",
    );
    expect(
      await f.store.withAuthorizedDatabase({
        resourceUid: databaseUid,
        stillAuthorized: async () => true,
        use(database) {
          return {
            rows: database.prepare("SELECT count(*) AS count FROM item").get(),
            ledger: database
              .prepare("SELECT count(*) AS count FROM _takoform_sqlite_migrations")
              .get(),
          };
        },
      }),
    ).toEqual({ rows: { count: 1 }, ledger: { count: 1 } });
  } finally {
    f.close();
  }
});

test("portable session reconciles an unknown file ACK from the exact committed ledger row", async () => {
  let attempts = 0;
  const f = await fixture(
    "CREATE TABLE item (value TEXT); INSERT INTO item VALUES ('once');",
    (native) => ({
      withAuthorizedMigrationSession(input) {
        return native.withAuthorizedMigrationSession({
          ...input,
          use(session) {
            return input.use({
              ...session,
              async applyOneHeldFile(file) {
                attempts += 1;
                const result = await session.applyOneHeldFile(file);
                return result.kind === "applied" ? { kind: "unknown" } : result;
              },
            });
          },
        });
      },
    }),
  );
  try {
    const { databaseUid, setUid } = await f.prepare();
    const application = await f.createApplication(databaseUid, setUid);
    expect((await f.drive(application.id)).status).toBe("succeeded");
    expect(attempts).toBe(1);
    expect(
      await f.store.withAuthorizedDatabase({
        resourceUid: databaseUid,
        stillAuthorized: async () => true,
        use(database) {
          return {
            rows: database.prepare("SELECT value FROM item").all(),
            ledger: database
              .prepare(
                "SELECT sequence, path, sha256, operation_id FROM _takoform_sqlite_migrations",
              )
              .all(),
          };
        },
      }),
    ).toMatchObject({
      rows: [{ value: "once" }],
      ledger: [{ sequence: 1, path: "migrations/0001.sql", sha256: f.fileSha256 }],
    });
  } finally {
    f.close();
  }
});

test("portable session leaves an uncommitted unknown file outcome unknown until a new lease", async () => {
  let attempts = 0;
  const f = await fixture(
    "CREATE TABLE item (value TEXT); INSERT INTO item VALUES ('once');",
    (native) => ({
      withAuthorizedMigrationSession(input) {
        return native.withAuthorizedMigrationSession({
          ...input,
          use(session) {
            return input.use({
              ...session,
              async applyOneHeldFile(file) {
                attempts += 1;
                return attempts === 1 ? { kind: "unknown" } : session.applyOneHeldFile(file);
              },
            });
          },
        });
      },
    }),
  );
  try {
    const { databaseUid, setUid } = await f.prepare();
    const application = await f.createApplication(databaseUid, setUid);
    expect((await f.engine.runNext())?.status).toBe("reconciling");
    expect(
      await f.store.withAuthorizedDatabase({
        resourceUid: databaseUid,
        stillAuthorized: async () => true,
        use(database) {
          return database
            .prepare("SELECT count(*) AS count FROM _takoform_sqlite_migrations")
            .get();
        },
      }),
    ).toEqual({ count: 0 });
    f.advance(1_001);
    expect((await f.drive(application.id)).status).toBe("succeeded");
    expect(attempts).toBe(2);
  } finally {
    f.close();
  }
});

test("a valid but different durable ledger prefix refuses the held migration without SQL effect", async () => {
  const f = await fixture("CREATE TABLE item (value TEXT)");
  try {
    const { databaseUid, setUid } = await f.prepare();
    await f.store.withAuthorizedDatabase({
      resourceUid: databaseUid,
      stillAuthorized: async () => true,
      use(database) {
        database
          .prepare(
            "INSERT INTO _takoform_sqlite_migrations (sequence, path, sha256, operation_id) VALUES (?, ?, ?, ?)",
          )
          .run(1, "migrations/other.sql", "a".repeat(64), "earlier-operation");
      },
    });
    const application = await f.createApplication(databaseUid, setUid);
    expect(await f.drive(application.id)).toMatchObject({
      status: "failed",
      effect: "none",
      error: { code: "migration_history_conflict" },
    });
    expect(
      await f.store.withAuthorizedDatabase({
        resourceUid: databaseUid,
        stillAuthorized: async () => true,
        use(database) {
          return {
            table: database.prepare("SELECT name FROM sqlite_schema WHERE name = 'item'").get(),
            ledger: database
              .prepare("SELECT sequence, path FROM _takoform_sqlite_migrations")
              .all(),
          };
        },
      }),
    ).toEqual({ table: undefined, ledger: [{ sequence: 1, path: "migrations/other.sql" }] });
  } finally {
    f.close();
  }
});

test("typed second-file busy keeps the first committed file as partial evidence", async () => {
  const f = await fixture(
    [
      "CREATE TABLE item (value TEXT); INSERT INTO item VALUES ('first');",
      "INSERT INTO item VALUES ('second');",
    ],
    (native) => ({
      withAuthorizedMigrationSession(input) {
        return native.withAuthorizedMigrationSession({
          ...input,
          use(session) {
            return input.use({
              ...session,
              applyOneHeldFile(file) {
                return file.sequence === 2
                  ? Promise.resolve({ kind: "rejected", code: "database_busy" })
                  : session.applyOneHeldFile(file);
              },
            });
          },
        });
      },
    }),
  );
  try {
    const { databaseUid, setUid } = await f.prepare();
    const application = await f.createApplication(databaseUid, setUid);
    expect(await f.drive(application.id)).toMatchObject({
      status: "failed",
      effect: "partial",
      error: { code: "database_busy" },
    });
    expect(
      await f.store.withAuthorizedDatabase({
        resourceUid: databaseUid,
        stillAuthorized: async () => true,
        use(database) {
          return {
            rows: database.prepare("SELECT value FROM item").all(),
            ledger: database
              .prepare("SELECT sequence, path FROM _takoform_sqlite_migrations")
              .all(),
          };
        },
      }),
    ).toEqual({
      rows: [{ value: "first" }],
      ledger: [{ sequence: 1, path: "migrations/0001.sql" }],
    });
  } finally {
    f.close();
  }
});

test("native session never treats an in-doubt transaction's visible ledger row as committed", async () => {
  const entry = { path: "migrations/0001.sql", sha256: "a".repeat(64) };
  const database = new DatabaseSync(":memory:");
  database.exec(`CREATE TABLE _takoform_sqlite_migrations (
    sequence INTEGER PRIMARY KEY CHECK(sequence BETWEEN 1 AND 512),
    path TEXT NOT NULL UNIQUE, sha256 TEXT NOT NULL CHECK(length(sha256)=64),
    operation_id TEXT NOT NULL
  )`);
  const genuineExec = database.exec.bind(database);
  const uncertainty = spyOn(database, "exec").mockImplementation((sql) => {
    if (sql === "COMMIT" || sql === "ROLLBACK") throw new Error("forced transaction uncertainty");
    return genuineExec(sql);
  });
  const store: NativeAuthorizedSQLiteStore = {
    async withAuthorizedDatabase(input) {
      return await input.use(database);
    },
  };
  const port = createSQLiteMigrationApplicationNativePort(store);
  try {
    await port.withAuthorizedMigrationSession({
      resourceUid: "database-one",
      execution: {
        operationId: "operation-one",
        leaseToken: "lease-one",
        backendKey: "backend-one",
        backendId: "backend-id-one",
        targetKey: "target-one",
        resourceUid: "application-one",
        principal: "alice",
        action: "create",
        generation: 1,
        form: SQLITE_MIGRATION_APPLICATION_FORM_URL,
        space: "default",
        name: "application",
        spec: {},
      },
      stillAuthorized: async () => true,
      async use(session) {
        expect(await session.readLedger()).toEqual({ kind: "read", entries: [] });
        expect(
          await session.applyOneHeldFile({
            sequence: 1,
            expectedPrefix: [],
            entry,
            bytes: new TextEncoder().encode("CREATE TABLE item (value TEXT)"),
            operationId: "operation-one",
          }),
        ).toEqual({ kind: "unknown" });
        expect(
          database.prepare("SELECT operation_id FROM _takoform_sqlite_migrations").all(),
        ).toEqual([{ operation_id: "operation-one" }]);
        expect(await session.readLedger()).toEqual({ kind: "unknown" });
      },
    });
  } finally {
    uncertainty.mockRestore();
    try {
      database.exec("ROLLBACK");
    } finally {
      database.close();
    }
  }
});

test("known first-file commit is partial; a new immutable Set advances from its exact prefix", async () => {
  const f = await fixture([
    "CREATE TABLE item (value TEXT); INSERT INTO item VALUES ('first');",
    "INSERT INTO item VALUES ('bad'); PRAGMA user_version = 7;",
  ]);
  try {
    const { databaseUid, setUid } = await f.prepare();
    const first = await f.createApplication(databaseUid, setUid);
    expect(await f.drive(first.id)).toMatchObject({
      status: "failed",
      effect: "partial",
      error: { code: "migration_sql_error" },
    });
    expect(
      await f.store.withAuthorizedDatabase({
        resourceUid: databaseUid,
        stillAuthorized: async () => true,
        use(database) {
          return {
            rows: database.prepare("SELECT value FROM item").all(),
            ledger: database
              .prepare("SELECT sequence, path FROM _takoform_sqlite_migrations ORDER BY sequence")
              .all(),
          };
        },
      }),
    ).toEqual({
      rows: [{ value: "first" }],
      ledger: [{ sequence: 1, path: "migrations/0001.sql" }],
    });
    const appDelete = await f.engine.acceptDelete({
      principal: "alice",
      key: "sqlite-app-partial-delete-001",
      uid: first.resourceUid,
      expectedGeneration: 1,
    });
    expect((await f.drive(appDelete.id)).status).toBe("succeeded");
    const correctedBytes = new TextEncoder().encode("INSERT INTO item VALUES ('second');");
    const correctedSha = (await bytesDigest(correctedBytes)).slice(7);
    const correctedUrl = "https://artifacts.example.test/corrected-0002.sql";
    const correctedManifestUrl = "https://artifacts.example.test/corrected-manifest.json";
    const correctedManifest = new TextEncoder().encode(
      JSON.stringify({
        files: [
          f.manifestFiles[0],
          {
            path: "migrations/0002.sql",
            url: correctedUrl,
            sha256: correctedSha,
            mediaType: "application/sql",
          },
        ],
      }),
    );
    const correctedManifestSha = (await bytesDigest(correctedManifest)).slice(7);
    f.blobs.set(correctedManifestUrl, correctedManifest);
    f.blobs.set(correctedUrl, correctedBytes);
    const correctedSet = await f.engine.acceptCreate({
      principal: "alice",
      key: "sqlite-app-corrected-set-0001",
      input: {
        form: SQLITE_MIGRATION_SET_FORM_URL,
        space: "default",
        name: "corrected-set",
        spec: { artifact: { url: correctedManifestUrl, sha256: correctedManifestSha } },
      },
    });
    expect((await f.drive(correctedSet.id)).status).toBe("succeeded");
    const replacement = await f.createApplication(
      databaseUid,
      correctedSet.resourceUid,
      "sqlite-app-replacement-key-0001",
    );
    expect((await f.drive(replacement.id)).status).toBe("succeeded");
    expect(
      await f.store.withAuthorizedDatabase({
        resourceUid: databaseUid,
        stillAuthorized: async () => true,
        use(database) {
          return {
            rows: database.prepare("SELECT value FROM item ORDER BY rowid").all(),
            ledger: database
              .prepare("SELECT count(*) AS count FROM _takoform_sqlite_migrations")
              .get(),
          };
        },
      }),
    ).toEqual({ rows: [{ value: "first" }, { value: "second" }], ledger: { count: 2 } });
  } finally {
    f.close();
  }
});

test("SQLite parses trigger BEGIN/END as SQL body, while direct ledger access is rolled back", async () => {
  const allowed = await fixture(
    "CREATE TABLE item (value TEXT); CREATE TABLE audit (value TEXT); CREATE TRIGGER on_item AFTER INSERT ON item BEGIN INSERT INTO audit VALUES (NEW.value); END; INSERT INTO item VALUES ('triggered');",
  );
  try {
    const { databaseUid, setUid } = await allowed.prepare();
    const application = await allowed.createApplication(databaseUid, setUid);
    expect((await allowed.drive(application.id)).status).toBe("succeeded");
    expect(
      await allowed.store.withAuthorizedDatabase({
        resourceUid: databaseUid,
        stillAuthorized: async () => true,
        use(database) {
          return database.prepare("SELECT value FROM audit").all();
        },
      }),
    ).toEqual([{ value: "triggered" }]);
  } finally {
    allowed.close();
  }

  const denied = await fixture(
    "CREATE TABLE item (value TEXT); INSERT INTO item SELECT path FROM _takoform_sqlite_migrations;",
  );
  try {
    const { databaseUid, setUid } = await denied.prepare();
    const application = await denied.createApplication(databaseUid, setUid);
    expect(await denied.drive(application.id)).toMatchObject({
      status: "failed",
      effect: "none",
      error: { code: "migration_sql_error" },
    });
    expect(
      await denied.store.withAuthorizedDatabase({
        resourceUid: databaseUid,
        stillAuthorized: async () => true,
        use(database) {
          return database.prepare("SELECT name FROM sqlite_schema WHERE name = 'item'").get();
        },
      }),
    ).toBeUndefined();
  } finally {
    denied.close();
  }
});

test("MigrationSet held-byte reader refuses missing, deleted, and unconfirmed authority", async () => {
  const f = await fixture("CREATE TABLE item (value TEXT)");
  try {
    const { setUid } = await f.prepare();
    const set = await f.engine.getResource({ principal: "alice", uid: setUid });
    const request = {
      targetResourceUid: setUid,
      principal: "alice",
      space: "default",
      expectedSpec: set.spec,
      expectedObserved: set.observed,
      stillAuthorized: async () => true,
    };
    await expect(
      f.custody.readHeldVerified({ ...request, targetResourceUid: "missing-set-uid" }),
    ).rejects.toThrow();
    await expect(
      f.custody.readHeldVerified({ ...request, stillAuthorized: async () => false }),
    ).rejects.toThrow();
    const deletion = await f.engine.acceptDelete({
      principal: "alice",
      key: "sqlite-set-delete-reader-test-01",
      uid: setUid,
      expectedGeneration: 1,
    });
    expect((await f.drive(deletion.id)).status).toBe("succeeded");
    await expect(f.custody.readHeldVerified(request)).rejects.toThrow();
  } finally {
    f.close();
  }
});

test("SQLiteMigrationApplication yields cooperatively after 8 newly applied files and resumes durably to completion", async () => {
  const migrations = Array.from(
    { length: 19 },
    (_, index) => `CREATE TABLE step_${index + 1} (id INTEGER PRIMARY KEY);`,
  );
  const appliedSequences: number[] = [];
  const f = await fixture(migrations, (native) => ({
    withAuthorizedMigrationSession(input) {
      return native.withAuthorizedMigrationSession({
        ...input,
        use: (session) =>
          input.use({
            readLedger: () => session.readLedger(),
            async applyOneHeldFile(file) {
              appliedSequences.push(file.sequence);
              return session.applyOneHeldFile(file);
            },
          }),
      });
    },
  }));
  try {
    const { databaseUid, setUid } = await f.prepare();
    const application = await f.createApplication(databaseUid, setUid);

    // Pass 1: applies 1..8 durably, yields cooperatively with no error
    const pass1 = await f.engine.runNext();
    expect(pass1).toMatchObject({ id: application.id, status: "reconciling", effect: "unknown" });
    expect(pass1?.error).toBeUndefined();
    expect(appliedSequences).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

    // Pass 2: resumes from durable ledger (never re-runs 1..8!), applies 9..16, yields again
    f.advance(1_001);
    const pass2 = await f.engine.runNext();
    expect(pass2).toMatchObject({ id: application.id, status: "reconciling", effect: "unknown" });
    expect(pass2?.error).toBeUndefined();
    expect(appliedSequences).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);

    // Pass 3: applies 17..19 and completes cleanly with all 19 tables and exact ledger
    f.advance(1_001);
    const pass3 = await f.engine.runNext();
    expect(pass3).toMatchObject({ id: application.id, status: "succeeded", effect: "complete" });
    expect(appliedSequences).toEqual(Array.from({ length: 19 }, (_, i) => i + 1));

    const resource = await f.engine.getResource({
      principal: "alice",
      uid: application.resourceUid,
    });
    expect(resource.observed).toMatchObject({
      databaseUid,
      migrationSetUid: setUid,
      ready: true,
    });
    expect((resource.observed.appliedEntries as readonly unknown[]).length).toBe(19);

    const tableCount = await f.store.withAuthorizedDatabase({
      resourceUid: databaseUid,
      stillAuthorized: async () => true,
      use(database) {
        return database
          .prepare(
            "SELECT COUNT(*) AS n FROM sqlite_schema WHERE type = 'table' AND name LIKE 'step_%'",
          )
          .get() as { n: number };
      },
    });
    expect(tableCount).toEqual({ n: 19 });

    // Direct runSQLiteMigrationApplication without maxFilesPerPass remains backward-compatible and runs all files in one call
    const directDb = new DatabaseSync(":memory:");
    try {
      directDb.exec("PRAGMA foreign_keys=ON");
      directDb.exec(`CREATE TABLE _takoform_sqlite_migrations (
        sequence INTEGER PRIMARY KEY CHECK(sequence BETWEEN 1 AND 512),
        path TEXT NOT NULL UNIQUE, sha256 TEXT NOT NULL CHECK(length(sha256)=64),
        operation_id TEXT NOT NULL
      )`);
      const directPort = createSQLiteMigrationApplicationNativePort({
        withAuthorizedDatabase: ({ use }) => Promise.resolve(use(directDb)),
      });
      const files = migrations.map((sql) => new TextEncoder().encode(sql));
      const targetEntries = await Promise.all(
        files.map(async (bytes, index) => ({
          path: `migrations/${String(index + 1).padStart(4, "0")}.sql`,
          sha256: (await bytesDigest(bytes)).slice(7),
        })),
      );
      const directResult = await runSQLiteMigrationApplication(directPort, {
        resourceUid: "direct-db",
        execution: {
          operationId: "op_direct_19",
          leaseToken: "lease_direct",
          backendKey: "bk",
          backendId: "selfhost-v2-sqlite-migration-application-native-v1",
          targetKey: "tk",
          resourceUid: "app_direct",
          principal: "alice",
          action: "create",
          generation: 1,
          form: SQLITE_MIGRATION_APPLICATION_FORM_URL,
          space: "default",
          name: "direct",
          spec: { database: { resourceUid: "direct-db" }, migrationSet: { resourceUid: "set" } },
        },
        stillAuthorized: async () => true,
        targetEntries,
        files,
      });
      expect(directResult.kind).toBe("complete");
      if (directResult.kind === "complete") {
        expect(directResult.appliedEntries).toHaveLength(19);
      }
    } finally {
      directDb.close();
    }
  } finally {
    f.close();
  }
});

test("SQLiteMigrationSession.applyHeldFilesBatch executes up to 8 files per batch across cooperative passes without calling applyOneHeldFile", async () => {
  const migrations = Array.from(
    { length: 19 },
    (_, index) => `CREATE TABLE batched_${index + 1} (id INTEGER PRIMARY KEY);`,
  );
  const batchSizes: number[] = [];
  let singleFileCalls = 0;
  const f = await fixture(migrations, (native) => ({
    withAuthorizedMigrationSession(input) {
      return native.withAuthorizedMigrationSession({
        ...input,
        use: (session) =>
          input.use({
            readLedger: () => session.readLedger(),
            async applyOneHeldFile(file) {
              singleFileCalls += 1;
              return session.applyOneHeldFile(file);
            },
            async applyHeldFilesBatch({ expectedPrefix, files, operationId }) {
              batchSizes.push(files.length);
              const applied: SQLiteMigrationRecord[] = [];
              let prefix = [...expectedPrefix];
              for (const file of files) {
                const res = await session.applyOneHeldFile({
                  sequence: file.sequence,
                  expectedPrefix: prefix,
                  entry: file.entry,
                  bytes: file.bytes,
                  operationId,
                });
                if (res.kind === "rejected") {
                  return { kind: "rejected", appliedRecords: applied, code: res.code };
                }
                if (res.kind === "unknown") {
                  return { kind: "unknown" };
                }
                applied.push(res.record);
                prefix = [...prefix, res.record];
              }
              return { kind: "applied", records: applied };
            },
          }),
      });
    },
  }));
  try {
    const { databaseUid, setUid } = await f.prepare();
    const application = await f.createApplication(databaseUid, setUid);

    // 19 files -> 3 batch calls (8, 8, 3) across 3 cooperative passes; 0 single-file calls!
    expect(await f.engine.runNext()).toMatchObject({
      id: application.id,
      status: "reconciling",
      effect: "unknown",
    });
    expect(batchSizes).toEqual([8]);

    f.advance(1_001);
    expect(await f.engine.runNext()).toMatchObject({
      id: application.id,
      status: "reconciling",
      effect: "unknown",
    });
    expect(batchSizes).toEqual([8, 8]);

    f.advance(1_001);
    expect(await f.engine.runNext()).toMatchObject({
      id: application.id,
      status: "succeeded",
      effect: "complete",
    });
    expect(batchSizes).toEqual([8, 8, 3]);
    expect(singleFileCalls).toBe(0);

    const resource = await f.engine.getResource({
      principal: "alice",
      uid: application.resourceUid,
    });
    expect(resource.observed).toMatchObject({
      databaseUid,
      migrationSetUid: setUid,
      ready: true,
    });
    expect((resource.observed.appliedEntries as readonly unknown[]).length).toBe(19);
  } finally {
    f.close();
  }
});

test("SQLiteMigrationSession.applyHeldFilesBatch handles mid-batch rejection, forged records, and unknown -> ledger-reread recovery fail-closed", async () => {
  const sqlFiles = [
    "CREATE TABLE b1 (id INTEGER PRIMARY KEY);",
    "CREATE TABLE b2 (id INTEGER PRIMARY KEY);",
    "CREATE TABLE b3 (id INTEGER PRIMARY KEY);",
    "CREATE TABLE b4 (id INTEGER PRIMARY KEY);",
  ];
  const files = sqlFiles.map((sql) => new TextEncoder().encode(sql));
  const targetEntries = await Promise.all(
    files.map(async (bytes, index) => ({
      path: `migrations/${String(index + 1).padStart(4, "0")}.sql`,
      sha256: (await bytesDigest(bytes)).slice(7),
    })),
  );
  const baseInput = {
    resourceUid: "batch-db-uid",
    execution: {
      operationId: "op_batch_unit",
      leaseToken: "lease_batch",
      backendKey: "bk",
      backendId: "selfhost-v2-sqlite-migration-application-native-v1",
      targetKey: "tk",
      resourceUid: "app_batch",
      principal: "alice",
      action: "create" as const,
      generation: 1,
      form: SQLITE_MIGRATION_APPLICATION_FORM_URL,
      space: "default",
      name: "batch-app",
      spec: {
        database: { resourceUid: "batch-db-uid" },
        migrationSet: { resourceUid: "set-uid" },
      },
    },
    stillAuthorized: async () => true,
    targetEntries,
    files,
  };

  // 1. Mid-batch rejection: files 1..2 committed, file 3 rejected -> partial failure with exact appliedEntries & newlyApplied
  const partialPort: SQLiteMigrationApplicationPort = {
    withAuthorizedMigrationSession: ({ use }) =>
      use({
        readLedger: async () => ({ kind: "read", entries: [] }),
        applyOneHeldFile: async () => {
          throw new Error("should not fall back to applyOneHeldFile");
        },
        applyHeldFilesBatch: async ({ files: submitted, operationId }) => ({
          kind: "rejected",
          code: "migration_sql_error",
          appliedRecords: submitted.slice(0, 2).map((item) => ({
            sequence: item.sequence,
            path: item.entry.path,
            sha256: item.entry.sha256,
            operationId,
          })),
        }),
      }),
  };
  const expectedPartial: readonly SQLiteMigrationRecord[] = targetEntries
    .slice(0, 2)
    .map((entry, idx) => ({
      path: entry.path,
      sha256: entry.sha256,
      sequence: idx + 1,
      operationId: "op_batch_unit",
    }));
  expect(await runSQLiteMigrationApplication(partialPort, baseInput)).toEqual({
    kind: "failure",
    code: "migration_sql_error",
    newlyApplied: 2,
    appliedEntries: expectedPartial,
  });

  // 2. Forged / inconsistent batch responses MUST fail closed as unknown/backend_unavailable
  const forgedCases: readonly SQLiteMigrationBatchFileResult[] = [
    // Wrong sha256 on record 2
    {
      kind: "applied",
      records: targetEntries.map((entry, idx) => ({
        sequence: idx + 1,
        path: entry.path,
        sha256: idx === 1 ? "0".repeat(64) : entry.sha256,
        operationId: "op_batch_unit",
      })),
    },
    // Short record list on "applied"
    {
      kind: "applied",
      records: targetEntries.slice(0, 3).map((entry, idx) => ({
        sequence: idx + 1,
        path: entry.path,
        sha256: entry.sha256,
        operationId: "op_batch_unit",
      })),
    },
    // Wrong operationId on record 1
    {
      kind: "applied",
      records: targetEntries.map((entry, idx) => ({
        sequence: idx + 1,
        path: entry.path,
        sha256: entry.sha256,
        operationId: idx === 0 ? "op_other" : "op_batch_unit",
      })),
    },
    // "rejected" claiming ALL submitted files were applied (impossible)
    {
      kind: "rejected",
      code: "migration_sql_error",
      appliedRecords: targetEntries.map((entry, idx) => ({
        sequence: idx + 1,
        path: entry.path,
        sha256: entry.sha256,
        operationId: "op_batch_unit",
      })),
    },
    // "rejected" with wrong path in prefix
    {
      kind: "rejected",
      code: "database_busy",
      appliedRecords: [
        {
          sequence: 1,
          path: "migrations/wrong.sql",
          sha256: targetEntries[0]?.sha256 ?? "",
          operationId: "op_batch_unit",
        },
      ],
    },
  ];
  for (const forged of forgedCases) {
    const forgedPort: SQLiteMigrationApplicationPort = {
      withAuthorizedMigrationSession: ({ use }) =>
        use({
          readLedger: async () => ({ kind: "read", entries: [] }),
          applyOneHeldFile: async () => ({ kind: "unknown" }),
          applyHeldFilesBatch: async () => forged,
        }),
    };
    expect(await runSQLiteMigrationApplication(forgedPort, baseInput)).toEqual({
      kind: "unknown",
      code: "backend_unavailable",
    });
  }

  // 3a. Unknown after full batch commit -> readLedger() proves all 4 committed -> complete without replay
  let committed: SQLiteMigrationRecord[] = [];
  let batchCalls = 0;
  const fullUnknownRecoveryPort: SQLiteMigrationApplicationPort = {
    withAuthorizedMigrationSession: ({ use }) =>
      use({
        readLedger: async () => ({ kind: "read", entries: [...committed] }),
        applyOneHeldFile: async () => ({ kind: "unknown" }),
        applyHeldFilesBatch: async ({ files: submitted, operationId }) => {
          batchCalls += 1;
          committed = submitted.map((item) => ({
            sequence: item.sequence,
            path: item.entry.path,
            sha256: item.entry.sha256,
            operationId,
          }));
          return { kind: "unknown" };
        },
      }),
  };
  expect(await runSQLiteMigrationApplication(fullUnknownRecoveryPort, baseInput)).toEqual({
    kind: "complete",
    appliedEntries: targetEntries.map((entry, idx) => ({
      ...entry,
      sequence: idx + 1,
      operationId: "op_batch_unit",
    })),
  });
  expect(batchCalls).toBe(1);

  // 3b. Unknown after partial (2 of 4) commit -> readLedger() advances by 2, next batch submits ONLY files 3..4
  let partialCommitted: SQLiteMigrationRecord[] = [];
  const submittedBatches: number[][] = [];
  const partialUnknownRecoveryPort: SQLiteMigrationApplicationPort = {
    withAuthorizedMigrationSession: ({ use }) =>
      use({
        readLedger: async () => ({ kind: "read", entries: [...partialCommitted] }),
        applyOneHeldFile: async () => ({ kind: "unknown" }),
        applyHeldFilesBatch: async ({ files: submitted, operationId }) => {
          submittedBatches.push(submitted.map((item) => item.sequence));
          if (submittedBatches.length === 1) {
            partialCommitted = submitted.slice(0, 2).map((item) => ({
              sequence: item.sequence,
              path: item.entry.path,
              sha256: item.entry.sha256,
              operationId,
            }));
            return { kind: "unknown" };
          }
          const records = submitted.map((item) => ({
            sequence: item.sequence,
            path: item.entry.path,
            sha256: item.entry.sha256,
            operationId,
          }));
          partialCommitted = [...partialCommitted, ...records];
          return { kind: "applied", records };
        },
      }),
  };
  expect(await runSQLiteMigrationApplication(partialUnknownRecoveryPort, baseInput)).toEqual({
    kind: "complete",
    appliedEntries: targetEntries.map((entry, idx) => ({
      ...entry,
      sequence: idx + 1,
      operationId: "op_batch_unit",
    })),
  });
  expect(submittedBatches).toEqual([
    [1, 2, 3, 4],
    [3, 4],
  ]);

  // 3c. Unknown with 0 newly committed rows -> fails closed immediately (no infinite loop)
  let zeroProgressCalls = 0;
  const zeroProgressUnknownPort: SQLiteMigrationApplicationPort = {
    withAuthorizedMigrationSession: ({ use }) =>
      use({
        readLedger: async () => ({ kind: "read", entries: [] }),
        applyOneHeldFile: async () => ({ kind: "unknown" }),
        applyHeldFilesBatch: async () => {
          zeroProgressCalls += 1;
          return { kind: "unknown" };
        },
      }),
  };
  expect(await runSQLiteMigrationApplication(zeroProgressUnknownPort, baseInput)).toEqual({
    kind: "unknown",
    code: "backend_unavailable",
  });
  expect(zeroProgressCalls).toBe(1);
});
