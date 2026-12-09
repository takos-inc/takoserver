import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { Miniflare } from "miniflare";
import {
  assertSafeMigrationSql,
  MigrationSqlCapacityError,
  prepareMigrationSql,
} from "../src/providers/sqlite-migration-policy.ts";
import { miniflareServiceBinding } from "./helpers/miniflare-service-binding.ts";

const utf8 = (value: string): number => new TextEncoder().encode(value).byteLength;

test("migration preparation returns exact SQLite-complete slices and preserves its source prefix", () => {
  const trigger = [
    ";;; -- empty separators\r\n",
    "CREATE /* between keywords */ TEMP TRIGGER audit_insert AFTER INSERT ON source ",
    "BEGIN\r\n",
    "  INSERT INTO audit VALUES (CASE WHEN NEW.value = 'semi;''quote' THEN 1 ELSE 2 END);\r\n",
    "  /* inner ; comment */ UPDATE audit SET `tick;column` = [bracket;column];\r\n",
    "END;",
  ].join("");
  const quoted = [
    "\r\n/* inter-statement trivia */ SELECT ",
    "'astral 😀; and ''single''' AS \"double;\"\"quote\", ",
    "[bracket;name], `backtick;name`;",
  ].join("");
  const trailingNoOp = "; -- trailing separator and comment\r\n/* done */";
  const sql = trigger + quoted + trailingNoOp;

  const statements = prepareMigrationSql(sql);
  expect(statements).toEqual([trigger, quoted]);
  const preparedPrefix = statements.join("");
  expect(preparedPrefix).toBe(sql.slice(0, preparedPrefix.length));
  expect(sql.slice(preparedPrefix.length)).toBe(trailingNoOp);

  const noFinalSemicolon = "\ufeff\r\nSELECT 'no final; 😀' AS value -- retained comment";
  expect(prepareMigrationSql(noFinalSemicolon)).toEqual([noFinalSemicolon]);
  expect(prepareMigrationSql("")).toEqual([]);
  expect(prepareMigrationSql(";;; -- no executable statement\r\n/* still none */;")).toEqual([]);

  const temporaryTrigger =
    "CREATE /*a*/ TEMPORARY /*b*/ TRIGGER t AFTER INSERT ON source " +
    "BEGIN SELECT CASE WHEN 1 THEN 'END;' ELSE 'x' END; END";
  expect(prepareMigrationSql(temporaryTrigger)).toEqual([temporaryTrigger]);

  const explainedTrigger =
    "EXPLAIN CREATE TRIGGER explained AFTER INSERT ON source BEGIN SELECT 1; END;";
  expect(prepareMigrationSql(explainedTrigger)).toEqual([explainedTrigger]);

  const bomTrigger = "CREATE \ufeffTRIGGER bom_trigger AFTER INSERT ON source BEGIN SELECT 1; END;";
  expect(prepareMigrationSql(bomTrigger)).toEqual([bomTrigger]);
  expect(prepareMigrationSql(bomTrigger)[0]).toContain("\ufeff");
});

test("a BOM is trivia only when SQLite encounters it at a token boundary", () => {
  expect(() => prepareMigrationSql("SELECT 1;\ufeffCOMMIT;")).toThrow();

  const database = new Database(":memory:");
  try {
    database.exec(
      "CREATE TABLE source (value INTEGER); CREATE TABLE audit (value INTEGER NOT NULL)",
    );
    const spaced =
      "CREATE \ufeffTRIGGER bom_trigger AFTER INSERT ON source " +
      "BEGIN INSERT INTO audit VALUES (NEW.value); END;";
    expect(prepareMigrationSql(spaced)).toEqual([spaced]);
    database.exec(spaced);
    database.exec("INSERT INTO source VALUES (7)");
    expect(database.query("SELECT value FROM audit").all()).toEqual([{ value: 7 }]);

    // At an identifier continuation the same code point remains part of the
    // token, matching native SQLite rather than being normalized away.
    const noSpace =
      "CREATE\ufeffTRIGGER invalid_bom_trigger AFTER INSERT ON source " +
      "BEGIN INSERT INTO audit VALUES (9); END;";
    expect(() => prepareMigrationSql(noSpace)).toThrow();
    expect(() => database.exec(noSpace)).toThrow();

    const identifierSql = "CREATE TABLE a\ufeffb (value INTEGER);";
    expect(prepareMigrationSql(identifierSql)).toEqual([identifierSql]);
    database.exec(identifierSql);
    expect(
      database.query("SELECT name FROM sqlite_schema WHERE type = 'table'").all(),
    ).toContainEqual({ name: "a\ufeffb" });
  } finally {
    database.close();
  }
});

