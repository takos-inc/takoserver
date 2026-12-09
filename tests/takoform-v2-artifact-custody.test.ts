import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { bytesDigest } from "../src/json.ts";
import { type Sql, SqlError } from "../src/ports.ts";
import { createSqliteSql } from "../src/sql-sqlite.ts";
import { createTakoformV2Engine } from "../src/takoform-v2/engine.ts";
import { createSqlArtifactCustody } from "../src/takoform-v2/forms/artifact-custody.ts";

const FORM = "https://forms.example.test/forms/CustodyProbe/0.2.0/source.md";
const MANIFEST_URL = "https://artifacts.example.test/probe/manifest.json";

async function runWithSmallLimits(files: readonly Uint8Array[]) {
  const db = new Database(":memory:");
  try {
    for (const name of [
      "0070_takoform_v2.sql",
      "0071_v2_sqlite_migration_set_custody.sql",
      "0072_v2_artifact_custody.sql",
      "0075_v2_artifact_progress.sql",
      "0081_v2_private_inputs.sql",
    ]) {
      db.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), "utf8"));
    }
    const sql = createSqliteSql(db);
    const fileEntries = await Promise.all(
      files.map(async (bytes, index) => ({
        url: `https://artifacts.example.test/probe/file-${index}`,
        sha256: (await bytesDigest(bytes)).slice(7),
      })),
    );
    const manifestBytes = new TextEncoder().encode(JSON.stringify({ files: fileEntries }));
    const manifestSha256 = (await bytesDigest(manifestBytes)).slice(7);
    const blobs = new Map<string, Uint8Array>([[MANIFEST_URL, manifestBytes]]);
    for (const [index, bytes] of files.entries()) {
      const entry = fileEntries[index];
      if (entry) blobs.set(entry.url, bytes);
    }
    const reads: { url: string; maxBytes: number }[] = [];
    const apply = createSqlArtifactCustody({
      sql,
      source: {
        async read({ url, maxBytes }) {
          reads.push({ url, maxBytes });
          const bytes = blobs.get(url);
          if (!bytes || bytes.byteLength > maxBytes) throw new Error("source read exceeds cap");
          return bytes;
        },
      },
      layout: "artifact-0072",
      formUrl: FORM,
      limits: { manifestBytes: 1024, fileBytes: 4, aggregateBytes: 4 },
      parseSpec: (spec) =>
        spec as unknown as { readonly artifact: { readonly url: string; readonly sha256: string } },
      parseManifest: (bytes) =>
        JSON.parse(new TextDecoder().decode(bytes)) as {
          files: { url: string; sha256: string }[];
        },
      validatePayload: async ({ fileBytes }) => ({
        observed: { fileCount: fileBytes.length },
        output: {},
      }),
      projectVerified: async ({ fileSizes }) => ({
        observed: { fileCount: fileSizes.length },
        output: {},
      }),
      invalidArtifact: () => new Error("invalid artifact"),
      invalidManifest: () => new Error("invalid manifest"),
      failureNoun: "Probe",
    });
    const engine = createTakoformV2Engine({
      sql,
      replayWindowSeconds: 3600,
      authorize: async () => true,
      forms: {
        [FORM]: {
          validateCreate() {},
          validateUpdate() {},
          backend: {
            id: "test-custody-small-cap-v1",
            targetKey: "test-sqlite",
            execute: apply.execute,
            reconcile: apply.execute,
          },
        },
      },
    });
    await engine.acceptCreate({
      principal: "alice",
      key: "small-custody-budget-0001",
      input: {
        form: FORM,
        space: "default",
        name: "probe",
        spec: { artifact: { url: MANIFEST_URL, sha256: manifestSha256 } },
      },
    });
    const result = await engine.runNext();
    const chunks = db
      .query(
        "SELECT file_index, length(bytes) AS bytes FROM tf_v2_artifact_chunks ORDER BY file_index",
      )
      .all();
    return { result, reads, chunks };
  } finally {
    db.close();
  }
}

