import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { canonical, identifier } from "../core/json.ts";
import type { SqliteOperationMetrics } from "./native.ts";
import type { SqliteMeterStore } from "./meter.ts";
import type { SqliteRpoGuard } from "./rpo-guard.ts";

type Head = { token: string | null; pending: string | null; checksum: string | null };
type Intent = {
  uid: string;
  organization: string;
  generation: number;
  placementId: string;
  previous: string | null;
  eventId: string;
  at: number;
  metrics: SqliteOperationMetrics;
  guard: boolean;
};
type Placement = { generation: number; placement_id: string; pending_id: string | null };
type Options = {
  organization: string;
  journal: DatabaseSync;
  meter: SqliteMeterStore;
  guard: SqliteRpoGuard | null;
  placement(uid: string): Placement;
  inTransaction(apply: () => void): void;
  readMarker(uid: string): string | null;
};

const digest = (body: string) => createHash("sha256").update(body).digest("hex");
const token = (value: unknown) =>
  typeof value === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value);
function check(ok: unknown): asserts ok {
  if (!ok)
    throw Object.assign(new Error("Unresolved SQLite write receipt"), {
      name: "backend_unavailable",
    });
}

// The journal and the application database are independent SQLite files.
// The owner holds the exclusive organization lease. At most one outstanding
// write can exist for a UID. Never start another transaction on its behalf
// until the prior receipt is settled against the application's own marker.
export class SqliteWriteReceipts {
  readonly #options: Options;
  readonly #unresolved = new Set<string>();
  constructor(options: Options) {
    this.#options = options;
    const db = options.journal;
    db.exec(
      "CREATE TABLE IF NOT EXISTS meter_write_head(" +
        "uid TEXT PRIMARY KEY NOT NULL,token TEXT,pending TEXT,checksum TEXT," +
        "CHECK((pending IS NULL)=(checksum IS NULL)))",
    );
    for (const row of db
      .prepare(
        "SELECT uid FROM meter_write_head WHERE pending IS NOT NULL OR checksum IS NOT NULL " +
          "UNION ALL SELECT uid FROM meter_policy WHERE retired_at IS NULL AND " +
          "NOT EXISTS (SELECT 1 FROM meter_write_head WHERE meter_write_head.uid=meter_policy.uid)",
      )
      .all()) {
      check(identifier(row.uid));
      this.#unresolved.add(row.uid);
    }
  }

  // Initialization and recovery promotion must bind the starting marker
  // to the local UID in the same journal commit as the placement change.
  start(uid: string): void {
    const db = this.#options.journal;
    check(db.isTransaction);
    db.prepare("INSERT INTO meter_write_head(uid) VALUES(?)").run(uid);
  }
  inherit(uid: string, marker: string | null): void {
    const db = this.#options.journal;
    check(db.isTransaction && (marker === null || token(marker)));
    check(
      db
        .prepare(
          "UPDATE meter_write_head SET token=? WHERE uid=? AND token IS NULL AND pending IS NULL AND checksum IS NULL",
        )
        .run(marker, uid).changes === 1,
    );
  }

  #head(uid: string): Head {
    const row = this.#options.journal
      .prepare("SELECT token,pending,checksum FROM meter_write_head WHERE uid=?")
      .get(uid) as Head | undefined;
    check(
      row &&
        (row.token === null || token(row.token)) &&
        (row.pending === null) === (row.checksum === null),
    );
    return row;
  }
  verify(uid: string, current: string | null): void {
    const row = this.#head(uid);
    check(row.pending === null && row.token === current);
  }

  prepare(
    uid: string,
    at: number,
    previous: string | null,
    eventId: string,
    metrics: SqliteOperationMetrics,
  ): void {
    const { journal, placement, organization, guard, meter } = this.#options;
    check(
      !journal.isTransaction &&
        !this.#unresolved.has(uid) &&
        token(eventId) &&
        eventId !== previous,
    );
    this.verify(uid, previous);
    const assigned = placement(uid);
    check(assigned.pending_id === null && meter.hasPolicy(uid));
    meter.assertOpen(uid, at, metrics.storageBytes);
    const intent: Intent = {
      uid,
      organization,
      placementId: assigned.placement_id,
      generation: assigned.generation,
      previous,
      eventId,
      at,
      metrics,
      guard: guard !== null,
    };
    const pending = canonical(intent);
    // An autocommitted FULL-synchronous journal write precedes app COMMIT.
    // Mark as unresolved before the statement in case its acknowledgement is lost.
    this.#unresolved.add(uid);
    check(
      journal
        .prepare(
          "UPDATE meter_write_head SET pending=?,checksum=? WHERE uid=? AND token IS ? AND pending IS NULL AND checksum IS NULL",
        )
        .run(pending, digest(pending), uid, previous).changes === 1,
    );
  }

  // Called before allowing further work, including a meter close or a
  // snapshot. A successful native COMMIT may supply its exact marker.
  reconcile(uid: string, committed?: string): void {
    if (!this.#unresolved.has(uid)) {
      check(committed === undefined);
      return;
    }
    const { journal, organization, placement, meter, guard, readMarker, inTransaction } =
      this.#options;
    check(!journal.isTransaction);
    const head = this.#head(uid);
    if (head.pending === null) {
      // A failed prepare did not persist, or completion lost its ACK.
      check(committed === undefined && readMarker(uid) === head.token);
      this.#unresolved.delete(uid);
      return;
    }
    check(typeof head.pending === "string" && digest(head.pending) === head.checksum);
    const intent = JSON.parse(head.pending) as Intent;
    const assigned = placement(uid);
    check(
      intent.uid === uid &&
        intent.organization === organization &&
        intent.previous === head.token &&
        assigned.pending_id === null &&
        intent.generation === assigned.generation &&
        intent.placementId === assigned.placement_id &&
        token(intent.eventId) &&
        intent.eventId !== head.token &&
        meter.hasPolicy(uid) &&
        typeof intent.guard === "boolean" &&
        intent.metrics?.storageBytes !== undefined &&
        (intent.metrics.kind === "migration" || intent.metrics.rowsWritten > 0),
    );
    const actual = committed ?? readMarker(uid);
    check(actual === intent.eventId || (committed === undefined && actual === head.token));
    inTransaction(() => {
      if (actual === intent.eventId) {
        if (intent.guard) {
          check(guard);
          guard.recordWrite(uid, intent.at);
        }
        meter.recordOperation(uid, intent.at, { ...intent.metrics, eventId: intent.eventId });
      }
      check(
        journal
          .prepare(
            "UPDATE meter_write_head SET token=?,pending=NULL,checksum=NULL WHERE uid=? AND token IS ? AND checksum=?",
          )
          .run(actual, uid, head.token, head.checksum).changes === 1,
      );
    });
    this.#unresolved.delete(uid);
  }

  unresolved(uid: string): boolean {
    return this.#unresolved.has(uid);
  }
}