test("migration preparation refuses incomplete frames and every authority escape", () => {
  const incomplete = [
    "SELECT 'unterminated",
    'SELECT "unterminated',
    "SELECT `unterminated",
    "SELECT [unterminated",
    "SELECT 1; /* unterminated",
    "CREATE TRIGGER t AFTER INSERT ON source BEGIN SELECT 1;",
    "CREATE TEMP TRIGGER t AFTER INSERT ON source BEGIN SELECT CASE WHEN 1 THEN 1 END;",
  ];
  for (const sql of incomplete) expect(() => prepareMigrationSql(sql)).toThrow();

  const forbiddenCommands = [
    "BEGIN",
    "COMMIT",
    "END",
    "ROLLBACK",
    "SAVEPOINT nested",
    "RELEASE nested",
    "ATTACH 'other.db' AS other",
    "DETACH other",
    "VACUUM",
  ];
  for (const command of forbiddenCommands) {
    expect(() => prepareMigrationSql(`${command}; SELECT 1`)).toThrow();
  }
  expect(() => prepareMigrationSql("EXPLAIN ATTACH 'other.db' AS other;")).toThrow();
  expect(() => prepareMigrationSql("\ufeffBEGIN; SELECT 1;")).toThrow();

  const forbiddenPolicy = [
    "PRAGMA foreign_keys=ON",
    "PRAGMA foreign_keys=OFF",
    "PRAGMA main.user_version=1",
    "PRAGMA table_info(source)",
    "PRAGMA defer_foreign_keys",
    "PRAGMA journal_mode=WAL",
    "PRAGMA main.writable_schema=ON",
    "SELECT * FROM pragma_table_list",
    "CREATE TABLE _takoform_sqlite_migrations (value TEXT)",
    "SELECT * FROM _cf_KV",
    "SELECT load_extension('unsafe')",
  ];
  for (const sql of forbiddenPolicy) expect(() => prepareMigrationSql(sql)).toThrow();

  expect(() =>
    assertSafeMigrationSql(
      "PRAGMA defer_foreign_keys=ON; PRAGMA defer_foreign_keys=0; " +
        "CREATE TABLE commit_log (value TEXT DEFAULT 'BEGIN; ATTACH');",
    ),
  ).not.toThrow();
});

