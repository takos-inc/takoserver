import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { createSqliteSql } from "../../src/sql-sqlite.ts";
import { EDGE_FORM_URLS } from "../../src/takoform-v1/edge-catalog.ts";
import { applyTakoformV1Schema } from "../../src/takoform-v1/schema.ts";
import {
  type CreateResourceInput,
  createTakoformV1Store,
  type IdempotencyRecord,
  type ReceiptInput,
  type UpdateResourceInput,
} from "../../src/takoform-v1/store.ts";
import type { Offering } from "../../src/takoform-v1/types.ts";

const now = "2026-12-04T00:00:00.000Z";
const next = "2026-12-04T00:00:01.000Z";
const principal = "p";
const cursorKey = new Uint8Array(32).fill(7);
const sealKey = new Uint8Array(32).fill(9);
const form = "https://forms.example.test/app";
const method = "https://payments.example.test/card";
const offering: Offering = {
  id: "standard",
  revision: "1",
  form,
  pricing: "metered",
  asset: "USD",
  taxMode: "exclusive",
  billingPrecision: 2,
  components: [
    { id: "create", kind: "action", action: "create", price: "2" },
    { id: "update", kind: "action", action: "update", price: "1" },
    {
      id: "requests",
      kind: "metered",
      meter: "https://meters.example.test/requests",
      unitQuantity: "1",
      unitPrice: "0.5",
    },
  ],
  exitGraceSeconds: 60,
  acceptedMethods: [method],
  termsUrl: "https://forms.example.test/terms",
};

function idempotency(
  key: string,
  targetId: string,
  options: Partial<IdempotencyRecord> = {},
): IdempotencyRecord {
  return {
    principal,
    key,
    method: "POST",
    routePath: "/resources",
    queryCanonical: "",
    expectedGeneration: null,
    bodyFingerprint: `body-${key}`,
    privateInputsHmac: `private-${key}`,
    responseKind: "operation",
    targetId,
    statusCode: 202,
    response: null,
    createdAtMs: Date.parse(now),
    retainUntilMs: Date.parse("2026-12-05T00:00:00.000Z"),
    ...options,
  };
}

const memoryDatabases = new Set<Database>();
afterEach(() => {
  for (const db of memoryDatabases) db.close();
  memoryDatabases.clear();
});

async function setup(options: { file?: string } = {}) {
  const database = new Database(options.file ?? ":memory:");
  if (!options.file) memoryDatabases.add(database);
  const sql = createSqliteSql(database);
  await applyTakoformV1Schema(sql);
  const store = createTakoformV1Store({ sql, cursorKey, privateInputsSealKey: sealKey });
  return { database, sql, store };
}

function createInput(
  uid: string,
  name = uid,
  options: Partial<CreateResourceInput> = {},
): CreateResourceInput {
  const operationId = `create-${uid}`;
  return {
    principal,
    uid,
    operationId,
    nowIso: now,
    retainUntilMs: Date.parse("2026-12-05T00:00:00.000Z"),
    idempotency: idempotency(`idem-create-${uid}`, operationId),
    form,
    name,
    backendId: "test-backend",
    targetKey: `target-${uid}`,
    spec: { title: name },
    ...options,
  };
}

function updateInput(
  uid: string,
  operationId: string,
  options: Partial<UpdateResourceInput> = {},
): UpdateResourceInput {
  return {
    principal,
    uid,
    operationId,
    nowIso: next,
    retainUntilMs: Date.parse("2026-12-05T00:00:00.000Z"),
    expectedGeneration: 1,
    idempotency: idempotency(`idem-${operationId}`, operationId, {
      method: "PUT",
      routePath: `/resources/${uid}`,
      expectedGeneration: "1",
    }),
    spec: { title: `${uid}-updated` },
    ...options,
  };
}

async function completeNext(
  store: Awaited<ReturnType<typeof setup>>["store"],
  nowMs = Date.parse(now),
) {
  const claim = await store.claimNextPendingOperation(nowMs, 10_000, `lease-${nowMs}`);
  expect(claim).not.toBeNull();
  if (!claim) throw new Error("Expected an operation to be claimable");
  const operation = claim.operation;
  expect(
    await store.settleOperationSucceeded({
      opId: operation.id,
      leaseToken: `lease-${nowMs}`,
      nowIso: new Date(nowMs).toISOString(),
      nowMs,
      replayWindowMs: 60_000,
      observed: { ready: true },
      output: {},
    }),
  ).toBe(true);
  return operation;
}

async function expectProblem(promise: Promise<unknown>, problemName: string) {
  await expect(promise).rejects.toMatchObject({ problemName });
}

function requireCursor(cursor: string | null) {
  if (!cursor) throw new Error("Expected another page");
  return cursor;
}

test("live names are principal-scoped, stay reserved through pending deletes, and are reusable after deletion", async () => {
  const { store } = await setup();
  await store.createResourceAtomic(createInput("one", "shared"));
  await expectProblem(
    store.createResourceAtomic(createInput("duplicate", "shared")),
    "name-conflict",
  );
  await store.createResourceAtomic({
    ...createInput("other-principal", "shared"),
    principal: "q",
    idempotency: { ...idempotency("idem-q", "create-other-principal"), principal: "q" },
  });
  await completeNext(store);
  await completeNext(store);
  const deleted = await store.deleteResourceAtomic({
    principal,
    uid: "one",
    operationId: "delete-one",
    nowIso: next,
    retainUntilMs: Date.parse("2026-12-05T00:00:00.000Z"),
    expectedGeneration: 1,
    idempotency: idempotency("idem-delete-one", "delete-one", {
      method: "DELETE",
      routePath: "/resources/one",
      expectedGeneration: "1",
    }),
  });
  expect(deleted.status).toBe("pending");
  await expectProblem(
    store.createResourceAtomic(createInput("replacement", "shared")),
    "name-conflict",
  );
  await completeNext(store, Date.parse(next));
  await store.createResourceAtomic(createInput("replacement", "shared"));
  expect((await store.getResourceByLiveName(principal, "shared"))?.resource.uid).toBe(
    "replacement",
  );
});

test("reference sets coexist, cycle admission is atomic for opposing edges, and deletion respects live referrers", async () => {
  const { store } = await setup();
  await store.createResourceAtomic(createInput("a"));
  await store.createResourceAtomic(createInput("b"));
  await completeNext(store);
  await completeNext(store);

  const results = await Promise.allSettled([
    store.updateResourceAtomic(updateInput("a", "edge-a-b", { targetUids: ["b"] })),
    store.updateResourceAtomic(updateInput("b", "edge-b-a", { targetUids: ["a"] })),
  ]);
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
  const rejectedEdge = results.find((result) => result.status === "rejected");
  expect(rejectedEdge && "reason" in rejectedEdge ? rejectedEdge.reason : null).toMatchObject({
    problemName: "invalid-spec",
  });

  const edge = results.find((result) => result.status === "fulfilled");
  expect(edge).toBeDefined();
  const sourceUid = (edge as PromiseFulfilledResult<{ resourceUid: string }>).value.resourceUid;
  const targetUid = sourceUid === "a" ? "b" : "a";
  expect(await store.getReferenceTargets(principal, sourceUid, ["pending"])).toEqual([targetUid]);
  expect(await store.getInboundReferrers(principal, targetUid)).toEqual([sourceUid]);
  expect(await store.hasReferenceCycle(principal, sourceUid, [targetUid])).toBe(false);
  await expect(
    store.deleteResourceAtomic({
      principal,
      uid: targetUid,
      operationId: `delete-${targetUid}`,
      nowIso: next,
      retainUntilMs: Date.parse("2026-12-05T00:00:00.000Z"),
      expectedGeneration: 1,
      idempotency: idempotency(`idem-delete-${targetUid}`, `delete-${targetUid}`, {
        method: "DELETE",
        routePath: `/resources/${targetUid}`,
      }),
    }),
  ).rejects.toMatchObject({ problemName: "dependency-conflict" });
});

test("confirmed, pending, and unresolved references coexist; direct and transitive cycles are rejected", async () => {
  const { store } = await setup();
  for (const uid of ["a", "b", "c", "d"]) await store.createResourceAtomic(createInput(uid));
  for (let i = 0; i < 4; i++) await completeNext(store);

  await store.updateResourceAtomic(updateInput("a", "a-to-b", { targetUids: ["b"] }));
  await completeNext(store);
  await store.updateResourceAtomic(updateInput("b", "b-to-c", { targetUids: ["c"] }));
  await completeNext(store);
  await expectProblem(
    store.updateResourceAtomic(
      updateInput("a", "direct-cycle", { expectedGeneration: 2, targetUids: ["a"] }),
    ),
    "invalid-spec",
  );
  expect(await store.hasReferenceCycle(principal, "c", ["a"])).toBe(true);
  await expectProblem(
    store.updateResourceAtomic(updateInput("c", "transitive-cycle", { targetUids: ["a"] })),
    "invalid-spec",
  );

  await store.updateResourceAtomic(
    updateInput("a", "a-to-c", { expectedGeneration: 2, targetUids: ["c"] }),
  );
  const claim = await store.claimNextPendingOperation(Date.parse(next), 10_000, "partial-failure");
  expect(claim?.operation.id).toBe("a-to-c");
  expect(
    await store.settleOperationFailed({
      opId: "a-to-c",
      leaseToken: "partial-failure",
      nowIso: next,
      nowMs: Date.parse(next),
      replayWindowMs: 60_000,
      effect: "partial",
      nextPhase: "error",
      errorCode: "partial",
      errorMessage: "partial update",
    }),
  ).toBe(true);
  await store.updateResourceAtomic(
    updateInput("a", "a-to-d", { expectedGeneration: 3, targetUids: ["d"] }),
  );
  expect(await store.getReferenceTargets(principal, "a", ["confirmed"])).toEqual(["b"]);
  expect(await store.getReferenceTargets(principal, "a", ["unresolved"])).toEqual(["c"]);
  expect(await store.getReferenceTargets(principal, "a", ["pending"])).toEqual(["d"]);
});

