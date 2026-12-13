import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { canonical, identifier } from "../core/json.ts";
import { NativeSqliteDatabase } from "./native.ts";
import { install, present, sync, unlink } from "./files.ts";

export type RecoveryAccess = {
  journal: DatabaseSync;
  root: string;
  placement(uid: string): {
    placement_id: string;
    generation: number;
    pending_id: string | null;
  };
  directory(placementId: string): string;
  release(uid: string): void;
  transaction(run: () => void): void;
  assertIdle(uid: string): void;
  assertUnapplied(uid: string): void;
};

// Local, operator-only recovery evidence. This is not a Form or a guest API.
export type RecoveryIdentity = {
  organization: string;
  uid: string;
  placementId: string;
  generation: number;
};
export type RecoveryPlan = { source: RecoveryIdentity; destination: RecoveryIdentity };
export type RecoveryEntry = { path: string; sha256: string };
export type RecoveryExpectation = {
  plan: RecoveryPlan;
  sha256: string;
  appliedEntries: RecoveryEntry[];
};
export type RecoveryEvidence = RecoveryExpectation & { bytes: Uint8Array };

export function recoveryHash(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function noRecoverySidecars(path: string) {
  if (["-wal", "-shm", "-journal"].some((suffix) => present(path + suffix)))
    throw new Error("Unverified SQLite recovery sidecar");
}

/** Freeze a managed source and bind its image to one exact destination. */
export function prepareRecovery(local: RecoveryAccess, plan: RecoveryPlan): RecoveryEvidence {
  const { source, destination } = plan;
  if (
    !identifier(source.uid) ||
    !identifier(source.placementId) ||
    !identifier(destination.uid) ||
    !identifier(destination.organization) ||
    !identifier(destination.placementId) ||
    source.organization !== destination.organization ||
    source.uid === destination.uid ||
    !Number.isSafeInteger(source.generation) ||
    source.generation < 1 ||
    source.generation >= Number.MAX_SAFE_INTEGER ||
    destination.generation !== 1 ||
    destination.placementId === "initial"
  )
    throw new TypeError("Invalid SQLite recovery plan");
  const row = local.placement(source.uid);
  if (row.placement_id !== source.placementId || row.generation !== source.generation)
    throw new Error("Stale SQLite recovery source");
  const encoded = canonical(plan);
  const prior = local.journal
    .prepare("SELECT * FROM recovery_source WHERE uid=?")
    .get(source.uid) as { plan: string; sha256: string | null; entries: string | null } | undefined;
  if (prior && prior.plan !== encoded) throw new Error("Conflicting SQLite recovery");
  const pending = `recovery:${recoveryHash(Buffer.from(encoded))}`;
  if (row.pending_id !== null && row.pending_id !== pending)
    throw new Error("Unresolved SQLite relocation");
  if (!prior) {
    local.assertIdle(source.uid);
    local.transaction(() => {
      local.journal
        .prepare("INSERT INTO recovery_source(uid,plan) VALUES(?,?)")
        .run(source.uid, encoded);
      local.journal
        .prepare("UPDATE placement SET pending_id=?,pending_from=? WHERE uid=?")
        .run(pending, source.generation, source.uid);
    });
  }
  local.release(source.uid);
  const root = local.directory(source.placementId);
  const path = NativeSqliteDatabase.path(root, source.uid);
  const snapshotFile = `${path}.recovery.snapshot`;
  const db = NativeSqliteDatabase.open(root, source.uid);
  let appliedEntries: RecoveryExpectation["appliedEntries"];
  let fresh: ReturnType<NativeSqliteDatabase["exportSnapshot"]> | undefined;
  try {
    db.fenceForRelocation(pending, source.generation + 1);
    appliedEntries = db.migrationEntries().map(({ path, hash }) => ({ path, sha256: hash }));
    if (!present(snapshotFile) || !prior?.sha256) fresh = db.exportSnapshot();
  } finally {
    db.close();
  }
  if (!present(snapshotFile)) {
    if (!fresh) throw new Error("Frozen source snapshot is unavailable");
    install(snapshotFile, fresh.bytes);
  }
  const bytes = readFileSync(snapshotFile);
  const sha256 = recoveryHash(bytes);
  if (fresh && sha256 !== fresh.sha256)
    throw new Error("Recovery snapshot differs from frozen source");
  if (prior?.sha256 && (sha256 !== prior.sha256 || canonical(appliedEntries) !== prior.entries))
    throw new Error("Conflicting SQLite recovery evidence");
  if (!prior?.sha256)
    local.transaction(() =>
      local.journal
        .prepare("UPDATE recovery_source SET sha256=?,entries=? WHERE uid=? AND sha256 IS NULL")
        .run(sha256, canonical(appliedEntries), source.uid),
    );
  return { plan, sha256, appliedEntries, bytes };
}

/** Restore into a new empty placement while every destination binding stays fenced. */
export function stageRecovery(
  local: RecoveryAccess,
  organization: string,
  uid: string,
  evidence: RecoveryEvidence,
  expected: RecoveryExpectation,
): RecoveryExpectation {
  const actual = {
    plan: evidence.plan,
    sha256: evidence.sha256,
    appliedEntries: evidence.appliedEntries,
  };
  if (canonical(actual) !== canonical(expected) || recoveryHash(evidence.bytes) !== expected.sha256)
    throw new Error("Invalid SQLite recovery evidence");
  const imageEntries = NativeSqliteDatabase.inspectSnapshot(evidence.bytes, expected.sha256).map(
    ({ path, hash }) => ({ path, sha256: hash }),
  );
  if (canonical(imageEntries) !== canonical(expected.appliedEntries))
    throw new Error("Invalid SQLite recovery migration history");
  const { source, destination } = expected.plan;
  if (
    destination.organization !== organization ||
    destination.uid !== uid ||
    destination.generation !== 1 ||
    !identifier(destination.placementId) ||
    destination.placementId === "initial" ||
    !identifier(source.organization) ||
    !identifier(source.uid) ||
    !identifier(source.placementId) ||
    !Number.isSafeInteger(source.generation) ||
    source.generation < 1 ||
    source.organization !== organization ||
    source.uid === uid ||
    !/^[a-f0-9]{64}$/.test(expected.sha256)
  )
    throw new TypeError("Invalid SQLite recovery mapping");
  const encoded = canonical(expected);
  const prior = local.journal.prepare("SELECT * FROM recovery_destination WHERE uid=?").get(uid) as
    | { evidence: string; state: string }
    | undefined;
  if (prior && prior.evidence !== encoded) throw new Error("Conflicting SQLite recovery");
  if (prior?.state === "confirmed") {
    const path = NativeSqliteDatabase.path(local.directory(destination.placementId), uid);
    if (!present(path) || readFileSync(`${path}.recovery-receipt`, "utf8") !== encoded)
      throw new Error("Recovered database or receipt is absent");
    return expected;
  }
  const current = local.placement(uid);
  const pending = `recovery:${recoveryHash(Buffer.from(encoded))}`;
  if (
    current.placement_id !== "initial" ||
    current.generation !== 1 ||
    (current.pending_id !== null && current.pending_id !== pending)
  )
    throw new Error("Destination is not a fresh SQLite placement");
  const initialFile = NativeSqliteDatabase.path(local.root, uid);
  const root = local.directory(destination.placementId);
  const path = NativeSqliteDatabase.path(root, uid);
  const fence = `${path}.fence`;
  const receipt = `${path}.recovery-receipt`;
  const intent = JSON.stringify({ destination: path, generation: 2 });
  if (!prior) {
    if (local.journal.prepare("SELECT used FROM recovery_use WHERE uid=?").get(uid)?.used !== 0)
      throw new Error("Destination binding has been used");
    local.assertUnapplied(uid);
    local.assertIdle(uid);
    if (!present(initialFile) || present(`${initialFile}.fence`))
      throw new Error("Destination initial database is absent or fenced");
    const db = NativeSqliteDatabase.open(local.root, uid);
    try {
      if (!db.pristineForRecovery()) throw new Error("Destination database is not empty");
    } finally {
      db.close();
    }
    // The placement path is owned by this intent only after the journal commit.
    if (existsSync(root) && readdirSync(root).length)
      throw new Error("Destination contains unmanaged data");
    local.transaction(() => {
      local.journal
        .prepare("INSERT INTO recovery_destination(uid,evidence,state) VALUES(?,?,'staged')")
        .run(uid, encoded);
      local.journal
        .prepare("UPDATE placement SET pending_id=?,pending_from=1 WHERE uid=?")
        .run(pending, uid);
    });
  }
  local.release(uid);
  const initial = NativeSqliteDatabase.open(local.root, uid);
  try {
    initial.fenceForRelocation(path, 2);
  } finally {
    initial.close();
  }
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!present(fence)) install(fence, Buffer.from(intent));
  else if (readFileSync(fence, "utf8") !== intent) throw new Error("Conflicting recovery fence");
  noRecoverySidecars(path);
  if (!present(path))
    NativeSqliteDatabase.restore(root, uid, evidence.bytes, expected.sha256).close();
  else if (recoveryHash(readFileSync(path)) !== expected.sha256)
    throw new Error("Recovered image differs from evidence");
  const restored = NativeSqliteDatabase.open(root, uid);
  try {
    const entries = restored.migrationEntries().map(({ path, hash }) => ({ path, sha256: hash }));
    if (canonical(entries) !== canonical(expected.appliedEntries))
      throw new Error("Recovered migration history differs from evidence");
  } finally {
    restored.close();
  }
  if (!present(receipt)) install(receipt, Buffer.from(encoded));
  else if (readFileSync(receipt, "utf8") !== encoded)
    throw new Error("Conflicting recovery receipt");
  return expected;
}