test("Edge Forms 1.0.0 permits read-only pragma_table_info and pragma_foreign_key_list in SELECT while rejecting all other pragma_* and non-SELECT uses", () => {
  // Exact shape-guard pattern from Yurucommu v2.5.2 migration 0036_notification_push_actor_fk_repair.sql
  const yurucommu0036Guard = [
    "CREATE TABLE actors (ap_id TEXT PRIMARY KEY);",
    "CREATE TABLE notification_pushers (id TEXT PRIMARY KEY, actor_ap_id TEXT NOT NULL, FOREIGN KEY (actor_ap_id) REFERENCES actors(ap_id) ON DELETE CASCADE);",
    "CREATE TABLE notification_push_jobs (id TEXT PRIMARY KEY, actor_ap_id TEXT NOT NULL, FOREIGN KEY (actor_ap_id) REFERENCES actors(ap_id) ON DELETE CASCADE);",
    "CREATE TABLE shape_guard_0036 (supported INTEGER NOT NULL CHECK (supported = 1));",
    `INSERT INTO shape_guard_0036 (supported)
SELECT CASE WHEN
  (SELECT COUNT(*) FROM pragma_table_info('notification_pushers')) = 2
  AND NOT EXISTS (SELECT 1 FROM pragma_table_info('notification_pushers') WHERE name NOT IN ('id', 'actor_ap_id'))
  AND NOT EXISTS (SELECT 1 FROM pragma_foreign_key_list('notification_pushers') WHERE "table" <> 'actors' OR "from" <> 'actor_ap_id' OR "to" <> 'ap_id' OR on_delete <> 'CASCADE' OR on_update <> 'NO ACTION')
  AND (SELECT COUNT(*) FROM pragma_foreign_key_list('notification_pushers')) <= 1
  AND (SELECT COUNT(*) FROM main.pragma_table_info('notification_push_jobs')) = 2
  AND (SELECT COUNT(*) FROM PRAGMA_FOREIGN_KEY_LIST('notification_push_jobs')) = 1
  AND NOT EXISTS (
    SELECT 1 FROM sqlite_master AS source
    JOIN pragma_foreign_key_list(source.name) AS edge
    WHERE source.type = 'table'
      AND (instr(lower(source.sql), 'notification_pushers') > 0
        OR instr(lower(source.sql), 'notification_push_jobs') > 0)
      AND lower(edge."table") IN ('notification_pushers', 'notification_push_jobs')
  )
THEN 1 ELSE 0 END;`,
    "DROP TABLE shape_guard_0036;",
  ].join("\n");

  const prepared0036 = prepareMigrationSql(yurucommu0036Guard);
  expect(prepared0036).toHaveLength(6);
  const db = new Database(":memory:");
  try {
    for (const stmt of prepared0036) db.exec(stmt);
  } finally {
    db.close();
  }

  const allowedSelects = [
    "SELECT * FROM pragma_table_info('users');",
    "SELECT * FROM pragma_foreign_key_list('orders');",
    "SELECT * FROM main.pragma_table_info('users');",
    "SELECT * FROM MAIN.PRAGMA_FOREIGN_KEY_LIST('orders');",
    "SELECT * FROM pragma_table_info /* comment */ ('users');",
    "SELECT * FROM sqlite_master AS s, pragma_foreign_key_list(s.name) AS fk;",
    "WITH cols AS (SELECT name FROM pragma_table_info('users')) SELECT * FROM cols;",
    "SELECT 1 WHERE EXISTS (SELECT 1 FROM pragma_table_info('users')) AND EXISTS (SELECT 1 FROM pragma_foreign_key_list('orders'));",
    "EXPLAIN SELECT * FROM pragma_table_info('users');",
    "CREATE TABLE snapshot AS SELECT name FROM pragma_table_info('users');",
  ];
  for (const sql of allowedSelects) {
    expect(prepareMigrationSql(sql), sql).toEqual([sql]);
  }

  const rejectedUses = [
    // PRAGMA statements (still forbidden except bare defer_foreign_keys assignments)
    "PRAGMA table_info('users');",
    "PRAGMA foreign_key_list('orders');",
    "PRAGMA main.table_info('users');",
    "PRAGMA pragma_table_info = 1;",
    // All other pragma_* table-valued functions remain strictly forbidden
    "SELECT * FROM pragma_database_list;",
    "SELECT * FROM pragma_database_list();",
    "SELECT * FROM pragma_compile_options;",
    "SELECT * FROM pragma_compile_options();",
    "SELECT * FROM pragma_table_list;",
    "SELECT * FROM pragma_table_list();",
    "SELECT * FROM pragma_table_xinfo('users');",
    "SELECT * FROM pragma_index_list('users');",
    "SELECT * FROM pragma_index_info('idx_users');",
    "SELECT * FROM pragma_function_list;",
    "SELECT * FROM pragma_module_list;",
    "SELECT * FROM pragma_foreign_keys;",
    "SELECT * FROM pragma_defer_foreign_keys;",
    // Protected internal tables as arguments still rejected
    "SELECT * FROM pragma_table_info('_takoform_sqlite_migrations');",
    "SELECT * FROM pragma_foreign_key_list('_cf_METADATA');",
    "SELECT * FROM pragma_table_info('__cf_kv');",
    // Non-main schema qualifier rejected
    "SELECT * FROM temp.pragma_table_info('users');",
    "SELECT * FROM other.pragma_foreign_key_list('orders');",
    // Must be called as a table-valued function with '(' in FROM/JOIN position
    "SELECT * FROM pragma_table_info;",
    "SELECT name FROM pragma_table_info WHERE arg = 'users';",
    "SELECT pragma_table_info('users');",
    "SELECT a, pragma_table_info('users') FROM t;",
    "SELECT (SELECT 1 FROM t), pragma_table_info('users') FROM u;",
    "SELECT * FROM pragma_table_info('a') WHERE x IN (1, pragma_table_info('b'));",
    "SELECT 'pragma_table_info';",
    // Non-SELECT DDL/DML and persisted trigger/view contexts rejected
    "CREATE TABLE pragma_table_info (id INTEGER);",
    "CREATE TABLE pragma_foreign_key_list (id INTEGER);",
    "INSERT INTO pragma_table_info (name) VALUES ('x');",
    "SELECT 1; CREATE TABLE pragma_table_info (id INTEGER);",
    "CREATE VIEW v AS SELECT * FROM pragma_table_info('users');",
    "CREATE TEMP VIEW v AS SELECT * FROM pragma_foreign_key_list('orders');",
    "EXPLAIN CREATE VIEW v AS SELECT * FROM pragma_table_info('users');",
    "CREATE TRIGGER tr AFTER INSERT ON t BEGIN INSERT INTO log SELECT name FROM pragma_table_info(NEW.name); END;",
    "CREATE TRIGGER tr AFTER INSERT ON t WHEN EXISTS (SELECT 1 FROM pragma_table_info('t')) BEGIN SELECT 1; END;",
  ];
  for (const sql of rejectedUses) {
    expect(() => prepareMigrationSql(sql), sql).toThrow();
  }
});