test("operation failure effects retain only the right state and private inputs stage, inherit, replace, and clear", async () => {
  const { store } = await setup();
  await store.createResourceAtomic(createInput("target"));
  await completeNext(store);
  await store.createResourceAtomic(createInput("none"));
  const none = await store.claimNextPendingOperation(Date.parse(now), 10_000, "none-owner");
  expect(none?.operation.id).toBe("create-none");
  expect(
    await store.settleOperationFailed({
      opId: "create-none",
      leaseToken: "none-owner",
      nowIso: now,
      nowMs: Date.parse(now),
      replayWindowMs: 60_000,
      effect: "none",
      nextPhase: "error",
      errorCode: "none",
      errorMessage: "no effect",
    }),
  ).toBe(true);
  expect((await store.getResource(principal, "none"))?.resource.lastError?.effect).toBe("none");

  await store.createResourceAtomic(createInput("partial", "partial", { targetUids: ["target"] }));
  const partial = await store.claimNextPendingOperation(Date.parse(now), 10_000, "partial-owner");
  expect(partial?.operation.id).toBe("create-partial");
  expect(
    await store.settleOperationFailed({
      opId: "create-partial",
      leaseToken: "partial-owner",
      nowIso: now,
      nowMs: Date.parse(now),
      replayWindowMs: 60_000,
      effect: "partial",
      nextPhase: "error",
      errorCode: "partial",
      errorMessage: "some effect",
    }),
  ).toBe(true);
  expect(await store.getReferenceTargets(principal, "partial", ["unresolved"])).toEqual(["target"]);

  await store.createResourceAtomic(createInput("unknown", "unknown", { targetUids: ["target"] }));
  const unknown = await store.claimNextPendingOperation(Date.parse(now), 10_000, "unknown-owner");
  expect(unknown?.operation.id).toBe("create-unknown");
  expect(
    await store.settleOperationFailed({
      opId: "create-unknown",
      leaseToken: "unknown-owner",
      nowIso: now,
      nowMs: Date.parse(now),
      replayWindowMs: 60_000,
      effect: "unknown",
      nextPhase: "error",
      errorCode: "unknown",
      errorMessage: "effect not known",
    }),
  ).toBe(true);
  expect((await store.getResource(principal, "unknown"))?.resource.lastError?.effect).toBe(
    "unknown",
  );
  expect(await store.getReferenceTargets(principal, "unknown", ["unresolved"])).toEqual(["target"]);

  await store.createResourceAtomic(
    createInput("private", "private", { privateInputs: { token: "first" } }),
  );
  const first = await store.claimNextPendingOperation(Date.parse(now), 10_000, "private-create");
  expect(first?.stagedPrivateInputs).toEqual({ token: "first" });
  expect(
    await store.settleOperationSucceeded({
      opId: "create-private",
      leaseToken: "private-create",
      nowIso: now,
      nowMs: Date.parse(now),
      replayWindowMs: 60_000,
      observed: {},
      output: {},
    }),
  ).toBe(true);
  expect(await store.getPrivateInputs(principal, "private", "confirmed")).toEqual({
    token: "first",
  });

  await store.updateResourceAtomic(updateInput("private", "private-inherit"));
  const inherited = await store.claimNextPendingOperation(
    Date.parse(next),
    10_000,
    "private-inherit-owner",
  );
  expect(inherited?.stagedPrivateInputs).toBeNull();
  expect(inherited?.confirmedPrivateInputs).toEqual({ token: "first" });
  expect(
    await store.settleOperationSucceeded({
      opId: "private-inherit",
      leaseToken: "private-inherit-owner",
      nowIso: next,
      nowMs: Date.parse(next),
      replayWindowMs: 60_000,
      observed: {},
      output: {},
    }),
  ).toBe(true);

  await store.updateResourceAtomic(
    updateInput("private", "private-failed-replacement", {
      expectedGeneration: 2,
      privateInputs: { token: "uncommitted" },
    }),
  );
  const failedReplacement = await store.claimNextPendingOperation(
    Date.parse("2026-12-04T00:00:02.000Z"),
    10_000,
    "private-failed-owner",
  );
  expect(failedReplacement?.stagedPrivateInputs).toEqual({ token: "uncommitted" });
  expect(
    await store.settleOperationFailed({
      opId: "private-failed-replacement",
      leaseToken: "private-failed-owner",
      nowIso: "2026-12-04T00:00:02.000Z",
      nowMs: Date.parse("2026-12-04T00:00:02.000Z"),
      replayWindowMs: 60_000,
      effect: "none",
      nextPhase: "error",
      errorCode: "rejected",
      errorMessage: "replacement rejected",
    }),
  ).toBe(true);
  expect(await store.getPrivateInputs(principal, "private", "confirmed")).toEqual({
    token: "first",
  });

  await store.updateResourceAtomic(
    updateInput("private", "private-clear", { expectedGeneration: 3, privateInputs: {} }),
  );
  const clearing = await store.claimNextPendingOperation(
    Date.parse("2026-12-04T00:00:03.000Z"),
    10_000,
    "private-clear-owner",
  );
  expect(clearing?.stagedPrivateInputs).toEqual({});
  expect(clearing?.confirmedPrivateInputs).toEqual({ token: "first" });
  expect(
    await store.settleOperationSucceeded({
      opId: "private-clear",
      leaseToken: "private-clear-owner",
      nowIso: "2026-12-04T00:00:03.000Z",
      nowMs: Date.parse("2026-12-04T00:00:03.000Z"),
      replayWindowMs: 60_000,
      observed: {},
      output: {},
    }),
  ).toBe(true);
  expect(await store.getPrivateInputs(principal, "private", "confirmed")).toEqual({});
});

test("generation guards and observation timestamps fence stale and busy writes", async () => {
  const { store } = await setup();
  await store.createResourceAtomic(createInput("observed"));
  await completeNext(store);
  expect(
    await store.updateResourceObservation(principal, "observed", { version: 2 }, {}, next),
  ).toBe(true);
  expect(
    await store.updateResourceObservation(principal, "observed", { version: 1 }, {}, now),
  ).toBe(false);
  await expectProblem(
    store.updateResourceAtomic(
      updateInput("observed", "stale-generation", { expectedGeneration: 0 }),
    ),
    "generation-mismatch",
  );
  await store.updateResourceAtomic(updateInput("observed", "busy-update"));
  await expectProblem(
    store.updateResourceAtomic(
      updateInput("observed", "second-busy-write", {
        expectedGeneration: 2,
        idempotency: idempotency("second-busy-key", "second-busy-write", {
          method: "PUT",
          routePath: "/resources/observed",
          expectedGeneration: "2",
        }),
      }),
    ),
    "resource-busy",
  );
  expect(
    await store.updateResourceObservation(
      principal,
      "observed",
      { version: 3 },
      {},
      "2026-12-04T00:00:02.000Z",
    ),
  ).toBe(false);
  const claimed = await store.claimNextPendingOperation(
    Date.parse("2026-12-04T00:00:02.000Z"),
    10_000,
    "busy-owner",
  );
  expect(claimed?.operation.id).toBe("busy-update");
  expect(
    await store.settleOperationSucceeded({
      opId: "busy-update",
      leaseToken: "busy-owner",
      nowIso: "2026-12-04T00:00:02.000Z",
      nowMs: Date.parse("2026-12-04T00:00:02.000Z"),
      replayWindowMs: 60_000,
      observed: {},
      output: {},
    }),
  ).toBe(true);
  expect((await store.getResource(principal, "observed"))?.resource.generation).toBe(2);
});

test("leases fence stale workers, dispatch marks unknown effects, and expired operations leave retention", async () => {
  const { store } = await setup();
  await store.createResourceAtomic(createInput("lease"));
  const first = await store.claimNextPendingOperation(1_000, 10, "lease-old");
  expect(first?.operation.id).toBe("create-lease");
  expect(await store.markOperationDispatchPossible("create-lease", "lease-old", 1_001)).toBe(true);
  const reclaimed = await store.claimNextPendingOperation(1_011, 10, "lease-new");
  expect(reclaimed?.operation.id).toBe("create-lease");
  expect(reclaimed?.operation.reconciling).toBe(true);
  expect(
    await store.settleOperationFailed({
      opId: "create-lease",
      leaseToken: "lease-old",
      nowIso: now,
      nowMs: 1_012,
      replayWindowMs: 1_000,
      effect: "none",
      nextPhase: "error",
      errorCode: "stale",
      errorMessage: "stale owner",
    }),
  ).toBe(false);
  expect(
    await store.renewOperationLease("create-lease", "lease-new", 25_000, {
      nowIso: new Date(1_012).toISOString(),
    }),
  ).toBe(true);
  expect(await store.getOperation(principal, "create-lease", 20_000)).not.toBeNull();
  expect(
    await store.renewOperationLease("create-lease", "lease-new", 30_000, {
      nowIso: new Date(25_001).toISOString(),
    }),
  ).toBe(false);
  const recovery = await store.claimNextPendingOperation(25_001, 10, "lease-recovery");
  expect(recovery?.operation.id).toBe("create-lease");
  expect(
    await store.renewOperationLease("create-lease", "lease-new", 30_000, {
      nowIso: new Date(25_002).toISOString(),
    }),
  ).toBe(false);
  expect(
    await store.getOperation(principal, "create-lease", Date.parse("2026-12-06T00:00:00.000Z")),
  ).toBeNull();
});

