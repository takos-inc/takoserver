import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readdirSync, rmdirSync } from "node:fs";
import { present, unlink, sync } from "./files.ts";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { canonical, type Document, identifier } from "../core/json.ts";
import type { Evidence, Job, Observation, Resource, Target } from "../core/model.ts";
import { localSqliteAdmission } from "./admission.ts";
import {
  SQLITE_MIGRATION_APPLICATION_FORM as APPLICATION,
  SQLITE_DATABASE_FORM as DATABASE,
  SQLITE_MIGRATION_SET_FORM as SET,
  sqliteForms,
} from "./forms.ts";
import { captureStatement, captureTransaction } from "./input.ts";
import { ValidatedMigrationSet } from "./migration-set.ts";
import { NativeSqliteDatabase, type NativeSqliteOptions } from "./native.ts";
import {
  type RecoveryEvidence,
  type RecoveryExpectation,
  type RecoveryPlan,
  type RecoveryAccess,
  prepareRecovery,
  stageRecovery,
  confirmRecovery,
} from "./recovery.ts";
import { type RelocationReceipt, relocateSqlite } from "./relocation.ts";

export type LocalSqliteOptions = {
  root: string;
  organization: string;
  // The operator must authorize the exact immutable artifact for this owner.
  resolveSet: (organization: string, uid: string, sha256: string) => ValidatedMigrationSet | null;
  now?: () => number;
  busyTimeoutMs?: number;
  maxPageCount?: number;
};
export type SqliteBinding = Pick<NativeSqliteDatabase, "execute" | "query" | "transaction">;
// Per target, separate from the active request connection.
const MAX_WAL_KEEPERS = 16;
const WAL_IDLE_MS = 30_000;
type Attempt = { request: string; result: string | null; baseline: number | null };
type Origin = {
  form: string;
  spec: string;
  generation: number;
  state: "reserved" | "live" | "retired";
};
type Placement = {
  uid: string;
  owner: string;
  placement_id: string;
  generation: number;
  pending_id: string | null;
  pending_from: number | null;
};
type PlacementHistory = {
  source_id: string;
  destination_id: string;
  from_generation: number;
  receipt: string;
};
type Failure = Extract<Evidence, { status: "failed" }>;
const failed = (code: Failure["code"], effect: Failure["effect"] = "none"): Failure => ({
  status: "failed",
  fenced: true,
  effect,
  code,
});
function refs(spec: Document) {
  return {
    databaseUid: (spec.database as Document).resourceUid as string,
    migrationSetUid: (spec.migrationSet as Document).resourceUid as string,
  };
}
function digest(spec: Document) {
  return (spec.artifact as Document).sha256 as string;
}
// One process owns this private directory until close(). Each intent check,
// SQLite change and receipt runs synchronously, with no interleaving idle sweep.
// The OS releases the separate exclusive lease on process death.
export class LocalSqliteTarget implements Target {
  readonly #options: LocalSqliteOptions;
  readonly #root: string;
  readonly #lease: DatabaseSync;
  readonly #journal: DatabaseSync;
  // Keep the WAL open for a bounded hot set. These connections never
  // execute application SQL, including reads. Each call still gets its
  // own session, authorizer, transaction, and placement fence check.
  readonly #keepers = new Map<string, { db: NativeSqliteDatabase; usedAt: number }>();
  #trim: ReturnType<typeof setTimeout> | undefined;
  #closed = false;