test("aggregate byte budget caps each source read before staging, including zero-byte files", async () => {
  const three = new TextEncoder().encode("abc");
  const four = new TextEncoder().encode("abcd");
  const one = new TextEncoder().encode("x");

  const partialBudget = await runWithSmallLimits([three, three]);
  expect(partialBudget.result).toMatchObject({ status: "failed", effect: "none" });
  expect(partialBudget.reads.at(-1)?.maxBytes).toBe(1);
  expect(partialBudget.chunks).toHaveLength(0);

  const exhaustedBudget = await runWithSmallLimits([four, one]);
  expect(exhaustedBudget.result).toMatchObject({ status: "failed", effect: "none" });
  expect(exhaustedBudget.reads.at(-1)?.maxBytes).toBe(0);
  expect(exhaustedBudget.chunks).toHaveLength(0);

  const authorizedEmpty = await runWithSmallLimits([four, new Uint8Array(0)]);
  expect(authorizedEmpty.result).toMatchObject({ status: "succeeded", effect: "complete" });
  expect(authorizedEmpty.reads.at(-1)?.maxBytes).toBe(0);
  expect(authorizedEmpty.chunks).toEqual([
    { file_index: 0, bytes: 4 },
    { file_index: 1, bytes: 0 },
  ]);
});

async function createCustodyFixture(
  files: readonly Uint8Array[],
  options: {
    readonly wrapSql?: (base: Sql) => Sql;
    readonly limits?: {
      readonly manifestBytes: number;
      readonly fileBytes: number;
      readonly aggregateBytes: number;
    };
  } = {},
) {
  const db = new Database(":memory:");
  for (const name of [
    "0070_takoform_v2.sql",
    "0071_v2_sqlite_migration_set_custody.sql",
    "0072_v2_artifact_custody.sql",
    "0075_v2_artifact_progress.sql",
    "0081_v2_private_inputs.sql",
  ]) {
    db.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), "utf8"));
  }
  const baseSql = createSqliteSql(db);
  const sql = options.wrapSql ? options.wrapSql(baseSql) : baseSql;
  const fileEntries = await Promise.all(
    files.map(async (bytes, index) => ({
      url: `https://artifacts.example.test/probe/file-${index}`,
      sha256: (await bytesDigest(bytes)).slice(7),
    })),
  );
  const manifestBytes = new TextEncoder().encode(JSON.stringify({ files: fileEntries }));
  const manifestSha256 = (await bytesDigest(manifestBytes)).slice(7);
  const blobs = new Map<string, Uint8Array>([[MANIFEST_URL, manifestBytes]]);
  for (const [index, bytes] of files.entries()) {
    const entry = fileEntries[index];
    if (entry) blobs.set(entry.url, bytes);
  }
  const reads: string[] = [];
  const custody = createSqlArtifactCustody({
    sql,
    source: {
      async read({ url, maxBytes }) {
        reads.push(url);
        const bytes = blobs.get(url);
        if (!bytes || bytes.byteLength > maxBytes) throw new Error("source unavailable");
        return bytes;
      },
    },
    layout: "artifact-0072",
    formUrl: FORM,
    limits: options.limits ?? {
      manifestBytes: 1_048_576,
      fileBytes: 16_777_216,
      aggregateBytes: 134_217_728,
    },
    parseSpec: (spec) =>
      spec as unknown as { readonly artifact: { readonly url: string; readonly sha256: string } },
    parseManifest: (bytes) =>
      JSON.parse(new TextDecoder().decode(bytes)) as {
        files: { url: string; sha256: string }[];
      },
    validatePayload: async ({ fileBytes }) => ({
      observed: {
        fileCount: fileBytes.length,
        totalBytes: fileBytes.reduce((sum, b) => sum + b.byteLength, 0),
      },
      output: {},
    }),
    projectVerified: async ({ fileSizes }) => ({
      observed: {
        fileCount: fileSizes.length,
        totalBytes: fileSizes.reduce((sum, n) => sum + n, 0),
      },
      output: {},
    }),
    invalidArtifact: () => new Error("invalid artifact"),
    invalidManifest: () => new Error("invalid manifest"),
    failureNoun: "Probe",
  });
  let nowMs = Date.now();
  const engine = createTakoformV2Engine({
    sql: baseSql,
    now: () => new Date(nowMs),
    leaseMilliseconds: 1_000,
    replayWindowSeconds: 3600,
    authorize: async () => true,
    forms: {
      [FORM]: {
        validateCreate() {},
        validateUpdate() {},
        backend: {
          id: "test-custody-batched-v1",
          targetKey: "test-sqlite",
          execute: custody.execute,
          reconcile: custody.execute,
        },
      },
    },
  });
  const spec = { artifact: { url: MANIFEST_URL, sha256: manifestSha256 } };
  async function drive(id: string) {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const next = await engine.runNext();
      const op = await engine.getOperation({ principal: "alice", id });
      if (op.status === "succeeded" || op.status === "failed") return op;
      if (next === null || op.status === "reconciling") nowMs += 1_001;
    }
    throw new Error("Operation did not settle");
  }
  return {
    db,
    baseSql,
    custody,
    engine,
    spec,
    reads,
    blobs,
    advance: (ms: number) => {
      nowMs += ms;
    },
    drive,
  };
}

