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

export async function postgresStore(sql: postgres.Sql): Promise<Store> {
  await sql.begin(async (tx) => {
    const db = tx as unknown as postgres.Sql;
    // This lock protects first-time bootstrap when several workers start at once.
    await db`SELECT pg_advisory_xact_lock(735291804)`;
    await db`CREATE TABLE IF NOT EXISTS next_store_schema (singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton), version integer NOT NULL)`;
    await db`CREATE TABLE IF NOT EXISTS next_store_org_locks (organization text PRIMARY KEY)`;
    await db`CREATE TABLE IF NOT EXISTS next_store_rows (
      organization text NOT NULL,
      bucket text COLLATE "C" NOT NULL,
      key text COLLATE "C" NOT NULL,
      value text NOT NULL,
      PRIMARY KEY (organization, bucket, key)
    )`;
    await db`INSERT INTO next_store_schema (singleton, version) VALUES (true, ${schemaVersion}) ON CONFLICT (singleton) DO NOTHING`;
    const versions = await db<
      { version: number }[]
    >`SELECT version FROM next_store_schema WHERE singleton = true`;
    if (versions[0]?.version !== schemaVersion) {
      throw new Error(
        `unsupported PostgreSQL Store schema version: ${versions[0]?.version ?? "missing"}`,
      );
    }
  });

  return {
    async transact<T>(organization: string, run: () => Transaction<T>): Promise<T> {
      return (await sql.begin(async (tx): Promise<T> => {
        const db = tx as unknown as postgres.Sql;
        await db`INSERT INTO next_store_org_locks (organization) VALUES (${organization}) ON CONFLICT (organization) DO NOTHING`;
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
