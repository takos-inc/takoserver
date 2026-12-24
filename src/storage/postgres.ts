import type postgres from "postgres";
import type { Query, Row, Store, Transaction } from "./transaction";

const schemaVersion = 1;

function validateKey(key: string): void {
  for (const char of key) {
    const code = char.charCodeAt(0);
    if (code < 0x21 || code > 0x7e) {
      throw new RangeError("storage keys must contain visible ASCII only");
    }
  }
}

function prefixEnd(prefix: string): string {
  // Keys are restricted to visible ASCII by the Store contract. Incrementing
  // the final byte gives an exclusive upper bound for the complete prefix.
  const last = prefix.charCodeAt(prefix.length - 1);
  return `${prefix.slice(0, -1)}${String.fromCharCode(last + 1)}`;
}

function validateScan(query: Extract<Query, { op: "scan" }>): void {
  if (!Number.isSafeInteger(query.limit) || query.limit < 1) {
    throw new RangeError("scan limit must be a positive safe integer");
  }
  for (const key of [query.prefix, query.after]) {
    if (key === null) continue;
    validateKey(key);
  }
}

async function execute(
  tx: postgres.TransactionSql,
  organization: string,
  query: Query,
): Promise<Row[]> {
  const db = tx as unknown as postgres.Sql;
  if (query.op === "get") {
    validateKey(query.key);
    const rows = await db<{ key: string; value: string }[]>`
      SELECT key, value FROM next_store_rows
      WHERE organization = ${organization} AND bucket = ${query.bucket} AND key = ${query.key}
    `;
    return rows;
  }

  if (query.op === "put") {
    validateKey(query.key);
    await db`
      INSERT INTO next_store_rows (organization, bucket, key, value)
      VALUES (${organization}, ${query.bucket}, ${query.key}, ${query.value})
      ON CONFLICT (organization, bucket, key)
      DO UPDATE SET value = EXCLUDED.value
    `;
    return [];
  }

  if (query.op === "remove") {
    validateKey(query.key);
    await db`
      DELETE FROM next_store_rows
      WHERE organization = ${organization} AND bucket = ${query.bucket} AND key = ${query.key}
    `;
    return [];
  }

  validateScan(query);
  const params: unknown[] = [organization, query.bucket];
  const clauses = ["organization = $1", "bucket = $2"];
  if (query.prefix !== "") {
    params.push(query.prefix);
    clauses.push(`key COLLATE "C" >= $${params.length}`);
    params.push(prefixEnd(query.prefix));
    clauses.push(`key COLLATE "C" < $${params.length}`);
  }
  if (query.after !== null) {
    params.push(query.after);
    clauses.push(`key COLLATE "C" > $${params.length}`);
  }
  params.push(query.limit);
  const rows = await db.unsafe<{ key: string; value: string }[]>(
    `SELECT key, value FROM next_store_rows WHERE ${clauses.join(" AND ")} ORDER BY key COLLATE "C" ASC LIMIT $${params.length}`,
    params as never[],
  );
  return rows;
}

// Dedicated stores have no in-place upgrade path. A distinct version also
// prevents an older, unfenced adapter from opening one as a regular Store.
const dedicatedSchemaVersion = -1;
const generationPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export async function postgresStore(sql: postgres.Sql): Promise<Store> {
  await initialize(sql);
  return transactions(sql);
}

/** An operator-only transition on a dedicated, single-primary database.
 * null may provision a fresh Store only. Matching a generation is a CAS
 * precondition, not authority to promote a database or replace a writer. */
export async function claimPostgresWriter(sql: postgres.Sql, expected: string | null) {
  if (expected !== null && !generationPattern.test(expected))
    throw new Error("Invalid writer generation");
  const generation = crypto.randomUUID();
  await initialize(sql, { expected, generation });
  return Object.freeze({ generation, store: transactions(sql, generation) });
}

/** For operator reconciliation after an uncertain transition. Never
 * recover a writer handle from an observed generation alone. */
export async function postgresWriterGeneration(sql: postgres.Sql): Promise<string> {
  const [row] = await sql<{ value: string }[]>`
    SELECT generation AS value FROM next_store_writer WHERE singleton = true`;
  if (!row || !generationPattern.test(row.value))
    throw new Error("Missing dedicated writer generation");
  return row.value;
}

