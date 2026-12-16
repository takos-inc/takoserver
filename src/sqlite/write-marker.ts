import type { DatabaseSync } from "node:sqlite";

// Created lazily inside the first metered write. This is deliberately a
// single fixed-size token, not SQL, parameters, identities or billing data.
export const WRITE_MARKER = "_takos_write_receipt";
const schema =
  "CREATE TABLE _takos_write_receipt(slot INTEGER PRIMARY KEY CHECK(slot=1),event TEXT NOT NULL CHECK(length(event)=36)) WITHOUT ROWID";
const fail = () =>
  Object.assign(new Error("Invalid SQLite write marker"), { name: "backend_unavailable" });

export function readWriteMarker(db: DatabaseSync): string | null {
  const entries = db
    .prepare(
      "SELECT name, type, sql FROM sqlite_schema WHERE name=? COLLATE NOCASE OR tbl_name=? COLLATE NOCASE LIMIT 2",
    )
    .all(WRITE_MARKER, WRITE_MARKER);
  if (entries.length === 0) return null;
  if (
    entries.length !== 1 ||
    entries[0]?.type !== "table" ||
    entries[0].name !== WRITE_MARKER ||
    entries[0].sql !== schema
  )
    throw fail();
  const rows = db.prepare("SELECT slot,event FROM _takos_write_receipt LIMIT 2").all();
  const value = rows[0]?.event;
  if (
    rows.length !== 1 ||
    rows[0]?.slot !== 1 ||
    typeof value !== "string" ||
    !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value)
  )
    throw fail();
  return value;
}

export function advanceWriteMarker(db: DatabaseSync, previous: string | null, next: string): void {
  if (!db.isTransaction) throw fail();
  if (previous === null) {
    db.exec(schema);
    db.prepare("INSERT INTO _takos_write_receipt(slot,event) VALUES(1,?)").run(next);
  } else if (
    db
      .prepare("UPDATE _takos_write_receipt SET event=? WHERE slot=1 AND event=?")
      .run(next, previous).changes !== 1
  )
    throw fail();
}