test("the database clock blocks dispatch, renewal and settlement from a worker behind SQL time", async () => {
  const { database, sql } = await setup();
  const store = createTakoformV1Store({ sql, cursorKey, useDbClock: true });
  const workerTime = 1000;
  const opId = "create-db-expired";
  const leaseToken = "stale-worker";
  await store.createResourceAtomic(createInput("db-expired"));
  const claim = await store.claimNextPendingOperation(workerTime, 30_000, leaseToken);
  expect(claim?.operation.id).toBe(opId);
  const beforeExpiry = database
    .prepare("SELECT lease_until_ms FROM tf_v1_operations WHERE id=?")
    .get(opId);
  expect(beforeExpiry).toEqual({ lease_until_ms: claim?.leaseUntilMs });
  expect(claim?.leaseUntilMs).toBeGreaterThan(Date.now());
  expect(await store.claimNextPendingOperation(workerTime, 30_000, "early-recovery")).toBeNull();
  const expired = database
    .prepare(`UPDATE tf_v1_operations
    SET lease_until_ms=CAST(strftime('%s','now') AS INTEGER)*1000-1 WHERE id=?
    RETURNING lease_until_ms`)
    .get(opId) as { lease_until_ms: number };
  expect(expired.lease_until_ms).toBeGreaterThan(workerTime);
  const timestamp = { nowMs: workerTime, nowIso: new Date(workerTime).toISOString() };
  expect(await store.markOperationDispatchPossible(opId, leaseToken, workerTime)).toBe(false);
  expect(await store.renewOperationLease(opId, leaseToken, workerTime + 30_000, timestamp)).toBe(
    false,
  );
  const finish = { opId, leaseToken, replayWindowMs: 60_000, ...timestamp };
  expect(await store.settleOperationSucceeded({ ...finish, observed: {}, output: {} })).toBe(false);
  expect(
    await store.settleOperationFailed({
      ...finish,
      effect: "none",
      nextPhase: "error",
      errorCode: "execution_failed",
      errorMessage: "The execution target reported failure.",
    }),
  ).toBe(false);
  expect(await store.getOperation(principal, opId, workerTime)).toMatchObject({
    status: "pending",
  });
  expect(await store.claimNextPendingOperation(workerTime, 30_000, "recovered")).toMatchObject({
    operation: { id: opId },
    leaseToken: "recovered",
  });
});

test("idempotency compares the complete request tuple and preserves bodyless 204 replay records", async () => {
  const { store } = await setup();
  const record = idempotency("same-request-key", "create-replay");
  const fingerprint = {
    method: record.method,
    routePath: record.routePath,
    queryCanonical: record.queryCanonical,
    expectedGeneration: record.expectedGeneration,
    bodyFingerprint: record.bodyFingerprint,
    privateInputsHmac: record.privateInputsHmac,
  };
  expect(
    await store.checkIdempotency(principal, record.key, fingerprint, Date.parse(now)),
  ).toMatchObject({ kind: "miss" });
  await store.createResourceAtomic(createInput("replay", "replay", { idempotency: record }));
  expect(
    await store.checkIdempotency(principal, record.key, fingerprint, Date.parse(now)),
  ).toMatchObject({ kind: "hit" });
  for (const changed of [
    { ...fingerprint, method: "DELETE" },
    { ...fingerprint, expectedGeneration: "1" },
    { ...fingerprint, bodyFingerprint: "changed" },
    { ...fingerprint, routePath: "/resources/other" },
    { ...fingerprint, queryCanonical: "?filter=other" },
    { ...fingerprint, privateInputsHmac: "different-hmac" },
  ]) {
    expect(
      await store.checkIdempotency(principal, record.key, changed, Date.parse(now)),
    ).toMatchObject({ kind: "conflict" });
  }
  await completeNext(store);
  expect(
    await store.checkIdempotency(principal, record.key, fingerprint, Date.parse(now)),
  ).toMatchObject({ kind: "hit", record: { statusCode: 200 } });
  expect(
    await store.extendIdempotencyRetention(
      principal,
      record.key,
      Date.parse("2027-01-01T00:00:00Z"),
    ),
  ).toBe(true);
  expect(
    await store.checkIdempotency(
      principal,
      record.key,
      fingerprint,
      Date.parse("2026-12-30T00:00:00Z"),
    ),
  ).toMatchObject({ kind: "hit" });

  const noContent = idempotency("bodyless-noop-key", "replay", {
    method: "PUT",
    routePath: "/resources/replay",
    expectedGeneration: "1",
    responseKind: "no_content",
    statusCode: 204,
    response: null,
  });
  await store.saveIdempotency(noContent);
  expect(
    await store.checkIdempotency(
      principal,
      noContent.key,
      {
        method: noContent.method,
        routePath: noContent.routePath,
        queryCanonical: noContent.queryCanonical,
        expectedGeneration: noContent.expectedGeneration,
        bodyFingerprint: noContent.bodyFingerprint,
        privateInputsHmac: noContent.privateInputsHmac,
      },
      Date.parse(now),
    ),
  ).toMatchObject({
    kind: "hit",
    record: { statusCode: 204, response: null, responseKind: "no_content" },
  });
  expect(noContent.response).toBeNull();
});

test("wrong login secrets do not consume an approved bearer, which is collectible once and revocable", async () => {
  const { store, sql } = await setup();
  const hash = "poll-secret-hash";
  const pollExpiresAt = Date.parse(now) + 10_000;
  const pollAt = Date.parse(now) + 1;
  await store.createPendingLogin({
    id: "login",
    clientName: "CLI",
    userCode: "ABCD-EFGH",
    pollSecretHash: hash,
    expiresAtMs: pollExpiresAt,
    createdAt: now,
  });
  await store.approvePendingLogin("login", {
    principal,
    actor: null,
    label: "Example",
    sessionId: "session-1",
    tokenHash: "bearer-hash",
    issuedTokenSealed: "sealed-token",
    sessionCreatedAt: now,
    sessionExpiresAt: "2027-01-01T00:00:00.000Z",
    nowIso: now,
  });
  expect(await store.collectApprovedLogin("login", "wrong-secret-hash", pollAt)).toBeNull();
  const polls = await Promise.all([
    store.collectApprovedLogin("login", hash, pollAt),
    store.collectApprovedLogin("login", hash, pollAt),
  ]);
  expect(polls.filter(Boolean)).toEqual([
    {
      id: "login",
      status: "approved",
      session: expect.objectContaining({ id: "session-1", principal, current: true }),
      issuedTokenSealed: "sealed-token",
    },
  ]);
  expect(await store.collectApprovedLogin("login", hash, pollAt + 1)).toBeNull();
  expect(
    await sql.query("SELECT state,issued_token_sealed FROM tf_v1_login_pending WHERE id=?", [
      "login",
    ]),
  ).toEqual([{ state: "collected", issued_token_sealed: null }]);
  expect(await store.authenticateSession("bearer-hash", next, Date.parse(next))).toMatchObject({
    principal,
    id: "session-1",
  });
  expect(await store.revokeSession(principal, "session-1", next)).toBe(true);
  expect(await store.authenticateSession("bearer-hash", now, Date.parse(next) + 1)).toBeNull();
});