/** Operator confirmation promotes the checked image; old bindings remain stale. */
export function confirmRecovery(
  local: RecoveryAccess,
  organization: string,
  uid: string,
  expected: RecoveryExpectation,
): RecoveryExpectation {
  const encoded = canonical(expected);
  const row = local.journal.prepare("SELECT * FROM recovery_destination WHERE uid=?").get(uid) as
    | { evidence: string; state: string }
    | undefined;
  if (!row || row.evidence !== encoded) throw new Error("Unknown SQLite recovery evidence");
  const destination = expected.plan.destination;
  if (destination.organization !== organization || destination.uid !== uid)
    throw new Error("Invalid SQLite recovery destination");
  const path = NativeSqliteDatabase.path(local.directory(destination.placementId), uid);
  if (!present(path) || readFileSync(`${path}.recovery-receipt`, "utf8") !== encoded)
    throw new Error("Recovered image or receipt is absent");
  if (row.state !== "confirmed") noRecoverySidecars(path);
  const fence = `${path}.fence`;
  const intent = JSON.stringify({ destination: path, generation: 2 });
  if (row.state !== "confirmed") {
    if (recoveryHash(readFileSync(path)) !== expected.sha256)
      throw new Error("Recovered image changed");
    if (readFileSync(fence, "utf8") !== intent) throw new Error("Recovery fence changed");
    const current = local.placement(uid);
    if (
      current.placement_id !== "initial" ||
      current.generation !== 1 ||
      current.pending_id !== `recovery:${recoveryHash(Buffer.from(encoded))}`
    )
      throw new Error("Stale SQLite recovery");
    local.transaction(() => {
      local.journal
        .prepare(
          "UPDATE placement SET placement_id=?,generation=2,pending_id=NULL,pending_from=NULL WHERE uid=?",
        )
        .run(destination.placementId, uid);
      local.journal
        .prepare("UPDATE recovery_destination SET state='confirmed' WHERE uid=?")
        .run(uid);
    });
  }
  const current = local.placement(uid);
  if (
    current.placement_id === destination.placementId &&
    current.generation === 2 &&
    present(fence)
  ) {
    if (readFileSync(fence, "utf8") !== intent) throw new Error("Recovery fence changed");
    if (recoveryHash(readFileSync(path)) !== expected.sha256)
      throw new Error("Recovered image changed before fence release");
    unlink(fence);
    sync(local.directory(destination.placementId));
  }
  return expected;
}