test("single-chunk staging pipelines atomic D1 batches, recovers cleanly after rollback, and rejects tampered readback", async () => {
  const files: Uint8Array[] = [
    new TextEncoder().encode("migration-0"),
    new Uint8Array(0), // empty file boundary
    new Uint8Array(65_536).fill(0x41), // exact 64 KiB single-chunk boundary
    ...Array.from({ length: 12 }, (_, i) => new TextEncoder().encode(`migration-${i + 3}`)),
  ];

  // 1. Verify dramatic round-trip reduction AND atomic rollback recovery on a pipelined batch failure
  let custodyRoundTrips = 0;
  let pipelinedBatches = 0;
  let injectFaultOnce = true;
  const f = await createCustodyFixture(files, {
    wrapSql: (base) => ({
      query(statement, params) {
        custodyRoundTrips += 1;
        return base.query(statement, params);
      },
      run(statement, params) {
        custodyRoundTrips += 1;
        return base.run(statement, params);
      },
      async batch(statements) {
        custodyRoundTrips += 1;
        // Identify a pipelined 4-statement batch [finishFile(i-1), beginFile(i), insertChunk(i), selectChunk(i)]
        if (
          statements.length === 4 &&
          statements[2]?.sql.includes("INSERT OR IGNORE INTO tf_v2_artifact_chunks")
        ) {
          pipelinedBatches += 1;
          if (injectFaultOnce && pipelinedBatches === 2) {
            injectFaultOnce = false;
            throw new SqlError("unavailable", "simulated atomic batch failure");
          }
        }
        return base.batch(statements);
      },
    }),
  });
  try {
    const accepted = await f.engine.acceptCreate({
      principal: "alice",
      key: "batched-single-chunk-recovery-01",
      input: { form: FORM, space: "default", name: "batched", spec: f.spec },
    });
    // First runNext hits the injected batch fault on file 2 -> rolls back file 1 finish + file 2 stage
    const first = await f.engine.runNext();
    expect(first).toMatchObject({ id: accepted.id, status: "reconciling", effect: "unknown" });
    const progressAtFault = f.db
      .query(
        "SELECT next_file_index, current_file_bytes FROM tf_v2_artifact_progress WHERE operation_id = ?",
      )
      .get(accepted.id) as { next_file_index: number; current_file_bytes: number | null };
    expect(progressAtFault).toEqual({ next_file_index: 1, current_file_bytes: 0 });
    const stagedIndicesAtFault = (
      f.db
        .query(
          "SELECT file_index FROM tf_v2_artifact_chunks WHERE resource_uid = ? ORDER BY file_index",
        )
        .all(accepted.resourceUid) as { file_index: number }[]
    ).map((r) => r.file_index);
    expect(stagedIndicesAtFault).toEqual([0, 1]);

    // Resume after lease expiry -> finishes all 15 files cleanly with far fewer round-trips than 5/file!
    f.advance(1_001);
    const settled = await f.drive(accepted.id);
    expect(settled).toMatchObject({ status: "succeeded", effect: "complete" });
    expect(pipelinedBatches).toBeGreaterThanOrEqual(8);
    expect(custodyRoundTrips).toBeLessThanOrEqual(36);
    const resource = await f.engine.getResource({ principal: "alice", uid: accepted.resourceUid });
    const read = await f.custody.readHeldVerified({
      targetResourceUid: accepted.resourceUid,
      principal: "alice",
      space: "default",
      expectedSpec: resource.spec,
      expectedObserved: resource.observed,
      stillAuthorized: async () => true,
    });
    expect(read.files).toEqual(files);
  } finally {
    f.db.close();
  }

  // 2. Tampered single-chunk readback bytes inside db.batch must fail closed without finalizing
  const tampered = await createCustodyFixture([new TextEncoder().encode("expected-bytes")], {
    wrapSql: (base) => ({
      query: (s, p) => base.query(s, p),
      run: (s, p) => base.run(s, p),
      async batch(statements) {
        const res = await base.batch(statements);
        if (statements.some((s) => s.sql.includes("SELECT chunk_index, bytes"))) {
          return res.map((entry, idx) =>
            statements[idx]?.sql.includes("SELECT chunk_index, bytes")
              ? {
                  ...entry,
                  rows: [{ chunk_index: 0, bytes: new TextEncoder().encode("tampered-bytes") }],
                }
              : entry,
          );
        }
        return res;
      },
    }),
  });
  try {
    const accepted = await tampered.engine.acceptCreate({
      principal: "alice",
      key: "batched-tampered-readback-01",
      input: { form: FORM, space: "default", name: "tampered", spec: tampered.spec },
    });
    const failed = await tampered.engine.runNext();
    expect(failed).toMatchObject({ id: accepted.id, status: "failed", effect: "none" });
    expect(tampered.db.query("SELECT * FROM tf_v2_artifact_owners").all()).toHaveLength(0);
  } finally {
    tampered.db.close();
  }
});