test("allowance funding, holds, metering, summary, billing switches, grace, and close settle atomically", async () => {
  const { store } = await setup();
  const receipt: ReceiptInput = {
    id: "receipt-open",
    kind: "funding",
    issuedAt: now,
    asset: "USD",
    subtotal: "20",
    taxAmount: "0",
    total: "20",
    url: null,
    taxMode: "exclusive",
  };
  await store.createAllowanceAndFundingAtomic({
    principal,
    allowanceId: "allowance",
    attemptId: "open-attempt",
    nowIso: now,
    retainUntilMs: 100_000,
    amount: "20",
    method,
    asset: "USD",
    billingModel: "prepaid",
    status: "succeeded",
    windowSeconds: null,
    receipt,
    idempotency: idempotency("open-allowance-key", "allowance", {
      responseKind: "allowance",
      targetId: "allowance",
    }),
  });
  expect(await store.getAllowance(principal, "allowance")).toMatchObject({
    status: "active",
    maxAmount: "20",
    availableAmount: "20",
  });

  await store.createResourceAtomic(
    createInput("billable", "billable", {
      billing: {
        offering: { id: offering.id, revision: offering.revision },
        pricing: offering.pricing,
        allowanceId: "allowance",
        asset: "USD",
        exitGraceSeconds: 60,
        requiresMeteredHeadroom: true,
      },
      hold: { amount: "2", componentId: "create" },
    }),
  );
  expect(
    (await store.getOperation(principal, "create-billable", Date.parse(now)))?.settlement,
  ).toMatchObject({ allowanceId: "allowance", holdAmount: "2", status: "held" });
  await completeNext(store);
  await store.createResourceAtomic(
    createInput("not-confirmed", "not-confirmed", {
      billing: {
        offering: { id: offering.id, revision: offering.revision },
        pricing: offering.pricing,
        allowanceId: "allowance",
        asset: "USD",
        exitGraceSeconds: 60,
      },
    }),
  );
  expect(
    await store.setResourceExitGrace(
      principal,
      "not-confirmed",
      "2026-12-04T00:02:00.000Z",
      false,
      next,
    ),
  ).toBe(false);
  await completeNext(store, Date.parse(next));
  expect(await store.getAllowance(principal, "allowance")).toMatchObject({
    chargedAmount: "2",
    heldAmount: "0",
    availableAmount: "18",
  });
  expect(
    await store.recordMeteredUsageAtomic({
      principal,
      id: "metered-1",
      dedupeKey: "metered-dedupe-1",
      allowanceId: "allowance",
      resourceUid: "billable",
      offering: { id: offering.id, revision: offering.revision },
      componentId: "requests",
      asset: "USD",
      meter: "https://meters.example.test/requests",
      quantity: "3",
      amount: "1.5",
      periodStart: now,
      periodEnd: next,
      recordedAt: next,
    }),
  ).toBe(true);
  expect(
    await store.recordMeteredUsageAtomic({
      principal,
      id: "metered-duplicate",
      dedupeKey: "metered-dedupe-1",
      allowanceId: "allowance",
      resourceUid: "billable",
      offering: { id: offering.id, revision: offering.revision },
      componentId: "requests",
      asset: "USD",
      meter: "https://meters.example.test/requests",
      quantity: "3",
      amount: "1.5",
      periodStart: now,
      periodEnd: next,
      recordedAt: next,
    }),
  ).toBe(false);
  const usagePage1 = await store.listUsageRecords({
    principal,
    allowanceId: "allowance",
    limit: 1,
    nowMs: Date.parse(now),
  });
  expect(usagePage1.items.map((item) => item.kind)).toEqual(["action"]);
  expect(usagePage1.nextCursor).toBeTruthy();
  const usagePage2 = await store.listUsageRecords({
    principal,
    allowanceId: "allowance",
    limit: 1,
    cursor: requireCursor(usagePage1.nextCursor),
    nowMs: Date.parse(now) + 1,
  });
  expect(usagePage2.items.map((item) => item.kind)).toEqual(["metered"]);
  await expect(
    store.listUsageRecords({
      principal,
      allowanceId: "elsewhere",
      limit: 1,
      cursor: requireCursor(usagePage1.nextCursor),
      nowMs: Date.parse(now) + 1,
    }),
  ).rejects.toMatchObject({ problemName: "invalid-request" });
  expect(
    (
      await store.listUsageRecords({
        principal,
        allowanceId: "allowance",
        from: now,
        to: next,
        limit: 5,
        nowMs: Date.parse(now),
      })
    ).items.map((item) => item.kind),
  ).toEqual(["action"]);
  expect(
    (
      await store.listUsageRecords({
        principal,
        allowanceId: "allowance",
        from: next,
        to: "2026-12-04T00:00:02.000Z",
        limit: 5,
        nowMs: Date.parse(now),
      })
    ).items.map((item) => item.kind),
  ).toEqual(["metered"]);
  expect(
    await store.getBillingSummary(principal, {
      periodStart: now,
      periodEnd: "2026-12-05T00:00:00.000Z",
      asOf: next,
      latestReceiptsLimit: 5,
    }),
  ).toMatchObject({
    currencies: [
      { asset: "USD", estimatedSpend: "3.5", availableBalance: "16.5", activeAllowances: 1 },
    ],
    latestReceipts: [{ id: "receipt-open" }],
  });
  expect(
    await store.getBillingSummary(principal, {
      periodStart: now,
      periodEnd: next,
      asOf: next,
      latestReceiptsLimit: 5,
    }),
  ).toMatchObject({ currencies: [{ estimatedSpend: "2" }] });
  expect(
    await store.getBillingSummary(principal, {
      periodStart: next,
      periodEnd: "2026-12-04T00:00:02.000Z",
      asOf: next,
      latestReceiptsLimit: 5,
    }),
  ).toMatchObject({ currencies: [{ estimatedSpend: "1.5" }] });

  expect(
    await store.setResourceExitGrace(
      principal,
      "billable",
      "2026-12-04T00:02:00.000Z",
      false,
      next,
    ),
  ).toBe(true);
  expect(await store.getResource(principal, "billable")).toMatchObject({
    settlement: { exitDeadline: "2026-12-04T00:02:00.000Z", paused: false },
  });
  await store.changeResourceBillingAtomic({
    principal,
    uid: "billable",
    billing: {
      offering: { id: "standard", revision: "2" },
      pricing: "free",
      allowanceId: null,
      asset: "USD",
      exitGraceSeconds: 120,
    },
    nowIso: "2026-12-04T00:00:02.000Z",
    expectedGeneration: 1,
    idempotency: idempotency("switch-billing", "billable", {
      method: "POST",
      routePath: "/resources/billable/billing",
      responseKind: "resource_billing",
      targetId: "billable",
    }),
  });
  expect(await store.getResourceBilling(principal, "billable")).toMatchObject({
    allowanceId: null,
    exitDeadline: null,
    bindingSegments: [
      { offering: { revision: "1" }, end: "2026-12-04T00:00:02.000Z" },
      { offering: { revision: "2" }, start: "2026-12-04T00:00:02.000Z" },
    ],
  });

  await store.requestCloseAllowanceAtomic({
    principal,
    allowanceId: "allowance",
    nowIso: next,
    idempotency: idempotency("close-allowance-key", "allowance", {
      method: "POST",
      routePath: "/allowances/allowance/close",
      responseKind: "allowance_close",
      targetId: "allowance",
      statusCode: 202,
    }),
  });
  const settlement = {
    settledAt: next,
    closeReason: "client_requested" as const,
    finalAmount: "3.5",
    taxAmount: "0",
    billedAmount: "3.5",
    refundedAmount: "16.5",
    receiptUrl: null,
  };
  await expect(
    store.finalizeCloseAllowanceAtomic({
      principal,
      allowanceId: "allowance",
      nowIso: next,
      replayWindowMs: 60_000,
      settlement: { ...settlement, refundedAmount: "999" },
    }),
  ).rejects.toThrow();
  expect(await store.getAllowance(principal, "allowance")).toMatchObject({ status: "closing" });
  await store.finalizeCloseAllowanceAtomic({
    principal,
    allowanceId: "allowance",
    nowIso: next,
    replayWindowMs: 60_000,
    settlement,
  });
  expect(await store.getAllowance(principal, "allowance")).toMatchObject({
    status: "closed",
    availableAmount: "16.5",
    settlement,
  });
  expect(await store.getResourceBilling(principal, "not-confirmed")).toMatchObject({
    paused: false,
    exitDeadline: "2026-12-04T00:01:01.000Z",
  });
});

test("asynchronous opening, concurrent top-ups, funding failure, and held-operation close rollback are durable", async () => {
  const { store } = await setup();
  const openingKey = idempotency("async-open-key", "async-allowance", {
    responseKind: "allowance",
    targetId: "async-allowance",
  });
  await store.createAllowanceAndFundingAtomic({
    principal,
    allowanceId: "async-allowance",
    attemptId: "async-open-attempt",
    nowIso: now,
    retainUntilMs: Date.parse("2026-12-05T00:00:00Z"),
    amount: "10",
    method,
    asset: "USD",
    billingModel: "prepaid",
    status: "pending",
    windowSeconds: 300,
    idempotency: openingKey,
  });
  expect(await store.getAllowance(principal, "async-allowance")).toMatchObject({
    status: "pending",
    maxAmount: "0",
  });
  expect(
    await store.confirmFundingAttemptAtomic({
      principal,
      allowanceId: "async-allowance",
      attemptId: "async-open-attempt",
      nowIso: next,
      replayWindowMs: 60_000,
    }),
  ).toBe(true);
  expect(
    await store.confirmFundingAttemptAtomic({
      principal,
      allowanceId: "async-allowance",
      attemptId: "async-open-attempt",
      nowIso: next,
      replayWindowMs: 60_000,
    }),
  ).toBe(false);
  expect(await store.getAllowance(principal, "async-allowance")).toMatchObject({
    status: "active",
    maxAmount: "10",
    windowSeconds: 300,
  });

  const topupKey = idempotency("topup-attempt-key", "topup-1", {
    method: "POST",
    routePath: "/allowances/async-allowance/fund",
    responseKind: "allowance_funding",
    targetId: "topup-1",
  });
  await store.createFundingAttemptAtomic({
    principal,
    allowanceId: "async-allowance",
    attemptId: "topup-1",
    amount: "5",
    nowIso: next,
    retainUntilMs: Date.parse("2026-12-05T00:00:00Z"),
    idempotency: topupKey,
  });
  const confirmation = {
    principal,
    allowanceId: "async-allowance",
    attemptId: "topup-1",
    nowIso: "2026-12-04T00:00:02.000Z",
    replayWindowMs: 60_000,
  };
  const confirmed = await Promise.all([
    store.confirmFundingAttemptAtomic(confirmation),
    store.confirmFundingAttemptAtomic(confirmation),
  ]);
  expect(confirmed.sort()).toEqual([false, true]);
  expect(await store.getAllowance(principal, "async-allowance")).toMatchObject({ maxAmount: "15" });

  const declinedKey = idempotency("topup-failed-key", "topup-failed", {
    routePath: "/allowances/async-allowance/fund",
    responseKind: "allowance_funding",
    retainUntilMs: Date.parse(next) + 1,
  });
  await store.createFundingAttemptAtomic({
    principal,
    allowanceId: "async-allowance",
    attemptId: "topup-failed",
    amount: "2",
    nowIso: "2026-12-04T00:00:02.000Z",
    retainUntilMs: Date.parse("2026-12-05T00:00:00Z"),
    idempotency: declinedKey,
  });
  expect(
    await store.failFundingAttemptAtomic({
      principal,
      allowanceId: "async-allowance",
      attemptId: "topup-failed",
      nowIso: "2026-12-04T00:00:03.000Z",
      replayWindowMs: 60_000,
      failureDetail: "declined",
    }),
  ).toBe(true);
  expect(await store.getAllowance(principal, "async-allowance")).toMatchObject({
    status: "active",
    maxAmount: "15",
    failureMessage: "declined",
  });
  const afterFailure = Date.parse("2026-12-04T00:00:03Z") + 60_000;
  expect(
    await store.checkIdempotency(principal, declinedKey.key, declinedKey, afterFailure - 1),
  ).toMatchObject({
    kind: "hit",
    record: { statusCode: 402, response: { detail: "declined" }, retainUntilMs: afterFailure },
  });
  expect(
    (await store.checkIdempotency(principal, declinedKey.key, declinedKey, afterFailure)).kind,
  ).toBe("miss");

  await store.createResourceAtomic(
    createInput("held-close", "held-close", {
      billing: {
        offering: { id: offering.id, revision: offering.revision },
        pricing: "metered",
        allowanceId: "async-allowance",
        asset: "USD",
        exitGraceSeconds: 60,
      },
      hold: { amount: "15", componentId: "create" },
    }),
  );
  await store.requestCloseAllowanceAtomic({
    principal,
    allowanceId: "async-allowance",
    nowIso: "2026-12-04T00:00:04.000Z",
    idempotency: idempotency("close-held-key", "async-allowance", {
      method: "POST",
      routePath: "/allowances/async-allowance/close",
      responseKind: "allowance_close",
      targetId: "async-allowance",
    }),
  });
  const blockedSettlement = {
    settledAt: "2026-12-04T00:00:04.000Z",
    closeReason: "client_requested" as const,
    finalAmount: "0",
    taxAmount: "0",
    billedAmount: "0",
    refundedAmount: "15",
    receiptUrl: null,
  };
  await expect(
    store.finalizeCloseAllowanceAtomic({
      principal,
      allowanceId: "async-allowance",
      nowIso: blockedSettlement.settledAt,
      replayWindowMs: 60_000,
      settlement: blockedSettlement,
    }),
  ).rejects.toThrow();
  expect(await store.getAllowance(principal, "async-allowance")).toMatchObject({
    status: "closing",
    heldAmount: "15",
  });
  const claim = await store.claimNextPendingOperation(
    Date.parse("2026-12-04T00:00:04.000Z"),
    10_000,
    "release-held-operation",
  );
  expect(claim?.operation.id).toBe("create-held-close");
  expect(
    await store.settleOperationFailed({
      opId: "create-held-close",
      leaseToken: "release-held-operation",
      nowIso: blockedSettlement.settledAt,
      nowMs: Date.parse(blockedSettlement.settledAt),
      replayWindowMs: 60_000,
      effect: "none",
      nextPhase: "error",
      errorCode: "failed",
      errorMessage: "backend rejected create",
    }),
  ).toBe(true);
  expect(await store.getAllowance(principal, "async-allowance")).toMatchObject({
    status: "closing",
    heldAmount: "0",
    chargedAmount: "0",
  });
  expect(
    (
      await store.getOperation(
        principal,
        "create-held-close",
        Date.parse(blockedSettlement.settledAt),
      )
    )?.settlement?.status,
  ).toBe("released");
  await store.finalizeCloseAllowanceAtomic({
    principal,
    allowanceId: "async-allowance",
    nowIso: blockedSettlement.settledAt,
    replayWindowMs: 60_000,
    settlement: blockedSettlement,
  });
  expect(await store.getAllowance(principal, "async-allowance")).toMatchObject({
    status: "closed",
    maxAmount: "15",
    availableAmount: "15",
  });
  expect(await store.getResourceBilling(principal, "held-close")).toMatchObject({
    paused: false,
    exitDeadline: null,
  });

  await store.createAllowanceAndFundingAtomic({
    principal,
    allowanceId: "failed-open",
    attemptId: "failed-open-attempt",
    nowIso: now,
    retainUntilMs: Date.parse("2026-12-05T00:00:00Z"),
    amount: "4",
    method,
    asset: "USD",
    billingModel: "prepaid",
    status: "pending",
    idempotency: idempotency("failed-open-key", "failed-open", {
      responseKind: "allowance",
      targetId: "failed-open",
    }),
  });
  expect(
    await store.failFundingAttemptAtomic({
      principal,
      allowanceId: "failed-open",
      attemptId: "failed-open-attempt",
      nowIso: next,
      replayWindowMs: 60_000,
      failureDetail: "payment declined",
    }),
  ).toBe(true);
  expect(await store.getAllowance(principal, "failed-open")).toMatchObject({
    status: "closed",
    failureMessage: "payment declined",
    settlement: { closeReason: "funding_failed" },
  });
});

