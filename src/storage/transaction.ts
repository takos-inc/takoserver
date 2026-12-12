// A transaction may request indexed local reads and writes only. No network or clock.
export type Row = { key: string; value: string };
export type Query =
  | { op: "get"; bucket: string; key: string }
  | { op: "remove"; bucket: string; key: string }
  | { op: "put"; bucket: string; key: string; value: string }
  | { op: "scan"; bucket: string; prefix: string; after: string | null; limit: number };
export type Transaction<T> = Generator<Query, T, Row[]>;
export interface Store {
  transact<T>(organization: string, run: () => Transaction<T>): Promise<T>;
}

export function* get<T>(bucket: string, key: string): Transaction<T | null> {
  const [row] = yield { op: "get", bucket, key };
  return row ? (JSON.parse(row.value) as T) : null;
}
export function* put(bucket: string, key: string, value: unknown): Transaction<void> {
  const text = JSON.stringify(value);
  if (text === undefined) throw new TypeError("Missing document");
  yield { op: "put", bucket, key, value: text };
}
export function* remove(bucket: string, key: string): Transaction<void> {
  yield { op: "remove", bucket, key };
}
export function* scan<T>(
  bucket: string,
  prefix: string,
  after: string | null,
  limit: number,
): Transaction<{ key: string; value: T }[]> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 256) throw new RangeError("Page size");
  const rows = yield { op: "scan", bucket, prefix, after, limit };
  return rows.map(({ key, value }) => ({ key, value: JSON.parse(value) as T }));
}