test("batched ensureFiles reads 35 files in 1 query, pages >80 chunks across multi-chunk files, and rejects corruption", async () => {
  // 1. 35 small files (Yurucommu migration scale) -> exactly 1 chunk query in readHeldVerified!
  const files35 = Array.from({ length: 35 }, (_, i) =>
    new TextEncoder().encode(`CREATE TABLE t_${i} (id INTEGER PRIMARY KEY);`),
  );
  let chunkQueries = 0;
  const f35 = await createCustodyFixture(files35, {
    wrapSql: (base) => ({
      query(statement, params) {
        if (statement.includes("FROM tf_v2_artifact_chunks")) chunkQueries += 1;
        return base.query(statement, params);
      },
      run: (s, p) => base.run(s, p),
      batch: (s) => base.batch(s),
    }),
  });
  try {
    const accepted = await f35.engine.acceptCreate({
      principal: "alice",
      key: "batched-read-35-files-01",
      input: { form: FORM, space: "default", name: "set35", spec: f35.spec },
    });
    expect((await f35.drive(accepted.id)).status).toBe("succeeded");
    const resource = await f35.engine.getResource({
      principal: "alice",
      uid: accepted.resourceUid,
    });
    f35.blobs.clear();
    chunkQueries = 0;
    const read = await f35.custody.readHeldVerified({
      targetResourceUid: accepted.resourceUid,
      principal: "alice",
      space: "default",
      expectedSpec: resource.spec,
      expectedObserved: resource.observed,
      stillAuthorized: async () => true,
    });
    expect(chunkQueries).toBe(1);
    expect(read.files).toEqual(files35);

    // Corrupt a byte in file 12 -> SHA-256 mismatch rejected fail-closed
    f35.db.exec("DROP TRIGGER tf_v2_artifact_chunk_immutable");
    f35.db
      .query(
        "UPDATE tf_v2_artifact_chunks SET bytes = ? WHERE resource_uid = ? AND file_index = 12 AND chunk_index = 0",
      )
      .run(new TextEncoder().encode("CORRUPTED"), accepted.resourceUid);
    await expect(
      f35.custody.readHeldVerified({
        targetResourceUid: accepted.resourceUid,
        principal: "alice",
        space: "default",
        expectedSpec: resource.spec,
        expectedObserved: resource.observed,
        stillAuthorized: async () => true,
      }),
    ).rejects.toThrow();

    // Restore file 12, then delete middle file 10 -> missing file rejected fail-closed
    f35.db
      .query(
        "UPDATE tf_v2_artifact_chunks SET bytes = ? WHERE resource_uid = ? AND file_index = 12 AND chunk_index = 0",
      )
      .run(files35[12] as Uint8Array, accepted.resourceUid);
    f35.db
      .query("DELETE FROM tf_v2_artifact_chunks WHERE resource_uid = ? AND file_index = 10")
      .run(accepted.resourceUid);
    await expect(
      f35.custody.readHeldVerified({
        targetResourceUid: accepted.resourceUid,
        principal: "alice",
        space: "default",
        expectedSpec: resource.spec,
        expectedObserved: resource.observed,
        stillAuthorized: async () => true,
      }),
    ).rejects.toThrow();
  } finally {
    f35.db.close();
  }

  // 2. Multi-page (>80 chunks) + mixed empty + multi-chunk (3 chunks = 135 KiB) files
  const multiChunkFile = new Uint8Array(65_536 * 2 + 5_000);
  for (let i = 0; i < multiChunkFile.byteLength; i += 1) multiChunkFile[i] = i & 0xff;
  const mixedFiles: Uint8Array[] = [
    new Uint8Array(0),
    multiChunkFile,
    ...Array.from({ length: 82 }, (_, i) => new TextEncoder().encode(`small-${i}`)),
  ];
  let mixedChunkQueries = 0;
  const fMixed = await createCustodyFixture(mixedFiles, {
    wrapSql: (base) => ({
      query(statement, params) {
        if (statement.includes("FROM tf_v2_artifact_chunks")) mixedChunkQueries += 1;
        return base.query(statement, params);
      },
      run: (s, p) => base.run(s, p),
      batch: (s) => base.batch(s),
    }),
  });
  try {
    const accepted = await fMixed.engine.acceptCreate({
      principal: "alice",
      key: "batched-read-mixed-multipage-01",
      input: { form: FORM, space: "default", name: "mixed84", spec: fMixed.spec },
    });
    expect((await fMixed.drive(accepted.id)).status).toBe("succeeded");
    const resource = await fMixed.engine.getResource({
      principal: "alice",
      uid: accepted.resourceUid,
    });
    fMixed.blobs.clear();
    mixedChunkQueries = 0;
    const read = await fMixed.custody.readHeldVerified({
      targetResourceUid: accepted.resourceUid,
      principal: "alice",
      space: "default",
      expectedSpec: resource.spec,
      expectedObserved: resource.observed,
      stillAuthorized: async () => true,
    });
    // 1 + 3 + 82 = 86 chunks -> ceil(86 / 80) = 2 chunk queries!
    expect(mixedChunkQueries).toBe(2);
    expect(read.files).toEqual(mixedFiles);

    // Delete middle chunk of multi-chunk file 1 -> rejected fail-closed
    fMixed.db
      .query(
        "DELETE FROM tf_v2_artifact_chunks WHERE resource_uid = ? AND file_index = 1 AND chunk_index = 1",
      )
      .run(accepted.resourceUid);
    await expect(
      fMixed.custody.readHeldVerified({
        targetResourceUid: accepted.resourceUid,
        principal: "alice",
        space: "default",
        expectedSpec: resource.spec,
        expectedObserved: resource.observed,
        stillAuthorized: async () => true,
      }),
    ).rejects.toThrow();
  } finally {
    fMixed.db.close();
  }
});