test("money stays exact above 2^53, exact fill remains usable, and concurrent overage caps once at the allowance ceiling", async () => {
  const { store } = await setup();
  const huge = "999999999999999999.99999999";
  await store.createAllowanceAndFundingAtomic({
    principal,
    allowanceId: "huge",
    attemptId: "huge-open",
    nowIso: now,
    retainUntilMs: Date.parse("2026-12-05T00:00:00Z"),
    amount: huge,
    method,
    asset: "USD",
    billingModel: "prepaid",
    status: "succeeded",
    idempotency: idempotency("huge-open-key", "huge", {
      responseKind: "allowance",
      targetId: "huge",
    }),
  });
  expect(await store.getAllowance(principal, "huge")).toMatchObject({
    maxAmount: huge,
    availableAmount: huge,
  });
  await expect(
    store.createFundingAttemptAtomic({
      principal,
      allowanceId: "huge",
      attemptId: "huge-overflow",
      amount: "0.00000001",
      nowIso: now,
      retainUntilMs: Date.parse("2026-12-05T00:00:00Z"),
    }),
  ).rejects.toThrow();
  expect(await store.getAllowance(principal, "huge")).toMatchObject({ maxAmount: huge });

  await store.createAllowanceAndFundingAtomic({
    principal,
    allowanceId: "concurrent",
    attemptId: "concurrent-open",
    nowIso: now,
    retainUntilMs: Date.parse("2026-12-05T00:00:00Z"),
    amount: "10",
    method,
    asset: "USD",
    billingModel: "prepaid",
    status: "succeeded",
    idempotency: idempotency("concurrent-open-key", "concurrent", {
      responseKind: "allowance",
      targetId: "concurrent",
    }),
  });
  await store.createResourceAtomic(
    createInput("concurrent-resource", "concurrent-resource", {
      billing: {
        offering: { id: offering.id, revision: offering.revision },
        pricing: "metered",
        allowanceId: "concurrent",
        asset: "USD",
        exitGraceSeconds: 60,
      },
    }),
  );
  await completeNext(store);
  const charge = (id: string, dedupeKey: string, start: string, end: string) =>
    store.recordMeteredUsageAtomic({
      principal,
      id,
      dedupeKey,
      allowanceId: "concurrent",
      resourceUid: "concurrent-resource",
      offering: { id: offering.id, revision: offering.revision },
      componentId: "requests",
      asset: "USD",
      meter: "https://meters.example.test/requests",
      quantity: "1",
      amount: "8",
      periodStart: start,
      periodEnd: end,
      recordedAt: end,
    });
  await Promise.all([
    charge("concurrent-charge-a", "concurrent-dedupe-a", now, next),
    charge("concurrent-charge-b", "concurrent-dedupe-b", next, "2026-12-04T00:00:02.000Z"),
  ]);
  expect(await store.getAllowance(principal, "concurrent")).toMatchObject({
    status: "exhausted",
    chargedAmount: "10",
    availableAmount: "0",
  });
  const records = await store.listUsageRecords({
    principal,
    allowanceId: "concurrent",
    limit: 10,
    nowMs: Date.parse(now),
  });
  expect(records.items.map((record) => record.amount).sort()).toEqual(["2", "8"]);

  await store.createAllowanceAndFundingAtomic({
    principal,
    allowanceId: "exact-fill",
    attemptId: "exact-open",
    nowIso: now,
    retainUntilMs: Date.parse("2026-12-05T00:00:00Z"),
    amount: "5",
    method,
    asset: "USD",
    billingModel: "prepaid",
    status: "succeeded",
    idempotency: idempotency("exact-open-key", "exact-fill", {
      responseKind: "allowance",
      targetId: "exact-fill",
    }),
  });
  await store.createResourceAtomic(
    createInput("exact-resource", "exact-resource", {
      billing: {
        offering: { id: offering.id, revision: offering.revision },
        pricing: "metered",
        allowanceId: "exact-fill",
        asset: "USD",
        exitGraceSeconds: 60,
      },
    }),
  );
  await completeNext(store);
  const exactCharge = (id: string, amount: string, start: string, end: string) =>
    store.recordMeteredUsageAtomic({
      principal,
      id,
      dedupeKey: `dedupe-${id}`,
      allowanceId: "exact-fill",
      resourceUid: "exact-resource",
      offering: { id: offering.id, revision: offering.revision },
      componentId: "requests",
      asset: "USD",
      meter: "https://meters.example.test/requests",
      quantity: "1",
      amount,
      periodStart: start,
      periodEnd: end,
      recordedAt: end,
    });
  expect(await exactCharge("exact-usage", "5", now, next)).toBe(true);
  expect(await store.getAllowance(principal, "exact-fill")).toMatchObject({
    status: "active",
    chargedAmount: "5",
    availableAmount: "0",
  });
  expect(await exactCharge("overflow-usage", "1", next, "2026-12-04T00:00:02.000Z")).toBe(true);
  expect(await store.getAllowance(principal, "exact-fill")).toMatchObject({
    status: "exhausted",
    chargedAmount: "5",
    availableAmount: "0",
  });
});

test("competing near-ceiling action holds cannot over-reserve exact decimal headroom", async () => {
  const { store } = await setup();
  const maxAmount = "999999999999999999.99999999";
  const holdAmount = "600000000000000000.00000000";
  await store.createAllowanceAndFundingAtomic({
    principal,
    allowanceId: "ceiling",
    attemptId: "ceiling-open",
    nowIso: now,
    retainUntilMs: Date.parse("2026-12-05T00:00:00Z"),
    amount: maxAmount,
    method,
    asset: "USD",
    billingModel: "prepaid",
    status: "succeeded",
    idempotency: idempotency("ceiling-open-key", "ceiling", {
      responseKind: "allowance",
      targetId: "ceiling",
    }),
  });
  const competing = ["hold-a", "hold-b"].map((uid) => {
    const input = createInput(uid, uid, {
      billing: {
        offering: { id: offering.id, revision: offering.revision },
        pricing: "metered",
        allowanceId: "ceiling",
        asset: "USD",
        exitGraceSeconds: 60,
      },
      hold: { amount: holdAmount, componentId: "create" },
    });
    return store.createResourceAtomic({
      ...input,
      idempotency: idempotency(`high-value-hold-${uid}`, input.operationId),
    });
  });
  const results = await Promise.allSettled(competing);
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
  const rejectedHold = results.find((result) => result.status === "rejected");
  expect(rejectedHold && "reason" in rejectedHold ? rejectedHold.reason : null).toMatchObject({
    problemName: "allowance-exhausted",
  });
  expect(await store.getAllowance(principal, "ceiling")).toMatchObject({
    maxAmount,
    heldAmount: "600000000000000000",
    availableAmount: "399999999999999999.99999999",
  });
});

