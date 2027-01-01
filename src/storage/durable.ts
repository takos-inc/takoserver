import { Problem } from "../core/problem.ts";
import type { Query, Row, Store, Transaction } from "./transaction.ts";

const MAX_SCAN_LIMIT = 500;
/** A Durable Object row holds at most 2 MB, with its key and its bucket. */
const MAX_VALUE_BYTES = 1_990_000;

/** A Store backed by the SQLite database owned by one named Durable Object. */
export function durableStore(ctx: DurableObjectState): Store {
  ctx.storage.transactionSync(() => {
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS host_store (
        bucket TEXT NOT NULL COLLATE BINARY,
        key TEXT NOT NULL COLLATE BINARY,
        value TEXT NOT NULL,
        PRIMARY KEY (bucket, key)
      ) WITHOUT ROWID
    `);
  });

  return {
    async transact<T>(organization: string, run: () => Transaction<T>): Promise<T> {
      if (!organization || ctx.id.name !== organization) {
        throw new Error("Durable Object organization mismatch");
      }

      return ctx.storage.transactionSync(() => {
        const transaction = run();
        let input: Row[] = [];
        while (true) {
          const step = transaction.next(input);
          if (step.done) return step.value;
          input = applyQuery(ctx, step.value);
        }
      });
    },
  };
}

function applyQuery(ctx: DurableObjectState, query: Query): Row[] {
  validateBucket(query.bucket);
  if (query.op !== "scan") validateKey(query.key);

  switch (query.op) {
    case "get":
      return ctx.storage.sql
        .exec<Row>(
          "SELECT key, value FROM host_store WHERE bucket = ? AND key = ? COLLATE BINARY",
          query.bucket,
          query.key,
        )
        .toArray();
    case "put":
      if (
        query.value.length * 3 > MAX_VALUE_BYTES &&
        new TextEncoder().encode(query.value).byteLength > MAX_VALUE_BYTES
      )
        throw new Problem(413, "content-too-large");
      ctx.storage.sql.exec(
        `INSERT INTO host_store (bucket, key, value) VALUES (?, ?, ?)
         ON CONFLICT(bucket, key) DO UPDATE SET value = excluded.value`,
        query.bucket,
        query.key,
        query.value,
      );
      return [];
    case "remove":
      ctx.storage.sql.exec(
        "DELETE FROM host_store WHERE bucket = ? AND key = ?",
        query.bucket,
        query.key,
      );
      return [];
    case "scan": {
      validatePrefix(query.prefix);
      if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > MAX_SCAN_LIMIT) {
        throw new RangeError(`scan limit must be between 1 and ${MAX_SCAN_LIMIT}`);
      }
      if (query.after !== null) validateKey(query.after);

      // Visible ASCII keys sort before DEL (0x7f), so this exclusive upper bound
      // selects a prefix without LIKE wildcard semantics or reading other keys.
      const predicates = ["bucket = ?", "key >= ? COLLATE BINARY", "key < ? COLLATE BINARY"];
      const params: (string | number)[] = [query.bucket, query.prefix, `${query.prefix}\x7f`];
      if (query.after !== null) {
        predicates.push("key > ? COLLATE BINARY");
        params.push(query.after);
      }
      params.push(query.limit);
      return ctx.storage.sql
        .exec<Row>(
          `SELECT key, value FROM host_store WHERE ${predicates.join(" AND ")} ORDER BY key COLLATE BINARY ASC LIMIT ?`,
          ...params,
        )
        .toArray();
    }
  }
}

function validateBucket(bucket: string): void {
  if (!isVisibleAscii(bucket)) throw new TypeError("bucket must contain visible ASCII characters");
}

function validateKey(key: string): void {
  if (!isVisibleAscii(key)) throw new TypeError("key must contain visible ASCII characters");
}

function validatePrefix(prefix: string): void {
  if (prefix !== "" && !isVisibleAscii(prefix)) {
    throw new TypeError("prefix must contain visible ASCII characters");
  }
}

function isVisibleAscii(value: string): boolean {
  return value.length > 0 && /^[\x21-\x7e]+$/.test(value);
}