test("the native statement capacity is counted from exact UTF-8 slices after full policy scan", () => {
  const maximum = 100_000;
  const shellBytes = utf8("SELECT ''");
  const astralCount = Math.floor((maximum - shellBytes) / 4);
  const asciiPadding = maximum - shellBytes - astralCount * 4;
  const atLimit = `SELECT '${"😀".repeat(astralCount)}${"x".repeat(asciiPadding)}'`;
  expect(utf8(atLimit)).toBe(maximum);
  expect(prepareMigrationSql(atLimit, maximum)).toEqual([atLimit]);

  const overLimit = `${atLimit} `;
  expect(utf8(overLimit)).toBe(maximum + 1);
  try {
    prepareMigrationSql(overLimit, maximum);
    throw new Error("expected a native statement capacity error");
  } catch (error) {
    expect(error).toBeInstanceOf(MigrationSqlCapacityError);
    expect(error).toMatchObject({
      maximumStatementBytes: maximum,
      actualStatementBytes: maximum + 1,
    });
  }

  // Capacity is reported only after the complete file has been scanned, so a
  // later authority escape is never hidden by an oversized earlier statement.
  try {
    prepareMigrationSql(`${overLimit}; ATTACH 'other.db' AS other;`, maximum);
    throw new Error("expected a migration policy error");
  } catch (error) {
    expect(error).not.toBeInstanceOf(MigrationSqlCapacityError);
  }
});

const WORKERD_COMPLETE_ORACLE = `
import { DurableObject } from "cloudflare:workers";

export class CompleteOracle extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
  }

  complete(sql) {
    return this.ctx.storage.sql.ingest(sql);
  }
}

export default {
  async fetch(request, env) {
    const fixtures = await request.json();
    const results = [];
    for (let index = 0; index < fixtures.length; index += 1) {
      const stub = env.ORACLES.getByName("complete-oracle-" + index);
      try {
        results.push({ ok: true, value: await stub.complete(fixtures[index]) });
      } catch (error) {
        results.push({ ok: false, error: String(error) });
      }
    }
    return Response.json(results);
  },
};
`;

test("prepared boundaries agree with the pinned workerd SQLite completion FSM", async () => {
  const fixtures = [
    "SELECT ';' AS single; SELECT 'it''s; ok' AS escaped;",
    [
      "CREATE TABLE source (value TEXT);",
      "CREATE TABLE audit (value TEXT, result INTEGER);",
      "CREATE TRIGGER audit_insert AFTER INSERT ON source BEGIN ",
      "INSERT INTO audit VALUES (NEW.value, CASE WHEN NEW.value = 'a;b' THEN 1 ELSE 2 END); ",
      "UPDATE audit SET value = 'escaped '' quote;'; END;",
      "INSERT INTO source VALUES ('a;b');",
    ].join("\r\n"),
    'CREATE TABLE "odd;table" (`tick;column` TEXT, [bracket;column] TEXT); ' +
      "INSERT INTO \"odd;table\" VALUES ('astral 😀;', 'value');",
    "SELECT 1; -- trailing comment without newline",
    "SELECT 1; /* complete */ SELECT 2",
  ];
  const prepared = fixtures.map((sql) => prepareMigrationSql(sql));

  // `ingest` is used only as a differential oracle under the explicitly
  // experimental flag. Production code uses stable `sql.exec` exclusively.
  const runtime = new Miniflare({
    workers: [
      {
        config: {
          name: "sqlite-complete-oracle",
          type: "worker",
          compatibilityDate: "2026-08-18",
          compatibilityFlags: ["experimental"],
          manifest: {
            mainModule: "worker.js",
            modules: { "worker.js": { type: "esm", contents: WORKERD_COMPLETE_ORACLE } },
          },
          exports: { CompleteOracle: { type: "durable-object", storage: "sqlite" } },
          env: {
            ORACLES: {
              ...miniflareServiceBinding(
                "durable-object",
                "sqlite-complete-oracle",
                "CompleteOracle",
              ),
            },
          },
          triggers: [],
        },
      },
    ],
  });

  try {
    const response = await runtime.dispatchFetch("https://oracle.example/", {
      method: "POST",
      body: JSON.stringify(fixtures),
    });
    const text = await response.text();
    expect({ status: response.status, text }).toMatchObject({ status: 200 });
    const actual = JSON.parse(text) as (
      | { ok: true; value: { remainder: string; statementCount: number } }
      | { ok: false; error: string }
    )[];
    expect(actual).toHaveLength(fixtures.length);

    for (const [index, result] of actual.entries()) {
      if (!result.ok) throw new Error(`workerd oracle fixture ${index}: ${result.error}`);
      const sql = fixtures[index];
      const statements = prepared[index];
      if (sql === undefined || statements === undefined) throw new Error("missing oracle fixture");
      const completeCount = sql.endsWith("SELECT 2") ? statements.length - 1 : statements.length;
      const preparedBytes = statements
        .slice(0, completeCount)
        .reduce((total, statement) => total + statement.length, 0);
      expect(result.value.statementCount).toBe(completeCount);
      expect(result.value.remainder).toBe(sql.slice(preparedBytes));
    }
  } finally {
    await runtime.dispose();
  }
}, 30_000);