test("keyset pagination binds cursors to principal, route, filters, and expiry across file reopen", async () => {
  const file = `${process.env.TMPDIR ?? "/tmp"}/takoform-v1-store-${crypto.randomUUID()}.sqlite`;
  let database: Database | null = null;
  try {
    const first = await setup({ file });
    database = first.database;
    for (const uid of ["a", "b", "c"]) await first.store.createResourceAtomic(createInput(uid));
    const page1 = await first.store.listResources({ principal, limit: 1, form, nowMs: 1_000 });
    expect(page1.items.map((resource) => resource.uid)).toEqual(["a"]);
    expect(page1.nextCursor).toBeTruthy();
    await completeNext(first.store);
    await completeNext(first.store);
    await completeNext(first.store);
    await first.store.createAllowanceAndFundingAtomic({
      principal,
      allowanceId: "persisted-allowance",
      attemptId: "persisted-open",
      nowIso: now,
      retainUntilMs: Date.parse("2026-12-05T00:00:00Z"),
      amount: "5",
      method,
      asset: "USD",
      billingModel: "prepaid",
      status: "succeeded",
      idempotency: idempotency("persisted-open-key", "persisted-allowance", {
        responseKind: "allowance",
        targetId: "persisted-allowance",
      }),
    });
    await first.store.createResourceAtomic(
      createInput("persisted-resource", "persisted-resource", {
        billing: {
          offering: { id: offering.id, revision: offering.revision },
          pricing: "metered",
          allowanceId: "persisted-allowance",
          asset: "USD",
          exitGraceSeconds: 60,
        },
        hold: { amount: "2", componentId: "create" },
      }),
    );
    const dispatchAt = Date.parse(now);
    const beforeCrash = await first.store.claimNextPendingOperation(
      dispatchAt,
      10,
      "crashed-worker",
    );
    expect(beforeCrash?.operation.id).toBe("create-persisted-resource");
    expect(
      await first.store.markOperationDispatchPossible(
        "create-persisted-resource",
        "crashed-worker",
        dispatchAt + 1,
      ),
    ).toBe(true);
    first.database.close();
    database = null;

    const reopened = await setup({ file });
    database = reopened.database;
    const page2 = await reopened.store.listResources({
      principal,
      limit: 1,
      form,
      cursor: requireCursor(page1.nextCursor),
      nowMs: 2_000,
    });
    expect(page2.items.map((resource) => resource.uid)).toEqual(["b"]);
    await expect(
      reopened.store.listResources({
        principal: "q",
        limit: 1,
        form,
        cursor: requireCursor(page1.nextCursor),
        nowMs: 2_000,
      }),
    ).rejects.toThrow();
    await expect(
      reopened.store.listResources({
        principal,
        limit: 1,
        name: "other-filter",
        cursor: requireCursor(page1.nextCursor),
        nowMs: 2_000,
      }),
    ).rejects.toThrow();
    await expect(
      reopened.store.listResources({
        principal,
        limit: 1,
        form,
        cursor: requireCursor(page1.nextCursor),
        nowMs: 3_601_001,
      }),
    ).rejects.toThrow();
    const recoveryMs = dispatchAt + 11;
    const recovered = await reopened.store.claimNextPendingOperation(
      recoveryMs,
      10_000,
      "recovered-worker",
    );
    expect(recovered?.operation).toMatchObject({
      id: "create-persisted-resource",
      reconciling: true,
      effect: "unknown",
    });
    expect(
      await reopened.store.settleOperationSucceeded({
        opId: "create-persisted-resource",
        leaseToken: "recovered-worker",
        nowIso: new Date(recoveryMs).toISOString(),
        nowMs: recoveryMs,
        replayWindowMs: 60_000,
        observed: {},
        output: {},
      }),
    ).toBe(true);
    expect(
      await reopened.store.settleOperationSucceeded({
        opId: "create-persisted-resource",
        leaseToken: "recovered-worker",
        nowIso: new Date(recoveryMs).toISOString(),
        nowMs: recoveryMs,
        replayWindowMs: 60_000,
        observed: {},
        output: {},
      }),
    ).toBe(false);
    expect(await reopened.store.getAllowance(principal, "persisted-allowance")).toMatchObject({
      chargedAmount: "2",
      heldAmount: "0",
    });
    expect(
      (
        await reopened.store.listUsageRecords({
          principal,
          allowanceId: "persisted-allowance",
          limit: 10,
          nowMs: recoveryMs,
        })
      ).items,
    ).toHaveLength(1);
    expect(
      await reopened.store.getOperation(
        principal,
        "create-persisted-resource",
        Date.parse("2026-12-05T00:00:00.000Z") - 1,
      ),
    ).not.toBeNull();
    reopened.database.close();
    database = null;
  } finally {
    database?.close();
    rmSync(file, { force: true });
    rmSync(`${file}-journal`, { force: true });
    rmSync(`${file}-wal`, { force: true });
    rmSync(`${file}-shm`, { force: true });
  }
});

test("operation, allowance, and session pages keep stable sort order and bind each cursor to its filters", async () => {
  const { store } = await setup();
  for (const uid of ["a", "b", "c"]) await store.createResourceAtomic(createInput(`page-${uid}`));
  const operations = await store.listOperations({ principal, limit: 1, nowMs: Date.parse(now) });
  expect(operations.items.map((operation) => operation.id)).toEqual(["create-page-c"]);
  expect(operations.nextCursor).toBeTruthy();
  expect(
    (
      await store.listOperations({
        principal,
        limit: 1,
        cursor: requireCursor(operations.nextCursor),
        nowMs: Date.parse(now) + 1,
      })
    ).items.map((operation) => operation.id),
  ).toEqual(["create-page-b"]);
  await expect(
    store.listOperations({
      principal,
      status: "failed",
      limit: 1,
      cursor: requireCursor(operations.nextCursor),
      nowMs: Date.parse(now) + 1,
    }),
  ).rejects.toThrow();

  for (const id of ["a", "b", "c"]) {
    await store.createAllowanceAndFundingAtomic({
      principal,
      allowanceId: `page-${id}`,
      attemptId: `open-${id}`,
      nowIso: now,
      retainUntilMs: Date.parse("2026-12-05T00:00:00Z"),
      amount: "1",
      method,
      asset: "USD",
      billingModel: "prepaid",
      status: "succeeded",
      idempotency: idempotency(`allowance-page-${id}`, `page-${id}`, {
        responseKind: "allowance",
        targetId: `page-${id}`,
      }),
    });
  }
  const allowances = await store.listAllowances({ principal, limit: 1, nowMs: Date.parse(now) });
  expect(allowances.items.map((allowance) => allowance.id)).toEqual(["page-a"]);
  expect(
    (
      await store.listAllowances({
        principal,
        limit: 1,
        cursor: requireCursor(allowances.nextCursor),
        nowMs: Date.parse(now) + 1,
      })
    ).items.map((allowance) => allowance.id),
  ).toEqual(["page-b"]);
  await expect(
    store.listAllowances({
      principal,
      asset: "EUR",
      limit: 1,
      cursor: requireCursor(allowances.nextCursor),
      nowMs: Date.parse(now) + 1,
    }),
  ).rejects.toThrow();

  for (const id of ["s1", "s2", "s3"]) {
    await store.createPendingLogin({
      id: `login-${id}`,
      clientName: "CLI",
      userCode: `CODE-${id}`,
      pollSecretHash: `hash-${id}`,
      expiresAtMs: Date.parse("2027-01-01T00:00:00Z"),
      createdAt: now,
    });
    expect(
      await store.approvePendingLogin(`login-${id}`, {
        principal,
        actor: id === "s3" ? "actor-3" : "actor-1",
        label: "Example",
        sessionId: id,
        tokenHash: `token-${id}`,
        issuedTokenSealed: `sealed-${id}`,
        sessionCreatedAt: now,
        sessionExpiresAt: null,
        nowIso: now,
      }),
    ).toBe(true);
  }
  const sessions = await store.listSessions(principal, {
    limit: 1,
    nowMs: Date.parse(now),
    currentSessionId: "s1",
  });
  expect(sessions.items).toMatchObject([{ id: "s1", current: true }]);
  const nextSessions = await store.listSessions(principal, {
    limit: 1,
    cursor: requireCursor(sessions.nextCursor),
    nowMs: Date.parse(now) + 1,
    currentSessionId: "s1",
  });
  expect(nextSessions.items).toMatchObject([{ id: "s2", current: false }]);
  await expect(
    store.listSessions(principal, {
      limit: 1,
      actor: "actor-3",
      cursor: requireCursor(sessions.nextCursor),
      nowMs: Date.parse(now) + 1,
    }),
  ).rejects.toThrow();
  expect(await store.revokeSession(principal, "s2", next)).toBe(true);
  expect(await store.revokeSession(principal, "s2", next)).toBe(true);
  expect(
    (await store.listSessions(principal, { limit: 10, nowMs: Date.parse(next) })).items.map(
      (session) => session.id,
    ),
  ).toEqual(["s1", "s3"]);
});

test("denied and expired login approvals never issue bearer credentials", async () => {
  const { store } = await setup();
  await store.createPendingLogin({
    id: "denied",
    clientName: "CLI",
    userCode: "DENY-CODE",
    pollSecretHash: "deny-hash",
    expiresAtMs: Date.parse("2026-12-05T00:00:00Z"),
    createdAt: now,
  });
  expect(await store.denyPendingLogin("denied")).toBe(true);
  expect(await store.collectApprovedLogin("denied", "deny-hash", Date.parse(now))).toMatchObject({
    id: "denied",
    status: "denied",
  });

  await store.createPendingLogin({
    id: "expires",
    clientName: "CLI",
    userCode: "EXP-CODE",
    pollSecretHash: "expire-hash",
    expiresAtMs: Date.parse(next),
    createdAt: now,
  });
  expect(
    await store.approvePendingLogin("expires", {
      principal,
      actor: null,
      label: null,
      sessionId: "expired-session",
      tokenHash: "expired-token",
      issuedTokenSealed: "expired-sealed",
      sessionCreatedAt: now,
      sessionExpiresAt: null,
      nowIso: now,
    }),
  ).toBe(true);
  const expired = await store.collectApprovedLogin(
    "expires",
    "expire-hash",
    Date.parse("2026-12-04T00:00:02.000Z"),
  );
  expect(expired).toMatchObject({ id: "expires", status: "expired" });
  expect(expired).not.toHaveProperty("issuedTokenSealed");
  expect(
    await store.collectApprovedLogin(
      "expires",
      "expire-hash",
      Date.parse("2026-12-04T00:00:03.000Z"),
    ),
  ).toMatchObject({ id: "expires", status: "expired" });
});