async function initialize(
  sql: postgres.Sql,
  claim?: { expected: string | null; generation: string },
) {
  await sql.begin(async (tx) => {
    const db = tx as unknown as postgres.Sql;
    // This lock protects first-time bootstrap when several workers start at once.
    await db`SELECT pg_advisory_xact_lock(735291804)`;
    if (claim && claim.expected !== null) {
      // A rotation must never recreate missing tables or repair partial state.
      const moved = await db`UPDATE next_store_writer SET generation=${claim.generation}
        WHERE singleton=true AND generation=${claim.expected}
          AND EXISTS (SELECT 1 FROM next_store_schema WHERE singleton=true AND version=${dedicatedSchemaVersion})
        RETURNING generation`;
      if (moved.length !== 1) throw new Error("Writer generation changed");
      return;
    }
    if (claim) {
      const [layout] = await db<{ fresh: boolean }[]>`SELECT
        to_regclass('next_store_schema') IS NULL AND to_regclass('next_store_writer') IS NULL
        AND to_regclass('next_store_org_locks') IS NULL AND to_regclass('next_store_rows') IS NULL AS fresh`;
      if (!layout?.fresh) throw new Error("A fresh database is required for a dedicated writer");
    }
    await db`CREATE TABLE IF NOT EXISTS next_store_schema (singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton), version integer NOT NULL)`;
    await db`CREATE TABLE IF NOT EXISTS next_store_org_locks (organization text PRIMARY KEY)`;
    await db`CREATE TABLE IF NOT EXISTS next_store_rows (
      organization text NOT NULL,
      bucket text COLLATE "C" NOT NULL,
      key text COLLATE "C" NOT NULL,
      value text NOT NULL,
      PRIMARY KEY (organization, bucket, key)
    )`;
    const version = claim ? dedicatedSchemaVersion : schemaVersion;
    const created =
      await db`INSERT INTO next_store_schema (singleton, version) VALUES (true, ${version}) ON CONFLICT (singleton) DO NOTHING RETURNING version`;
    const versions = await db<
      { version: number }[]
    >`SELECT version FROM next_store_schema WHERE singleton = true`;
    if (versions[0]?.version !== version) {
      throw new Error(
        `unsupported PostgreSQL Store schema version: ${versions[0]?.version ?? "missing"}`,
      );
    }
    if (claim?.expected === null) {
      if (created.length !== 1)
        throw new Error("A fresh database is required for a dedicated writer");
      await db`CREATE TABLE next_store_writer (singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton), generation text COLLATE "C" NOT NULL)`;
      await db`INSERT INTO next_store_writer (generation) VALUES (${claim.generation})`;
    }
  });
}

function transactions(sql: postgres.Sql, generation?: string): Store {
  return {
    async transact<T>(organization: string, run: () => Transaction<T>): Promise<T> {
      return (await sql.begin(async (tx): Promise<T> => {
        const db = tx as unknown as postgres.Sql;
        await db`INSERT INTO next_store_org_locks (organization) VALUES (${organization}) ON CONFLICT (organization) DO NOTHING`;
        if (generation) {
          // Take both locks in the existing partition round trip. Shared
          // readers remain concurrent across partitions. A replacement
          // UPDATE must wait until all admitted transactions have ended.
          const allowed = await db`SELECT l.organization FROM next_store_org_locks AS l
            CROSS JOIN next_store_writer AS w
            WHERE l.organization=${organization} AND w.singleton=true AND w.generation=${generation}
            FOR SHARE OF w FOR UPDATE OF l`;
          if (allowed.length !== 1) throw new Error("Stale PostgreSQL writer");
        } else
          await db`SELECT organization FROM next_store_org_locks WHERE organization = ${organization} FOR UPDATE`;

        const iterator = run();
        let step = iterator.next();
        let rows: Row[] = [];
        while (!step.done) {
          rows = await execute(tx, organization, step.value as Query);
          step = iterator.next(rows);
        }
        return step.value as T;
      })) as T;
    },
  };
}