  constructor(options: LocalSqliteOptions) {
    if (!identifier(options.organization) || !options.root)
      throw new TypeError("Invalid SQLite placement");
    this.#options = { ...options };
    this.#root = join(
      options.root,
      createHash("sha256").update(options.organization).digest("hex"),
    );
    mkdirSync(this.#root, { recursive: true, mode: 0o700 });
    this.#lease = new DatabaseSync(join(this.#root, "lease.sqlite"));
    try {
      this.#lease.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE");
      this.#journal = new DatabaseSync(join(this.#root, "journal.sqlite"));
      try {
        this.#journal.exec("PRAGMA synchronous=FULL; PRAGMA busy_timeout=0");
        this.#tx(() => {
          const existing = this.#journal
            .prepare(
              "SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('placement','placement_history')",
            )
            .all();
          if (existing.length === 1) throw new Error("Incomplete SQLite placement journal");
          this.#journal.exec(
            "CREATE TABLE IF NOT EXISTS origin(uid TEXT PRIMARY KEY,form TEXT NOT NULL,spec TEXT NOT NULL,generation INTEGER NOT NULL,state TEXT NOT NULL);" +
              "CREATE TABLE IF NOT EXISTS attempt(op TEXT PRIMARY KEY, uid TEXT NOT NULL,request TEXT NOT NULL, result TEXT,baseline INTEGER);" +
              "CREATE UNIQUE INDEX IF NOT EXISTS pending ON attempt(uid) WHERE result IS NULL;" +
              "CREATE TABLE IF NOT EXISTS placement(uid TEXT PRIMARY KEY,owner TEXT NOT NULL,placement_id TEXT NOT NULL,generation INTEGER NOT NULL,pending_id TEXT,pending_from INTEGER);" +
              "CREATE TABLE IF NOT EXISTS placement_history(uid TEXT NOT NULL,source_id TEXT NOT NULL,destination_id TEXT NOT NULL,from_generation INTEGER NOT NULL,receipt TEXT NOT NULL,PRIMARY KEY(uid,from_generation));" +
              "CREATE UNIQUE INDEX IF NOT EXISTS placement_destination ON placement_history(uid,destination_id);" +
              "CREATE TABLE IF NOT EXISTS recovery_use(uid TEXT PRIMARY KEY,used INTEGER NOT NULL);" +
              "CREATE TABLE IF NOT EXISTS recovery_source(uid TEXT PRIMARY KEY,plan TEXT NOT NULL,sha256 TEXT,entries TEXT);" +
              "CREATE TABLE IF NOT EXISTS recovery_destination(uid TEXT PRIMARY KEY,evidence TEXT NOT NULL,state TEXT NOT NULL)",
          );
          // Existing journals cannot prove that a binding was never issued.
          this.#journal
            .prepare(
              "INSERT OR IGNORE INTO recovery_use(uid,used) SELECT uid,1 FROM origin WHERE form=? AND state='live'",
            )
            .run(DATABASE);

          // Only a pre-placement journal may adopt confirmed original files.
          // A missing row after that upgrade needs operator reconciliation.
          if (existing.length !== 0) return;
          const older = this.#journal
            .prepare("SELECT uid FROM origin WHERE form=? AND state='live'")
            .all(DATABASE) as { uid: string }[];
          for (const { uid } of older) {
            const path = NativeSqliteDatabase.path(this.#root, uid);
            if (!present(path) || present(`${path}.fence`) || present(`${path}.relocation-receipt`))
              continue;
            this.#journal
              .prepare("INSERT INTO placement(uid,owner,placement_id,generation) VALUES(?,?,?,1)")
              .run(uid, options.organization, "initial");
          }
        });
      } catch (error) {
        this.#journal.close();
        throw error;
      }
    } catch (error) {
      this.#lease.close();
      throw error;
    }
  }
  close() {
    if (!this.#closed || this.#keepers.size) {
      this.#closed = true;
      clearTimeout(this.#trim);
      this.#trim = undefined;
      const failures: unknown[] = [];
      for (const uid of this.#keepers.keys()) {
        try {
          this.#release(uid);
        } catch (error) {
          failures.push(error);
        }
      }
      // Deny new work and retain the lease until every connection has
      // closed. A repeated close can retry the remaining connections.
      if (failures.length) throw new AggregateError(failures, "Failed to close SQLite connections");
      try {
        this.#journal.close();
      } finally {
        this.#lease.close();
      }
    }
  }
  #release(uid: string) {
    const keeper = this.#keepers.get(uid);
    if (keeper) {
      keeper.db.close();
      this.#keepers.delete(uid);
      if (!this.#keepers.size) {
        clearTimeout(this.#trim);
        this.#trim = undefined;
      }
    }
  }
  #scheduleTrim() {
    if (this.#trim || this.#closed || !this.#keepers.size) return;
    this.#trim = setTimeout(() => {
      this.#trim = undefined;
      const cutoff = (this.#options.now ?? Date.now)() - WAL_IDLE_MS;
      for (const [uid, entry] of this.#keepers) {
        if (entry.usedAt > cutoff) continue;
        try {
          this.#release(uid);
        } catch {
          // Keep the slot and retry next sweep. A persistent close error
          // is also reported synchronously on DELETE or shutdown.
        }
      }
      this.#scheduleTrim();
    }, WAL_IDLE_MS);
    this.#trim.unref();
  }
  #nativeOptions(): NativeSqliteOptions {
    return {
      ...(this.#options.busyTimeoutMs !== undefined
        ? { busyTimeoutMs: this.#options.busyTimeoutMs }
        : {}),
      ...(this.#options.maxPageCount !== undefined
        ? { maxPageCount: this.#options.maxPageCount }
        : {}),
    };
  }
  #keepWalOpen(uid: string) {
    const now = (this.#options.now ?? Date.now)();
    const current = this.#keepers.get(uid);
    if (current) {
      current.usedAt = now;
      return;
    }
    // A miss never forces a checkpoint on a different UID.
    if (this.#keepers.size >= MAX_WAL_KEEPERS) return;
    const root = this.#activeRoot(uid);
    if (present(`${NativeSqliteDatabase.path(root, uid)}.fence`)) return;
    this.#keepers.set(uid, {
      db: NativeSqliteDatabase.open(root, uid, this.#nativeOptions()),
      usedAt: now,
    });
    this.#scheduleTrim();
  }
  #check(org: string) {
    if (this.#closed || org !== this.#options.organization)
      throw new Error("Invalid SQLite placement");
  }
  #tx<T>(fn: () => T): T {
    this.#journal.exec("BEGIN IMMEDIATE");
    try {
      const value = fn();
      this.#journal.exec("COMMIT");
      return value;
    } catch (error) {
      if (this.#journal.isTransaction) this.#journal.exec("ROLLBACK");
      throw error;
    }
  }
  #origin(uid: string) {
    return this.#journal.prepare("SELECT * FROM origin WHERE uid=?").get(uid) as Origin | undefined;
  }
  #directory(id: string) {
    return id === "initial"
      ? this.#root
      : join(this.#root, "placements", createHash("sha256").update(id).digest("hex"));
  }
  #placement(uid: string): Placement {
    const value = this.#journal.prepare("SELECT * FROM placement WHERE uid=?").get(uid) as
      | Placement
      | undefined;
    if (!value || value.owner !== this.#options.organization)
      throw new Error("Unknown SQLite placement");
    return value;
  }
  #activeRoot(uid: string) {
    const placement = this.#placement(uid);
    if (placement.pending_id !== null) throw new Error("Unresolved SQLite relocation");
    return this.#directory(placement.placement_id);
  }
  /** Local administrative read; no path or selector is exposed to a guest binding. */
  placement(organization: string, uid: string): { placementId: string; generation: number } {
    this.#check(organization);
    this.#live(uid, DATABASE);
    const row = this.#placement(uid);
    if (row.pending_id !== null) throw new Error("Unresolved SQLite relocation");
    return { placementId: row.placement_id, generation: row.generation };
  }
  /** Move a managed UID within this operator's private organization directory. */
  relocate(
    organization: string,
    uid: string,
    placementId: string,
    expectedGeneration: number,
  ): RelocationReceipt {
    this.#check(organization);
    this.#live(uid, DATABASE);
    if (
      !identifier(placementId) ||
      placementId === "initial" ||
      !Number.isSafeInteger(expectedGeneration) ||
      expectedGeneration < 1 ||
      expectedGeneration >= Number.MAX_SAFE_INTEGER
    )
      throw new TypeError("Invalid SQLite relocation");
    const history = this.#journal
      .prepare("SELECT * FROM placement_history WHERE uid=? AND from_generation=?")
      .get(uid, expectedGeneration) as PlacementHistory | undefined;
    if (history) {
      if (history.destination_id !== placementId) throw new Error("Conflicting SQLite relocation");
      return JSON.parse(history.receipt) as RelocationReceipt;
    }
    let placement = this.#placement(uid);
    if (
      placement.generation !== expectedGeneration ||
      placement.placement_id === placementId ||
      (placement.pending_id !== null &&
        (placement.pending_id !== placementId || placement.pending_from !== expectedGeneration)) ||
      this.#journal
        .prepare("SELECT 1 FROM placement_history WHERE uid=? AND destination_id=?")
        .get(uid, placementId)
    )
      throw new Error("Conflicting SQLite relocation");
    const source = this.#directory(placement.placement_id);
    const destination = this.#directory(placementId);
    const sourceFile = NativeSqliteDatabase.path(source, uid);
    const destinationFile = NativeSqliteDatabase.path(destination, uid);
    if (!present(sourceFile)) throw new Error("Active SQLite database is absent");
    if (placement.pending_id === null) {
      if (
        present(destinationFile) ||
        present(`${destinationFile}.fence`) ||
        present(`${destinationFile}.relocation-receipt`)
      )
        throw new Error("Destination contains unmanaged SQLite data");
      // An unresolved management operation may have partially changed the
      // database. Resolve it before taking the frozen snapshot.
      this.#assertNoUnresolved(uid);
      this.#tx(() =>
        this.#journal
          .prepare(
            "UPDATE placement SET pending_id=?,pending_from=? WHERE uid=? AND pending_id IS NULL",
          )
          .run(placementId, expectedGeneration, uid),
      );
      placement = this.#placement(uid);
    }
    // A pending intent fences all binding dispatch. Release the WAL keeper
    // before the native exclusive source fence and consistent snapshot.
    this.#release(uid);
    const receipt = relocateSqlite(source, destination, uid, expectedGeneration + 1);
    this.#tx(() => {
      const changed = this.#journal
        .prepare(
          "UPDATE placement SET placement_id=?,generation=?,pending_id=NULL,pending_from=NULL WHERE uid=? AND generation=? AND pending_id=? AND pending_from=?",
        )
        .run(
          placementId,
          expectedGeneration + 1,
          uid,
          expectedGeneration,
          placementId,
          expectedGeneration,
        );
      if (changed.changes !== 1) throw new Error("Stale SQLite relocation");
      this.#journal
        .prepare(
          "INSERT INTO placement_history(uid,source_id,destination_id,from_generation,receipt) VALUES(?,?,?,?,?)",
        )
        .run(uid, placement.placement_id, placementId, expectedGeneration, JSON.stringify(receipt));
    });
    return receipt;
  }

  // Bind the recovery protocol to this live owner and its existing local
  // journal. The guest binding and the public Form never expose these calls.
  #recovery(organization: string, uid: string): RecoveryAccess {
    this.#check(organization);
    this.#live(uid, DATABASE);
    return {
      root: this.#root,
      journal: this.#journal,
      placement: (id) => this.#placement(id),
      directory: (id) => this.#directory(id),
      release: (id) => this.#release(id),
      transaction: (run) => this.#tx(run),
      assertIdle: (id) => this.#assertNoUnresolved(id),
      assertUnapplied: (id) => {
        const applications = this.#journal
          .prepare("SELECT spec FROM origin WHERE form=?")
          .all(APPLICATION) as { spec: string }[];
        if (applications.some(({ spec }) => refs(JSON.parse(spec) as Document).databaseUid === id))
          throw new Error("Destination has application history");
      },
    };
  }
  prepareRecovery(plan: RecoveryPlan) {
    return prepareRecovery(this.#recovery(plan.source.organization, plan.source.uid), plan);
  }
  stageRecovery(
    organization: string,
    uid: string,
    evidence: RecoveryEvidence,
    expected: RecoveryExpectation,
  ) {
    return stageRecovery(this.#recovery(organization, uid), organization, uid, evidence, expected);
  }
  confirmRecovery(organization: string, uid: string, expected: RecoveryExpectation) {
    return confirmRecovery(this.#recovery(organization, uid), organization, uid, expected);
  }
  #assertNoUnresolved(uid: string) {
    const unresolved = this.#journal
      .prepare("SELECT uid,request FROM attempt WHERE result IS NULL")
      .all() as { uid: string; request: string }[];
    if (
      unresolved.some((row) => {
        if (row.uid === uid) return true;
        const job = JSON.parse(row.request) as Job;
        return job.form === APPLICATION && refs(job.spec).databaseUid === uid;
      })
    )
      throw new Error("Unresolved SQLite operation");
  }
  #live(uid: string, form: string) {
    const value = this.#origin(uid);
    if (!value || value.form !== form || value.state !== "live")
      throw new Error("Unconfirmed SQLite resource");
    return value;
  }
  #at(observed: Document): Observation {
    return {
      observed,
      output: {},
      observedAt: new Date((this.#options.now ?? Date.now)()).toISOString(),
    };
  }
  #db(uid: string) {
    this.#live(uid, DATABASE);
    return NativeSqliteDatabase.open(this.#activeRoot(uid), uid, this.#nativeOptions());
  }
  #set(uid: string) {
    const origin = this.#live(uid, SET);
    return ValidatedMigrationSet.load(this.#root, uid, digest(JSON.parse(origin.spec)));
  }
  #observe(form: string, uid: string, spec: Document): Document {
    if (form === DATABASE) {
      const root = this.#origin(uid)?.state === "reserved" ? this.#root : this.#activeRoot(uid);
      if (!present(NativeSqliteDatabase.path(root, uid))) return { databaseExists: false };
      const db = NativeSqliteDatabase.open(root, uid, this.#nativeOptions());
      try {
        db.migrationEntries();
        return { databaseExists: true };
      } finally {
        db.close();
      }
    }
    if (form === SET) {
      if (!present(ValidatedMigrationSet.storagePath(this.#root, uid))) return {};
      return ValidatedMigrationSet.load(this.#root, uid, digest(spec)).metadata();
    }
    const ids = refs(spec);
    const targetEntries = this.#set(ids.migrationSetUid).entries;
    const db = this.#db(ids.databaseUid);
    try {
      const appliedEntries = db
        .migrationEntries()
        .map(({ path, hash }) => ({ path, sha256: hash }));
      return {
        ...ids,
        appliedEntries,
        targetEntries,
        ready: canonical(appliedEntries) === canonical(targetEntries),
      };
    } finally {
      db.close();
    }
  }
  async observe(org: string, resource: Resource): Promise<Observation> {
    this.#check(org);
    const origin = this.#origin(resource.uid);
    if (
      !origin ||
      origin.state === "retired" ||
      origin.form !== resource.form ||
      origin.spec !== canonical(resource.spec)
    )
      throw new Error("Unknown SQLite resource");
    return this.#at(this.#observe(origin.form, resource.uid, resource.spec));
  }
  #begin(job: Job, start: boolean): Attempt {
    const { operationId: op, resourceUid: uid, form, spec, generation, action } = job;
    const request = canonical(job);
    const row = this.#journal.prepare("SELECT * FROM attempt WHERE op=?").get(op) as
      | Attempt
      | undefined;
    if (row) {
      if (row.request !== request) throw new Error("Conflicting SQLite receipt");
      if (row.result !== null) return row;
    }
    const databaseUid =
      form === APPLICATION ? refs(spec).databaseUid : form === DATABASE ? uid : null;
    if (databaseUid) {
      const placement = this.#journal
        .prepare("SELECT pending_id FROM placement WHERE uid=?")
        .get(databaseUid) as { pending_id: string | null } | undefined;
      if (placement?.pending_id) {
        const deletingFrozenSource =
          action === "delete" &&
          this.#journal.prepare("SELECT 1 FROM recovery_source WHERE uid=?").get(databaseUid);
        if (!deletingFrozenSource) throw new Error("Unresolved SQLite relocation");
      }
    }
    if (row) return row;
    const previous = this.#origin(uid);
    if (
      previous &&
      (previous.form !== form ||
        previous.spec !== canonical(spec) ||
        previous.state === "retired" ||
        generation <= previous.generation ||
        action === "create")
    )
      throw new Error("Invalid SQLite generation");
    const validator = sqliteForms.find((f) => f.form === form);
    if (
      !validator ||
      !identifier(uid) ||
      !identifier(op) ||
      !Number.isSafeInteger(generation) ||
      generation < 1 ||
      (action === "create" && generation !== 1) ||
      !["create", "update", "delete"].includes(action)
    )
      throw new Error("Invalid SQLite job");
    validator.validate(spec, [], null);
    if (this.#journal.prepare("SELECT op FROM attempt WHERE uid=? AND result IS NULL").get(uid))
      throw new Error("Unresolved SQLite intent");
    // Never adopt a file without a matching durable reservation, even on delete.
    const foreign =
      !previous &&
      ((form === DATABASE &&
        (present(NativeSqliteDatabase.path(this.#root, uid)) ||
          present(`${NativeSqliteDatabase.path(this.#root, uid)}.fence`) ||
          present(`${NativeSqliteDatabase.path(this.#root, uid)}.relocation-receipt`) ||
          this.#journal.prepare("SELECT 1 FROM placement WHERE uid=?").get(uid) !== undefined ||
          this.#journal.prepare("SELECT 1 FROM placement_history WHERE uid=?").get(uid) !==
            undefined)) ||
        (form === SET && present(ValidatedMigrationSet.storagePath(this.#root, uid))));
    const result =
      !start || foreign || (!previous && action === "update" && form === DATABASE)
        ? JSON.stringify(failed("backend_unavailable"))
        : null;
    this.#tx(() => {
      this.#journal
        .prepare("INSERT INTO attempt(op,uid,request,result) VALUES(?,?,?,?)")
        .run(op, uid, request, result);
      if (!foreign)
        this.#journal
          .prepare(
            "INSERT INTO origin(uid,form,spec,generation,state) VALUES(?,?,?,?,'reserved') ON CONFLICT(uid) DO UPDATE SET generation=excluded.generation",
          )
          .run(uid, form, canonical(spec), generation);
    });
    return { request, result, baseline: null };
  }
  #finish(job: Job, evidence: Evidence) {
    return this.#tx(() => {
      if (evidence.status === "succeeded") {
        const initial =
          job.form === DATABASE &&
          job.action !== "delete" &&
          this.#origin(job.resourceUid)?.state === "reserved";
        this.#journal
          .prepare("UPDATE origin SET state=? WHERE uid=?")
          .run(job.action === "delete" ? "retired" : "live", job.resourceUid);
        if (initial)
          this.#journal
            .prepare("INSERT INTO placement(uid,owner,placement_id,generation) VALUES(?,?,?,1)")
            .run(job.resourceUid, this.#options.organization, "initial");
        if (initial)
          this.#journal
            .prepare("INSERT INTO recovery_use(uid,used) VALUES(?,0)")
            .run(job.resourceUid);
      }
      const result = this.#journal
        .prepare("UPDATE attempt SET result=? WHERE op=? AND result IS NULL")
        .run(JSON.stringify(evidence), job.operationId);
      if (result.changes !== 1) throw new Error("Stale SQLite receipt");
      return evidence;
    });
  }
  #createDatabase(uid: string) {
    // Publish only a fully initialized, synced image. A crash before the
    // no-replace link leaves only the private construction file.
    const path = NativeSqliteDatabase.path(this.#root, uid);
    const staging = join(this.#root, "construct");
    const tmp = NativeSqliteDatabase.path(staging, uid);
    unlink(`${tmp}-journal`);
    unlink(tmp);
    if (!present(path)) {
      NativeSqliteDatabase.create(staging, uid, this.#nativeOptions()).close();
      sync(tmp);
      linkSync(tmp, path);
      unlink(tmp);
    }
    sync(this.#root);
  }
  #migrate(job: Job, row: Attempt, stop = false): Evidence {
    const ids = refs(job.spec);
    let db: NativeSqliteDatabase;
    try {
      db = this.#db(ids.databaseUid);
    } catch {
      // Before the baseline was saved no file could have been executed.
      return row.baseline === null ? failed("backend_unavailable") : { status: "unknown" };
    }
    try {
      const entries = db.migrationEntries().map(({ path, hash }) => ({ path, sha256: hash }));
      const baseline = row.baseline ?? entries.length;
      if (entries.length < baseline) return { status: "unknown" };
      const effect = entries.length > baseline ? "partial" : "none";
      let set: ValidatedMigrationSet;
      try {
        set = this.#set(ids.migrationSetUid);
      } catch (error) {
        return failed(
          error instanceof Error && error.name === "artifact_invalid"
            ? "artifact_invalid"
            : "backend_unavailable",
          effect,
        );
      }
      if (stop) {
        // A timeout can reconcile a completed commit but must never start
        // another migration file. Never unlock on an unreadable ledger.
        if (canonical(entries) === canonical(set.entries))
          return {
            status: "succeeded",
            observation: this.#at({
              ...ids,
              appliedEntries: entries,
              targetEntries: set.entries,
              ready: true,
            }),
          };
        return failed("backend_unavailable", effect);
      }
      if (row.baseline === null)
        this.#journal
          .prepare("UPDATE attempt SET baseline=? WHERE op=?")
          .run(baseline, job.operationId);
      try {
        const value = db.applyMigrationSet(set);
        return { status: "succeeded", observation: this.#at({ ...ids, ...value }) };
      } catch (error) {
        const code = error instanceof Error ? error.name : "";
        if (
          code !== "migration_history_conflict" &&
          code !== "migration_sql_error" &&
          code !== "database_busy"
        )
          throw error;
        return failed(code, db.migrationEntries().length > baseline ? "partial" : "none");
      }
    } finally {
      db.close();
    }
  }
  #removeEmptyDir(path: string) {
    try {
      rmdirSync(path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTEMPTY") throw error;
    }
  }
  #cleanupDatabaseFiles(uid: string) {
    this.#release(uid);
    const dirs = new Set<string>([this.#root]);
    const placement = this.#journal
      .prepare("SELECT owner,placement_id,pending_id FROM placement WHERE uid=?")
      .get(uid) as { owner: string; placement_id: string; pending_id: string | null } | undefined;
    if (placement) {
      if (placement.owner !== this.#options.organization)
        throw new Error("Unknown SQLite placement");
      dirs.add(this.#directory(placement.placement_id));
      if (placement.pending_id && !placement.pending_id.startsWith("recovery:"))
        dirs.add(this.#directory(placement.pending_id));
    }
    const history = this.#journal
      .prepare("SELECT source_id,destination_id FROM placement_history WHERE uid=?")
      .all(uid) as { source_id: string; destination_id: string }[];
    for (const entry of history) {
      dirs.add(this.#directory(entry.source_id));
      dirs.add(this.#directory(entry.destination_id));
    }
    const recovery = this.#journal
      .prepare("SELECT evidence FROM recovery_destination WHERE uid=?")
      .get(uid) as { evidence: string } | undefined;
    if (recovery) {
      const parsed = JSON.parse(recovery.evidence) as RecoveryExpectation;
      if (parsed?.plan?.destination?.placementId)
        dirs.add(this.#directory(parsed.plan.destination.placementId));
    }

    const base = basename(NativeSqliteDatabase.path(this.#root, uid));
    const fence = `${base}.fence`;
    const cleanDir = (dir: string) => {
      if (!existsSync(dir)) return;
      for (const entry of readdirSync(dir)) {
        // Keep .fence tombstones intact so any open handle or checkFence() stays fenced closed.
        if (entry === fence) continue;
        if (
          entry === base ||
          entry === `${base}-journal` ||
          entry === `${base}-shm` ||
          entry === `${base}-wal` ||
          entry.startsWith(`${base}.`)
        )
          unlink(join(dir, entry));
      }
      sync(dir);
    };

    const construct = join(this.#root, "construct");
    cleanDir(construct);
    this.#removeEmptyDir(construct);

    for (const dir of dirs) cleanDir(dir);
    for (const dir of dirs) {
      if (dir !== this.#root) this.#removeEmptyDir(dir);
    }
    this.#removeEmptyDir(join(this.#root, "placements"));
  }
  #apply(job: Job, row: Attempt): Evidence {
    const { resourceUid: uid, form, action, spec } = job;
    if (action === "delete") {
      if (form === DATABASE) this.#cleanupDatabaseFiles(uid);
      if (form === SET) unlink(ValidatedMigrationSet.storagePath(this.#root, uid));
      sync(this.#root);
      return { status: "succeeded", observation: this.#at({}) };
    }
    if (form === APPLICATION) return this.#migrate(job, row);
    if (form === DATABASE) {
      if (this.#origin(uid)?.state === "reserved") this.#createDatabase(uid);
      const root = this.#origin(uid)?.state === "reserved" ? this.#root : this.#activeRoot(uid);
      if (!present(NativeSqliteDatabase.path(root, uid))) return failed("backend_unavailable");
    }
    if (form === SET && !present(ValidatedMigrationSet.storagePath(this.#root, uid))) {
      if (this.#origin(uid)?.state === "live") return failed("backend_unavailable");
      const set = this.#options.resolveSet(job.organization, uid, digest(spec));
      if (!(set instanceof ValidatedMigrationSet) || set.manifestSha256 !== digest(spec))
        return failed("artifact_invalid");
      set.store(this.#root, uid);
    }
    return { status: "succeeded", observation: this.#at(this.#observe(form, uid, spec)) };
  }
  #run(job: Job, mode: "start" | "reconcile" | "fence"): Evidence {
    this.#check(job.organization);
    const row = this.#begin(job, mode === "start");
    if (row.result !== null) return JSON.parse(row.result) as Evidence;
    const result =
      mode !== "fence"
        ? this.#apply(job, row)
        : job.form === APPLICATION && job.action !== "delete"
          ? this.#migrate(job, row, true)
          : failed("backend_unavailable", "unknown");
    return result.status === "unknown" ? result : this.#finish(job, result);
  }
  async execute(job: Job, inputs: Record<string, string>) {
    if (Object.keys(inputs).length) throw new Error("Unexpected private inputs");
    return this.#run(job, "start");
  }
  async reconcile(job: Job) {
    return this.#run(job, "reconcile");
  }
  async fence(job: Job) {
    return this.#run(job, "fence");
  }

  // The operator supplies the current dispatch grant. Never transfer a
  // DatabaseSync, file path, migration authority or selector to the caller.
  binding(organization: string, uid: string, authorized: () => boolean): SqliteBinding {
    this.#check(organization);
    this.#live(uid, DATABASE);
    const placement = this.#placement(uid);
    if (placement.pending_id !== null) throw new Error("Unresolved SQLite relocation");
    if (this.#journal.prepare("SELECT used FROM recovery_use WHERE uid=?").get(uid)?.used === 0)
      this.#journal.prepare("UPDATE recovery_use SET used=1 WHERE uid=? AND used=0").run(uid);
    const generation = placement.generation;
    const unavailable = () =>
      Object.assign(new Error("Inactive SQLite binding"), { name: "backend_unavailable" });
    const check = () => {
      try {
        this.#check(organization);
        this.#assertNoUnresolved(uid);
        const placement = this.#placement(uid);
        if (
          placement.generation === generation &&
          placement.pending_id === null &&
          authorized() === true
        )
          return;
      } catch {
        // Never expose placement errors or operator grant details to a guest.
      }
      throw unavailable();
    };
    const call = <T>(fn: (db: NativeSqliteDatabase) => Promise<T>) => {
      check();
      return localSqliteAdmission.submit(organization, uid, () => {
        // Nothing is reserved while waiting. A stop, delete, rotation, or
        // closed target must take precedence over an older queued call.
        check();
        try {
          const db = this.#db(uid);
          try {
            this.#keepWalOpen(uid);
            // NativeSqliteDatabase completes the entire transaction on this
            // stack and reports SQL failures as rejected Promises.
            return fn(db);
          } finally {
            db.close();
          }
        } catch {
          throw unavailable();
        }
      });
    };
    const binding: SqliteBinding = {
      execute: async (sql, params, ...extra) => {
        const stmt = captureStatement(sql, params, extra);
        return call((db) => db.execute(stmt.sql, stmt.params));
      },
      query: async (sql, params, ...extra) => {
        const stmt = captureStatement(sql, params, extra);
        return call((db) => db.query(stmt.sql, stmt.params));
      },
      transaction: async (statements, ...extra) => {
        const inputs = captureTransaction(statements, extra);
        return call((db) => db.transaction(inputs));
      },
    };
    return Object.freeze(binding);
  }
}