test("a final capture after unpaid metered overflow exhausts funds and starts replay retention", async () => {
  const { store } = await setup();
  const acceptedAt = Date.parse(now);
  const allowanceId = "bounded";
  await store.createAllowanceAndFundingAtomic({
    principal,
    allowanceId,
    attemptId: "open-bounded",
    method,
    asset: "USD",
    billingModel: "prepaid",
    status: "succeeded",
    amount: "5",
    nowIso: now,
    retainUntilMs: acceptedAt + 100,
    idempotency: idempotency("open-bounded-key", allowanceId, { responseKind: "allowance" }),
  });
  const binding = {
    offering: { id: "price", revision: "one" },
    allowanceId,
    asset: "USD",
    pricing: "metered" as const,
    exitGraceSeconds: 60,
  };
  await store.createResourceAtomic(createInput("meter", "meter", { billing: binding }));
  await completeNext(store);

  const opId = "create-queued";
  const record = idempotency("queued-action-key", opId, { retainUntilMs: acceptedAt + 10 });
  await store.createResourceAtomic(
    createInput("queued", "queued", {
      billing: binding,
      hold: { amount: "3", componentId: "setup" },
      retainUntilMs: record.retainUntilMs,
      idempotency: record,
    }),
  );
  const point = new Date(acceptedAt + 20).toISOString();
  await store.recordMeteredUsageAtomic({
    principal,
    allowanceId,
    id: "reading",
    dedupeKey: "reading",
    resourceUid: "meter",
    offering: binding.offering,
    asset: "USD",
    componentId: "calls",
    meter: "https://example.org/calls",
    quantity: "8",
    amount: "8",
    periodStart: now,
    periodEnd: point,
    recordedAt: point,
  });
  expect(await store.getAllowance(principal, allowanceId)).toMatchObject({
    status: "active",
    chargedAmount: "2",
    heldAmount: "3",
    availableAmount: "0",
    stoppedAt: null,
  });
  expect(await store.getOperation(principal, opId, acceptedAt + 20)).toBeNull();
  expect(
    (await store.getOperation(principal, opId, acceptedAt + 20, { ignoreRetention: true }))?.status,
  ).toBe("pending");
  expect((await store.checkIdempotency(principal, record.key, record, acceptedAt + 20)).kind).toBe(
    "hit",
  );

  const completedAt = acceptedAt + 30,
    expires = completedAt + 100;
  const completedIso = new Date(completedAt).toISOString();
  const claim = await store.claimNextPendingOperation(completedAt, 200, "capture-owner");
  expect(claim?.operation.id).toBe(opId);
  expect(
    await store.settleOperationSucceeded({
      opId,
      leaseToken: "capture-owner",
      nowMs: completedAt,
      nowIso: completedIso,
      replayWindowMs: 100,
      observed: {},
      output: {},
    }),
  ).toBe(true);
  expect(await store.getAllowance(principal, allowanceId)).toMatchObject({
    status: "exhausted",
    heldAmount: "0",
    chargedAmount: "5",
    stoppedAt: completedIso,
  });
  const deadline = new Date(completedAt + 60_000).toISOString();
  expect((await store.getResourceBilling(principal, "queued"))?.exitDeadline).toBe(deadline);
  expect((await store.getResourceBilling(principal, "meter"))?.exitDeadline).toBe(deadline);
  expect((await store.getOperation(principal, opId, expires - 1))?.settlement?.status).toBe(
    "captured",
  );
  expect(await store.getOperation(principal, opId, expires)).toBeNull();
  expect(await store.checkIdempotency(principal, record.key, record, expires - 1)).toMatchObject({
    kind: "hit",
    record: { retainUntilMs: expires, statusCode: 200 },
  });
  expect((await store.checkIdempotency(principal, record.key, record, expires)).kind).toBe("miss");
  const usage = await store.listUsageRecords({
    principal,
    allowanceId,
    kind: "action",
    limit: 5,
    nowMs: expires,
  });
  expect(usage.items).toEqual([
    expect.objectContaining({
      kind: "action",
      operationId: opId,
      componentId: "setup",
      amount: "3",
      meter: null,
      quantity: null,
      periodStart: null,
      periodEnd: null,
    }),
  ]);

  await store.recordReceipt({
    principal,
    allowanceId,
    id: "interim",
    kind: "invoice",
    issuedAt: next,
    asset: "USD",
    taxMode: "exclusive",
    subtotal: "2",
    taxAmount: "0.4",
    total: "2.4",
    url: null,
  });
  expect((await store.getAllowance(principal, allowanceId))?.billedAmount).toBe("2");
  const afterInvoice = await store.getBillingSummary(principal, {
    periodStart: next,
    periodEnd: new Date(Date.parse(next) + 1).toISOString(),
    asOf: next,
    latestReceiptsLimit: 1,
  });
  expect(afterInvoice.currencies).toEqual([
    {
      asset: "USD",
      estimatedSpend: "0",
      billedSpend: "2",
      availableBalance: "0",
      activeAllowances: 0,
    },
  ]);
});

test("closing an opening payment keeps its replay and refundable proceeds until rail reconciliation", async () => {
  const { store } = await setup();
  const at = Date.parse(now);
  const openKey = idempotency("open-race", "race", {
    responseKind: "allowance",
    retainUntilMs: at + 10,
  });
  await store.createAllowanceAndFundingAtomic({
    principal,
    allowanceId: "race",
    attemptId: "open",
    amount: "7",
    method,
    asset: "USD",
    billingModel: "prepaid",
    status: "pending",
    nowIso: now,
    retainUntilMs: at + 10,
    idempotency: openKey,
  });
  expect(await store.markFundingDispatchPossible(principal, "race", "open")).toBe(true);
  await store.requestCloseAllowanceAtomic({
    principal,
    allowanceId: "race",
    nowIso: next,
    stoppedAt: now,
    idempotency: idempotency("stop-race", "race", {
      responseKind: "allowance_close",
      createdAtMs: at + 1000,
      retainUntilMs: at + 1010,
    }),
  });
  const finish = {
    principal,
    allowanceId: "race",
    nowIso: next,
    replayWindowMs: 10,
    settlement: {
      settledAt: next,
      closeReason: "client_requested" as const,
      finalAmount: "0",
      taxAmount: "0",
      billedAmount: "0",
      refundedAmount: "0",
      receiptUrl: null,
    },
  };
  await expectProblem(store.finalizeCloseAllowanceAtomic(finish), "allowance-state-conflict");
  expect(await store.checkIdempotency(principal, openKey.key, openKey, at + 2000)).toMatchObject({
    kind: "hit",
    record: { statusCode: 402 },
  });
  expect(
    await store.confirmFundingAttemptAtomic({
      principal,
      allowanceId: "race",
      attemptId: "open",
      nowIso: next,
      replayWindowMs: 10,
    }),
  ).toBe(true);
  expect(await store.getAllowance(principal, "race")).toMatchObject({
    status: "closing",
    stoppedAt: now,
    availableAmount: "7",
    windowStartedAt: null,
  });
  await store.finalizeCloseAllowanceAtomic({
    ...finish,
    settlement: { ...finish.settlement, refundedAmount: "7" },
  });
  expect(await store.getAllowance(principal, "race")).toMatchObject({
    status: "closed",
    settlement: { refundedAmount: "7" },
  });
  expect(
    await store.confirmFundingAttemptAtomic({
      principal,
      allowanceId: "race",
      attemptId: "open",
      nowIso: next,
      replayWindowMs: 10,
    }),
  ).toBe(false);
});

test("exact action capture without unpaid overflow leaves an active Allowance", async () => {
  const { store } = await setup();
  await store.createAllowanceAndFundingAtomic({
    principal,
    allowanceId: "action",
    attemptId: "open",
    amount: "5",
    method,
    asset: "USD",
    billingModel: "prepaid",
    status: "succeeded",
    nowIso: now,
    retainUntilMs: Date.parse(next),
    idempotency: idempotency("action-funds", "action", { responseKind: "allowance" }),
  });
  await store.createResourceAtomic(
    createInput("exact-action", "exact-action", {
      billing: {
        offering: { id: "action", revision: "r1" },
        allowanceId: "action",
        asset: "USD",
        pricing: "metered",
        exitGraceSeconds: 60,
      },
      hold: { amount: "5", componentId: "create" },
    }),
  );
  await completeNext(store);
  expect(await store.getAllowance(principal, "action")).toMatchObject({
    status: "active",
    heldAmount: "0",
    chargedAmount: "5",
    availableAmount: "0",
    stoppedAt: null,
  });
  expect((await store.getResourceBilling(principal, "exact-action"))?.exitDeadline).toBeNull();
});

test("one measurement rolls back all segments on conflict and rounds once per interval", async () => {
  const { store } = await setup();
  const binding = {
    offering: { id: "rate", revision: "r1" },
    allowanceId: "metered",
    asset: "USD",
    pricing: "metered" as const,
    exitGraceSeconds: 10,
  };
  await store.createAllowanceAndFundingAtomic({
    principal,
    allowanceId: "metered",
    attemptId: "open",
    amount: "2",
    method,
    asset: "USD",
    billingModel: "prepaid",
    status: "succeeded",
    nowIso: now,
    retainUntilMs: Date.parse(next),
    idempotency: idempotency("meter-funds", "metered", { responseKind: "allowance" }),
  });
  await store.createResourceAtomic(createInput("partition", "partition", { billing: binding }));
  await completeNext(store);
  const segment = {
    principal,
    resourceUid: "partition",
    dedupeKey: "measure",
    id: "first",
    allowanceId: "metered",
    offering: binding.offering,
    componentId: "units",
    asset: "USD",
    meter: "https://example.test/units",
    quantity: "250",
    amount: "0.01",
    periodStart: now,
    periodEnd: next,
    recordedAt: next,
    tariff: { unitPrice: "0.007", unitQuantity: "1000", billingPrecision: 2 },
  };
  await expectProblem(
    store.recordMeteredUsageSegmentsAtomic(segment, [
      segment,
      { ...segment, id: "second", offering: { id: "absent", revision: "1" } },
    ]),
    "invalid-spec",
  );
  expect(await store.hasMeteredMeasurement(segment)).toBe(false);
  expect(await store.recordMeteredUsageSegmentsAtomic(segment, [segment])).toBe(true);
  const second = { ...segment, id: "another", dedupeKey: "another" };
  expect(await store.recordMeteredUsageSegmentsAtomic(second, [second])).toBe(true);
  expect(await store.recordMeteredUsageSegmentsAtomic(segment, [segment])).toBe(false);
  expect(await store.getAllowance(principal, "metered")).toMatchObject({ chargedAmount: "0.01" });
});

