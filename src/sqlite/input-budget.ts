import { Buffer } from "node:buffer";
import type { CapturedStatement } from "./input.ts";

/** Payload capacity for the local execution queue, independent of SQL
 * validity, heap usage, stored pages, and the customer's usage metrics. */
export type SqliteInputBytes = Readonly<{
  node: number;
  organization: number;
  database: number;
}>;

function full(): never {
  throw Object.assign(new Error("SQLite input capacity exceeded"), { name: "backend_unavailable" });
}

// Measure the UTF-8 JSON array of captured { sql, params } statements. Count
// each scalar separately to avoid serializing an entire large transaction.
// Captured values have already passed the frozen Form's argument checks.
function bytesWithin(statements: readonly CapturedStatement[], available: number): number {
  let bytes = 2; // []
  let firstStatement = true;
  for (const statement of statements) {
    if (!firstStatement) bytes++;
    firstStatement = false;
    bytes +=
      '{"sql":'.length + Buffer.byteLength(JSON.stringify(statement.sql)) + ',"params":[]}'.length;
    if (bytes > available) full();
    let firstValue = true;
    for (const value of statement.params) {
      if (!firstValue) bytes++;
      firstValue = false;
      bytes += Buffer.byteLength(JSON.stringify(value));
      if (bytes > available) full();
    }
  }
  if (bytes > available) full();
  return bytes;
}

type Organization = { total: number; databases: Map<string, number> };

/** An operator shares one instance across all local targets in a Node
 * isolate. Counts include active calls until their promises settle. */
export class SqliteInputBudget {
  readonly #limits: SqliteInputBytes;
  readonly #organizations = new Map<string, Organization>();
  #total = 0;

  constructor(limits: SqliteInputBytes) {
    const { node, organization, database } = limits;
    if (
      ![node, organization, database].every(Number.isSafeInteger) ||
      database < 1 ||
      database > organization ||
      organization > node
    )
      throw new RangeError("Invalid SQLite input byte limits");
    this.#limits = { node, organization, database };
  }

  pending(organization: string, uid: string): SqliteInputBytes {
    const row = this.#organizations.get(organization);
    return {
      node: this.#total,
      organization: row?.total ?? 0,
      database: row?.databases.get(uid) ?? 0,
    };
  }

  async run<T>(
    organization: string,
    uid: string,
    statements: readonly CapturedStatement[],
    enqueue: () => Promise<T>,
  ): Promise<T> {
    const row = this.#organizations.get(organization) ?? {
      total: 0,
      databases: new Map<string, number>(),
    };
    const current = row.databases.get(uid) ?? 0;
    const headroom = Math.min(
      this.#limits.node - this.#total,
      this.#limits.organization - row.total,
      this.#limits.database - current,
    );
    const bytes = bytesWithin(statements, headroom);
    this.#total += bytes;
    row.total += bytes;
    row.databases.set(uid, current + bytes);
    this.#organizations.set(organization, row);
    try {
      return await enqueue();
    } finally {
      this.#total -= bytes;
      row.total -= bytes;
      const left = (row.databases.get(uid) ?? 0) - bytes;
      if (left === 0) row.databases.delete(uid);
      else row.databases.set(uid, left);
      if (row.total === 0) this.#organizations.delete(organization);
    }
  }
}