test("deployment admission serializes the Worker slot, selected Version and entry attachments", async () => {
  const { store } = await setup();
  const ref = (resourceUid: string) => ({ resourceUid });
  for (const uid of ["worker", "unrelated"]) {
    await store.createResourceAtomic(
      createInput(uid, uid, { form: EDGE_FORM_URLS.ModuleWorker, spec: {} }),
    );
    await completeNext(store);
  }
  await store.createResourceAtomic(
    createInput("version", "version", {
      form: EDGE_FORM_URLS.WorkerVersion,
      spec: { worker: ref("worker"), handlers: ["fetch"] },
      targetUids: ["worker"],
    }),
  );
  await completeNext(store);
  const deployment = (uid: string, worker = "worker") =>
    createInput(uid, uid, {
      form: EDGE_FORM_URLS.WorkerDeployment,
      spec: { worker: ref(worker), versions: [{ workerVersion: ref("version"), weight: 10000 }] },
      targetUids: [worker, "version"],
    });
  await expectProblem(
    store.createResourceAtomic(deployment("wrong-worker", "unrelated")),
    "dependency-conflict",
  );
  const race = await Promise.allSettled([
    store.createResourceAtomic(deployment("a")),
    store.createResourceAtomic(deployment("b")),
  ]);
  expect(race.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(race.find((r) => r.status === "rejected")).toMatchObject({
    reason: { problemName: "dependency-conflict" },
  });
  const winner = race[0]?.status === "fulfilled" ? "a" : "b";
  const claim = await store.claimNextPendingOperation(Date.parse(now), 1000, "publish");
  expect(claim?.operation.resourceUid).toBe(winner);
  expect(
    await store.settleOperationSucceeded({
      opId: `create-${winner}`,
      leaseToken: "publish",
      nowIso: now,
      nowMs: Date.parse(now),
      replayWindowMs: 1000,
      observed: { ready: true, active: true },
      output: {},
    }),
  ).toBe(true);
  await store.createResourceAtomic(
    createInput("endpoint", "endpoint", {
      form: EDGE_FORM_URLS.WorkerEndpoint,
      spec: { worker: ref("worker") },
      targetUids: ["worker"],
    }),
  );
  const remove = () =>
    store.deleteResourceAtomic({
      ...updateInput(winner, "remove-deployment"),
      idempotency: idempotency("remove-deployment", "remove-deployment"),
    });
  await expectProblem(remove(), "dependency-conflict");
  await completeNext(store);
  await expectProblem(remove(), "dependency-conflict");
  await store.deleteResourceAtomic({
    ...updateInput("endpoint", "remove-endpoint"),
    idempotency: idempotency("remove-endpoint", "remove-endpoint"),
  });
  await expectProblem(remove(), "dependency-conflict");
  await completeNext(store);
  expect((await remove()).action).toBe("delete");
  await expectProblem(
    store.createResourceAtomic(
      createInput("raced-endpoint", "raced-endpoint", {
        form: EDGE_FORM_URLS.WorkerEndpoint,
        spec: { worker: ref("worker") },
        targetUids: ["worker"],
      }),
    ),
    "dependency-conflict",
  );
});

test("collection reaching the database after expiry returns no bearer", async () => {
  const { store, sql } = await setup();
  const at = Date.now(),
    id = "late-collect";
  await store.createPendingLogin({
    id,
    clientName: "client",
    userCode: "late",
    pollSecretHash: "hash",
    expiresAtMs: at + 250,
    createdAt: new Date(at).toISOString(),
  });
  await store.approvePendingLogin(id, {
    principal,
    actor: null,
    label: null,
    sessionId: "late",
    tokenHash: "late-hash",
    issuedTokenSealed: "sealed",
    sessionCreatedAt: new Date(at).toISOString(),
    sessionExpiresAt: null,
    nowIso: new Date(at).toISOString(),
  });
  let delayed = false;
  const delayedStore = createTakoformV1Store({
    cursorKey,
    sql: {
      ...sql,
      async batch(statements) {
        if (!delayed && statements.some(({ sql }) => sql.includes("SET state='collected'"))) {
          delayed = true;
          await Bun.sleep(Math.max(0, at + 260 - Date.now()));
        }
        return sql.batch(statements);
      },
    },
  });
  expect(await delayedStore.collectApprovedLogin(id, "hash", Date.now())).toEqual({
    id,
    status: "expired",
  });
  expect(delayed).toBe(true);
  expect(await store.collectApprovedLogin(id, "hash", at)).toEqual({ id, status: "expired" });
});

test("a rejected provisional open remains an internal audit record", async () => {
  const { store, sql } = await setup();
  const allowanceId = "private-decline",
    attemptId = "declined-at-open";
  await store.createAllowanceAndFundingAtomic({
    principal,
    allowanceId,
    attemptId,
    nowIso: now,
    retainUntilMs: Date.parse(next),
    amount: "2",
    method,
    asset: "USD",
    billingModel: "prepaid",
    status: "pending",
    unpublished: true,
    idempotency: idempotency("decline-key", allowanceId, { responseKind: "allowance" }),
  });
  expect(await store.getAllowance(principal, allowanceId)).toBeNull();
  expect(await store.markFundingDispatchPossible(principal, allowanceId, attemptId)).toBe(true);
  expect(
    await store.failFundingAttemptAtomic({
      principal,
      allowanceId,
      attemptId,
      nowIso: next,
      replayWindowMs: 60_000,
      failureDetail: "Declined",
      immediateDecline: true,
    }),
  ).toBe(true);
  expect(
    await store.acknowledgePendingFunding({ principal, allowanceId, attemptId, nowIso: next }),
  ).toBe(false);
  expect(await store.getAllowance(principal, allowanceId)).toBeNull();
  expect(
    (await store.listAllowances({ principal, limit: 10, nowMs: Date.parse(next) })).items,
  ).toEqual([]);
  expect(
    (
      await store.getBillingSummary(principal, {
        asOf: next,
        periodStart: now,
        periodEnd: next,
        latestReceiptsLimit: 5,
      })
    ).currencies,
  ).toEqual([]);
  expect(
    await sql.query("SELECT status FROM tf_v1_allowance_fundings WHERE attempt_id=?", [attemptId]),
  ).toEqual([{ status: "failed" }]);
});

test("top-up admission and confirmation check the current method limits and cancellation uses processing time", async () => {
  const { store } = await setup();
  const allowanceId = "limits",
    at = Date.parse(now);
  await store.createAllowanceAndFundingAtomic({
    principal,
    allowanceId,
    attemptId: "open-limit",
    nowIso: now,
    retainUntilMs: at + 100,
    amount: "5",
    windowSeconds: 10,
    method,
    asset: "USD",
    billingModel: "prepaid",
    status: "succeeded",
    idempotency: idempotency("limit-key", allowanceId, { responseKind: "allowance" }),
  });
  const attempt = {
    principal,
    allowanceId,
    attemptId: "top-up",
    nowIso: now,
    retainUntilMs: at + 100,
    amount: "2",
    extendSeconds: 2,
  };
  const completion = { ...attempt, nowIso: next, replayWindowMs: 100 };
  await expectProblem(
    store.createFundingAttemptAtomic({ ...attempt, maxAmount: "6" }),
    "invalid-spec",
  );
  await expectProblem(
    store.createFundingAttemptAtomic({ ...attempt, maxWindowSeconds: 11 }),
    "invalid-spec",
  );
  await store.createFundingAttemptAtomic({ ...attempt, maxAmount: "7", maxWindowSeconds: 12 });
  await expectProblem(
    store.confirmFundingAttemptAtomic({ ...completion, maxAmount: "6" }),
    "invalid-spec",
  );
  await expectProblem(
    store.confirmFundingAttemptAtomic({ ...completion, maxWindowSeconds: 11 }),
    "invalid-spec",
  );
  await store.confirmFundingAttemptAtomic({ ...completion, maxAmount: "7", maxWindowSeconds: 12 });
  const pending = idempotency("cancel-me", "future", {
    responseKind: "allowance_funding",
    retainUntilMs: at + 100,
  });
  await store.createFundingAttemptAtomic({ ...attempt, attemptId: "future", idempotency: pending });
  const late = at + 50_000;
  await store.requestCloseAllowanceAtomic({
    principal,
    allowanceId,
    stoppedAt: new Date(at + 12_000).toISOString(),
    nowIso: new Date(late).toISOString(),
    idempotency: idempotency("delayed-close", allowanceId, {
      responseKind: "allowance_close",
      createdAtMs: late,
      retainUntilMs: late + 100,
    }),
  });
  expect(await store.markFundingDispatchPossible(principal, allowanceId, "future")).toBe(false);
  expect(await store.checkIdempotency(principal, pending.key, pending, late + 99)).toMatchObject({
    kind: "hit",
    record: { statusCode: 402, retainUntilMs: late + 100 },
  });
  expect(await store.checkIdempotency(principal, pending.key, pending, late + 100)).toMatchObject({
    kind: "miss",
  });
});

test("pending responses survive a concurrent original dispatch reporting a decline", async () => {
  const { store } = await setup();
  for (const opening of [true, false]) {
    const allowanceId = opening ? "open-ack" : "fund-ack",
      attemptId = opening ? "opening" : "funding";
    const key = idempotency(`ack-${allowanceId}`, opening ? allowanceId : attemptId, {
      responseKind: opening ? "allowance" : "allowance_funding",
    });
    await store.createAllowanceAndFundingAtomic({
      principal,
      allowanceId,
      attemptId: opening ? attemptId : "funding-source",
      nowIso: now,
      retainUntilMs: Date.parse(next),
      amount: "2",
      method,
      asset: "USD",
      billingModel: "prepaid",
      status: opening ? "pending" : "succeeded",
      unpublished: opening,
      idempotency: opening
        ? key
        : idempotency("ack-source", allowanceId, { responseKind: "allowance" }),
    });
    if (!opening)
      await store.createFundingAttemptAtomic({
        principal,
        allowanceId,
        attemptId,
        amount: "1",
        nowIso: now,
        retainUntilMs: Date.parse(next),
        idempotency: key,
      });
    expect(await store.markFundingDispatchPossible(principal, allowanceId, attemptId)).toBe(true);
    // An uncertain transport is acknowledged publicly without marking the downstream rail as reached.
    expect(
      await store.acknowledgePendingFunding({ principal, allowanceId, attemptId, nowIso: now }),
    ).toBe(true);
    expect(
      await store.failFundingAttemptAtomic({
        principal,
        allowanceId,
        attemptId,
        immediateDecline: true,
        failureDetail: "Declined",
        nowIso: next,
        replayWindowMs: 100,
      }),
    ).toBe(true);
    expect(await store.checkIdempotency(principal, key.key, key, Date.parse(next))).toMatchObject({
      kind: "hit",
      record: { statusCode: 402 },
    });
    expect(await store.getAllowance(principal, allowanceId)).not.toBeNull();
  }
});
