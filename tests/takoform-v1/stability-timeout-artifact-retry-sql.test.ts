import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { controlErrorResponse } from "../../src/control.ts";
import { workerStartupFailureResponse } from "../../src/entry-worker.ts";
import { createMemoryObjectStore } from "../../src/objects-mem.ts";
import { SqlError } from "../../src/ports.ts";
import { createD1Sql } from "../../src/sql-d1.ts";
import { createD1HttpSql } from "../../src/sql-d1-http.ts";
import { classifySqlError } from "../../src/sql-error.ts";
import { createSqliteSql } from "../../src/sql-sqlite.ts";
import { EDGE_FORM_URLS } from "../../src/takoform-v1/edge-catalog.ts";
import { adaptV2BackendToV1 } from "../../src/takoform-v1/edge-forms.ts";
import { createTakoformV1Host } from "../../src/takoform-v1/host.ts";
import {
  applyTakoformV1ArtifactCustodySchema,
  createTakoformV1NativeBackends,
} from "../../src/takoform-v1/native-backends.ts";
import { applyTakoformV1Schema } from "../../src/takoform-v1/schema.ts";
import { createTakoformV2Engine } from "../../src/takoform-v2/engine.ts";
import { V2ArtifactSourceError } from "../../src/takoform-v2/forms/artifact-source.ts";
import {
  createV2PublicHttpsArtifactSource,
  type V2PublicOnlyArtifactFetch,
} from "../../src/takoform-v2/forms/public-https-artifact-source.ts";
import { createTakoformV2Routes } from "../../src/takoform-v2/routes.ts";
import type { V2Backend } from "../../src/takoform-v2/types.ts";

const OWNER = { principal: "org:stability", label: "Stability Org" };
const CURSOR_KEY = new Uint8Array(32).fill(11);
const BASE_URL = "https://host.example.test/apis/takoform.com/v1";
const MANIFEST_URL = "https://artifacts.example.com/worker/manifest.json";
const ENTRY_URL = "https://artifacts.example.com/worker/index.mjs";

function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function makeWorkerBundleArtifacts() {
  const fileBytes = new TextEncoder().encode(
    "export default { fetch() { return new Response('ok'); } };",
  );
  const fileDigest = sha256Hex(fileBytes);
  const manifestBytes = new TextEncoder().encode(
    JSON.stringify({
      entrypoint: "index.mjs",
      files: [
        {
          path: "index.mjs",
          url: ENTRY_URL,
          sha256: fileDigest,
          mediaType: "application/javascript+module",
        },
      ],
    }),
  );
  const manifestDigest = sha256Hex(manifestBytes);
  return { fileBytes, fileDigest, manifestBytes, manifestDigest };
}

async function createV1Db() {
  const db = new Database(":memory:");
  const sql = createSqliteSql(db);
  await applyTakoformV1Schema(sql);
  await applyTakoformV1ArtifactCustodySchema(sql);
  return { db, sql };
}

describe("Deliverable 1: Discovery operationTimeoutSeconds & honest target fencing", () => {
  test("advertises operationTimeoutSeconds when all registered v1 backends enforce target fencing", async () => {
    const { db, sql } = await createV1Db();
    try {
      const { fileBytes, manifestBytes } = makeWorkerBundleArtifacts();
      const source = createV2PublicHttpsArtifactSource({
        async fetchPublic(request) {
          if (request.url === MANIFEST_URL) return new Response(manifestBytes);
          if (request.url === ENTRY_URL) return new Response(fileBytes);
          return new Response(null, { status: 404 });
        },
      });
      const native = createTakoformV1NativeBackends({
        sql,
        targetKey: "fenced-artifacts-only",
        artifactSource: source,
      });
      const defaultHost = createTakoformV1Host({
        sql,
        objects: createMemoryObjectStore(),
        ...native,
        autoExecute: false,
        auth: { authenticate: async () => OWNER, authorize: async () => true },
        cursorKey: CURSOR_KEY,
        baseUrl: BASE_URL,
      });
      expect(defaultHost.discovery.limits.operationTimeoutSeconds).toBe(300);

      const discoveryResponse = await defaultHost.fetch(
        new Request("https://host.example.test/.well-known/takoform"),
      );
      expect(discoveryResponse.status).toBe(200);
      expect(await discoveryResponse.json()).toMatchObject({
        limits: { operationTimeoutSeconds: 300 },
      });

      const customHost = createTakoformV1Host({
        sql,
        objects: createMemoryObjectStore(),
        ...native,
        operationTimeoutSeconds: 420,
        autoExecute: false,
        auth: { authenticate: async () => OWNER, authorize: async () => true },
        cursorKey: CURSOR_KEY,
        baseUrl: BASE_URL,
      });
      expect(customHost.discovery.limits.operationTimeoutSeconds).toBe(420);
    } finally {
      db.close();
    }
  });

  test("omits operationTimeoutSeconds honestly when any registered backend lacks target fencing", async () => {
    const { db, sql } = await createV1Db();
    try {
      const source = createV2PublicHttpsArtifactSource({
        fetchPublic: async () => new Response(null, { status: 404 }),
      });
      const native = createTakoformV1NativeBackends({
        sql,
        targetKey: "mixed-fenced-and-external",
        artifactSource: source,
        kvStore: {
          create: async () => "ready",
          reconcileCreate: async () => "ready",
          delete: async () => "deleted",
          observe: async () => "absent",
        },
      });
      const host = createTakoformV1Host({
        sql,
        objects: createMemoryObjectStore(),
        ...native,
        autoExecute: false,
        auth: { authenticate: async () => OWNER, authorize: async () => true },
        cursorKey: CURSOR_KEY,
        baseUrl: BASE_URL,
      });
      expect(host.discovery.limits.operationTimeoutSeconds).toBeUndefined();
    } finally {
      db.close();
    }
  });

  test("adaptV2BackendToV1 only claims supportsTargetFencing when both flag and fenceTimedOut exist", () => {
    const base: V2Backend = {
      id: "custom-fenced-v1",
      targetKey: "target-1",
      execute: async () => ({ kind: "unknown" }),
      reconcile: async () => ({ kind: "unknown" }),
    };
    const observe = async () => ({ observed: {}, output: {} });

    expect(
      adaptV2BackendToV1({ ...base, supportsTargetFencing: true }, { observe })
        .supportsTargetFencing,
    ).toBeUndefined();
    expect(
      adaptV2BackendToV1({ ...base, fenceTimedOut: async () => true }, { observe })
        .supportsTargetFencing,
    ).toBeUndefined();
    expect(
      adaptV2BackendToV1(
        { ...base, supportsTargetFencing: true, fenceTimedOut: async () => true },
        { observe },
      ).supportsTargetFencing,
    ).toBe(true);
  });

  test("fences timed-out WorkerBundle create and delete operations honestly", async () => {
    const { db, sql } = await createV1Db();
    try {
      const { fileBytes, manifestBytes, manifestDigest } = makeWorkerBundleArtifacts();
      // Artifact SQL triggers compare op.lease_until_ms against SQLite's real clock,
      // so start the test clock at Date.now() + 60s and advance forward.
      let nowMs = Date.now() + 60_000;
      const clock = () => new Date(nowMs);
      const source = createV2PublicHttpsArtifactSource({
        async fetchPublic(request) {
          if (request.url === MANIFEST_URL) return new Response(manifestBytes);
          if (request.url === ENTRY_URL) return new Response(fileBytes);
          return new Response(null, { status: 404 });
        },
      });
      const native = createTakoformV1NativeBackends({
        sql,
        targetKey: "fenced-timeout-test",
        artifactSource: source,
        clock,
      });
      const host = createTakoformV1Host({
        sql,
        objects: createMemoryObjectStore(),
        ...native,
        clock,
        operationTimeoutSeconds: 5,
        leaseMs: 1_000,
        autoExecute: false,
        auth: { authenticate: async () => OWNER, authorize: async () => true },
        cursorKey: CURSOR_KEY,
        baseUrl: BASE_URL,
      });

      // 1. Dispatched create that stays unresolved past operationTimeoutSeconds is fenced as failed/unknown.
      const hungCreate = await host.core.createResource(
        OWNER,
        {
          form: EDGE_FORM_URLS.WorkerBundle,
          name: "fenced-create-timeout",
          spec: { artifact: { url: MANIFEST_URL, sha256: manifestDigest } },
        },
        { idempotencyKey: "stability-fence-create-timeout-0001" },
      );
      await sql.run(
        "UPDATE tf_v1_operations SET dispatch_possible = 1, lease_token = 'stale-create', lease_until_ms = ? WHERE id = ?",
        [nowMs + 500, hungCreate.operation.id],
      );
      nowMs += 6_000;
      expect(await host.runNext()).toMatchObject({
        id: hungCreate.operation.id,
        status: "failed",
        effect: "unknown",
        error: { code: "execution_failed" },
      });

      // 2. Create succeeds normally.
      const created = await host.core.createResource(
        OWNER,
        {
          form: EDGE_FORM_URLS.WorkerBundle,
          name: "fenced-bundle",
          spec: { artifact: { url: MANIFEST_URL, sha256: manifestDigest } },
        },
        { idempotencyKey: "stability-fence-create-0001" },
      );
      expect(await host.runNext()).toMatchObject({ id: created.operation.id, status: "succeeded" });

      // 3. Delete dispatched, owner still present, operation times out -> fenced failed/unknown.
      const del = await host.core.deleteResource(OWNER, created.operation.resourceUid, {
        idempotencyKey: "stability-fence-delete-0001",
        expectedGeneration: 1,
      });
      await sql.run(
        "UPDATE tf_v1_operations SET dispatch_possible = 1, lease_token = 'stale-lease', lease_until_ms = ? WHERE id = ?",
        [nowMs + 500, del.operation.id],
      );
      nowMs += 6_000;
      const fencedDelete = await host.runNext();
      expect(fencedDelete).toMatchObject({
        id: del.operation.id,
        status: "failed",
        effect: "unknown",
        error: { code: "execution_failed" },
      });

      // 4. Retry delete: owner already deleted before timeout -> reconciles succeeded (not falsely failed).
      const del2 = await host.core.deleteResource(OWNER, created.operation.resourceUid, {
        idempotencyKey: "stability-fence-delete-0002",
        expectedGeneration: 2,
      });
      await sql.run("DELETE FROM tf_v1_artifact_owners WHERE resource_uid = ?", [
        created.operation.resourceUid,
      ]);
      await sql.run(
        "UPDATE tf_v1_operations SET dispatch_possible = 1, lease_token = 'stale-lease-2', lease_until_ms = ? WHERE id = ?",
        [nowMs + 500, del2.operation.id],
      );
      nowMs += 6_000;
      const completedDelete = await host.runNext();
      expect(completedDelete).toMatchObject({
        id: del2.operation.id,
        status: "succeeded",
        effect: "complete",
      });
    } finally {
      db.close();
    }
  });
});

describe("Deliverable 2: Public HTTPS artifact fetch retries & bounded pending continuations", () => {
  const payload = new TextEncoder().encode("verified artifact bytes");
  const digest = sha256Hex(payload);
  const claim = {
    principal: OWNER.principal,
    space: "stability",
    url: MANIFEST_URL,
    sha256: digest,
    maxBytes: 4096,
  };

  test("retries transient HTTP 408/429/500/502/503/504, Retry-After, network errors, and stream resets within pass budget", async () => {
    for (const status of [408, 429, 500, 502, 503, 504] as const) {
      let calls = 0;
      const sleeps: number[] = [];
      let clockMs = 1_000_000;
      const source = createV2PublicHttpsArtifactSource({
        now: () => clockMs,
        random: () => 0.5,
        sleep: async (ms) => {
          sleeps.push(ms);
          clockMs += ms;
        },
        async fetchPublic() {
          calls++;
          if (calls <= 2) {
            return new Response(null, {
              status,
              ...(status === 429 ? { headers: { "retry-after": "1" } } : {}),
            });
          }
          return new Response(payload);
        },
      });
      expect(await source.read(claim)).toEqual(payload);
      expect(calls).toBe(3);
      if (status === 429) {
        expect(sleeps).toEqual([1_000, 1_000]);
      } else {
        expect(sleeps.length).toBe(2);
        expect(sleeps[0]).toBeGreaterThan(0);
        expect(sleeps[1]).toBeGreaterThanOrEqual(sleeps[0] ?? 0);
      }
    }

    // Network error + mid-stream body reset both retry transiently.
    let networkCalls = 0;
    let clockMs = 2_000_000;
    const netSource = createV2PublicHttpsArtifactSource({
      now: () => clockMs,
      random: () => 0,
      sleep: async (ms) => {
        clockMs += ms;
      },
      async fetchPublic() {
        networkCalls++;
        if (networkCalls === 1) throw new TypeError("network connection reset");
        if (networkCalls === 2) {
          return new Response(
            new ReadableStream<Uint8Array>({
              pull() {
                return Promise.reject(new Error("stream reset mid-body"));
              },
            }),
          );
        }
        return new Response(payload);
      },
    });
    expect(await netSource.read(claim)).toEqual(payload);
    expect(networkCalls).toBe(3);
  });

  test("stops retrying inside a pass when Retry-After exceeds remaining pass budget and marks error retryable", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const source = createV2PublicHttpsArtifactSource({
      timeoutMilliseconds: 15_000,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      async fetchPublic() {
        calls++;
        return new Response(null, { status: 429, headers: { "retry-after": "60" } });
      },
    });
    let caught: unknown;
    try {
      await source.read(claim);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(V2ArtifactSourceError);
    expect((caught as V2ArtifactSourceError).code).toBe("unavailable");
    expect((caught as V2ArtifactSourceError).retryable).toBe(true);
    expect(calls).toBe(1);
    expect(sleeps).toEqual([]);
  });

  test("RED LINE: fails immediately with ZERO retries on 400/401/403/404/410, redirects, SSRF/DNS refusal, oversized, and SHA-256 mismatch", async () => {
    for (const status of [301, 302, 307, 308, 400, 401, 403, 404, 410] as const) {
      let calls = 0;
      const source = createV2PublicHttpsArtifactSource({
        sleep: async () => {
          throw new Error("must not sleep on permanent failure");
        },
        async fetchPublic() {
          calls++;
          return new Response(null, { status });
        },
      });
      let caught: unknown;
      try {
        await source.read(claim);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(V2ArtifactSourceError);
      expect((caught as V2ArtifactSourceError).code).toBe("unavailable");
      expect((caught as V2ArtifactSourceError).retryable).toBe(false);
      expect(calls).toBe(1);
    }

    // DNS / SSRF transport refusal: zero retries.
    let dnsCalls = 0;
    const dnsSource = createV2PublicHttpsArtifactSource({
      sleep: async () => {
        throw new Error("must not sleep on DNS refusal");
      },
      async fetchPublic() {
        dnsCalls++;
        throw new Error("public artifact DNS refused");
      },
    });
    await expect(dnsSource.read(claim)).rejects.toMatchObject({
      code: "unavailable",
      retryable: false,
    });
    expect(dnsCalls).toBe(1);

    // Oversized payload: zero retries.
    let sizeCalls = 0;
    const sizeSource = createV2PublicHttpsArtifactSource({
      async fetchPublic() {
        sizeCalls++;
        return new Response(payload);
      },
    });
    await expect(sizeSource.read({ ...claim, maxBytes: 4 })).rejects.toMatchObject({
      code: "too_large",
      retryable: false,
    });
    expect(sizeCalls).toBe(1);

    // SHA-256 mismatch: zero retries.
    let hashCalls = 0;
    const hashSource = createV2PublicHttpsArtifactSource({
      async fetchPublic() {
        hashCalls++;
        return new Response(new TextEncoder().encode("tampered bytes"));
      },
    });
    await expect(hashSource.read(claim)).rejects.toMatchObject({
      code: "integrity_failure",
      retryable: false,
    });
    expect(hashCalls).toBe(1);

    // Embedder fetchPublic throwing non-retryable V2ArtifactSourceError (e.g., SSRF policy guard): 0 retries.
    let embedderCalls = 0;
    const embedderSource = createV2PublicHttpsArtifactSource({
      sleep: async () => {
        throw new Error("must not sleep on embedder non-retryable refusal");
      },
      async fetchPublic() {
        embedderCalls++;
        throw new V2ArtifactSourceError("unavailable", { retryable: false });
      },
    });
    await expect(embedderSource.read(claim)).rejects.toMatchObject({
      code: "unavailable",
      retryable: false,
    });
    expect(embedderCalls).toBe(1);

    // TLS certificate verification failures (direct code and nested cause): 0 retries.
    for (const tlsCode of [
      "CERT_HAS_EXPIRED",
      "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
      "SELF_SIGNED_CERT_IN_CHAIN",
      "DEPTH_ZERO_SELF_SIGNED_CERT",
      "ERR_TLS_CERT_ALTNAME_INVALID",
    ] as const) {
      let tlsCalls = 0;
      const tlsSource = createV2PublicHttpsArtifactSource({
        sleep: async () => {
          throw new Error("must not sleep on TLS cert verification failure");
        },
        async fetchPublic() {
          tlsCalls++;
          const root = Object.assign(new Error("TLS verification failed"), { code: tlsCode });
          throw new TypeError("fetch failed", { cause: root });
        },
      });
      await expect(tlsSource.read(claim)).rejects.toMatchObject({
        code: "unavailable",
        retryable: false,
      });
      expect(tlsCalls).toBe(1);
    }
  });

  test("negative Retry-After falls back to jittered backoff instead of 0ms tight retry", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    let clockMs = 3_000_000;
    const source = createV2PublicHttpsArtifactSource({
      now: () => clockMs,
      random: () => 0.5,
      sleep: async (ms) => {
        sleeps.push(ms);
        clockMs += ms;
      },
      async fetchPublic() {
        calls++;
        if (calls === 1) {
          return new Response(null, { status: 429, headers: { "retry-after": "-5" } });
        }
        return new Response(payload);
      },
    });
    expect(await source.read(claim)).toEqual(payload);
    expect(calls).toBe(2);
    expect(sleeps).toHaveLength(1);
    expect(sleeps[0]).toBeGreaterThan(0);
  });

  test("multi-file artifact-custody verify() yields cooperatively before exceeding pass wall-clock budget", async () => {
    const { db, sql } = await createV1Db();
    try {
      let nowMs = Date.now() + 60_000;
      const clock = () => new Date(nowMs);
      const blobs = new Map<string, Uint8Array>();
      const files: { path: string; url: string; sha256: string; mediaType: string }[] = [];
      for (let i = 0; i < 7; i += 1) {
        const url = `https://artifacts.example.com/multi/file-${i}.mjs`;
        const content = new TextEncoder().encode(`export const file${i} = ${i};\n`);
        blobs.set(url, content);
        files.push({
          path: `file-${i}.mjs`,
          url,
          sha256: sha256Hex(content),
          mediaType: "application/javascript+module",
        });
      }
      const manifestBytes = new TextEncoder().encode(
        JSON.stringify({ entrypoint: "file-0.mjs", files }),
      );
      const manifestDigest = sha256Hex(manifestBytes);
      blobs.set(MANIFEST_URL, manifestBytes);

      const seenUrls: string[] = [];
      const seenTimeouts: (number | undefined)[] = [];
      const source = {
        async read(input: {
          readonly principal: string;
          readonly space: string;
          readonly url: string;
          readonly sha256: string;
          readonly maxBytes: number;
          readonly timeoutMilliseconds?: number;
        }) {
          seenUrls.push(input.url);
          seenTimeouts.push(input.timeoutMilliseconds);
          // Manifest takes 1s; each file fetch takes 5.5s (so after manifest + 2 files = 12s,
          // remaining budget <= 2s and verify() must yield before starting file 2!).
          nowMs += input.url === MANIFEST_URL ? 1_000 : 5_500;
          const bytes = blobs.get(input.url);
          if (!bytes) throw new V2ArtifactSourceError("unavailable", { retryable: false });
          return bytes;
        },
      };
      const native = createTakoformV1NativeBackends({
        sql,
        targetKey: "multi-file-pass-budget",
        artifactSource: source,
        clock,
      });
      const host = createTakoformV1Host({
        sql,
        objects: createMemoryObjectStore(),
        ...native,
        clock,
        autoExecute: false,
        auth: { authenticate: async () => OWNER, authorize: async () => true },
        cursorKey: CURSOR_KEY,
        baseUrl: BASE_URL,
      });

      const created = await host.core.createResource(
        OWNER,
        {
          form: EDGE_FORM_URLS.WorkerBundle,
          name: "multi-file-budget-bundle",
          spec: { artifact: { url: MANIFEST_URL, sha256: manifestDigest } },
        },
        { idempotencyKey: "stability-multi-file-budget-0001" },
      );

      // Slice 1 fetches manifest + 2 files (elapsed = 12s >= 12s threshold), then yields cooperatively!
      const slice1 = await host.runNext();
      expect(slice1).toMatchObject({
        id: created.operation.id,
        status: "pending",
        reconciling: false,
        effect: "partial",
      });
      expect(seenUrls).toEqual([
        MANIFEST_URL,
        "https://artifacts.example.com/multi/file-0.mjs",
        "https://artifacts.example.com/multi/file-1.mjs",
      ]);
      // Remaining timeout passed to each subsequent file shrinks monotonically within 14s budget.
      expect(seenTimeouts[0]).toBe(14_000);
      expect(seenTimeouts[1]).toBe(13_000);
      expect(seenTimeouts[2]).toBe(7_500);

      // Subsequent slices resume from file-2 without re-fetching manifest/file-0/file-1 and finish succeeded.
      let finalOp = slice1;
      for (let step = 0; step < 5 && finalOp?.status === "pending"; step += 1) {
        finalOp = await host.runNext();
      }
      expect(finalOp).toMatchObject({
        id: created.operation.id,
        status: "succeeded",
        effect: "complete",
      });
      // Exact 8 unique fetches total (1 manifest + 7 files, zero duplicate fetches!).
      expect(seenUrls).toHaveLength(8);
    } finally {
      db.close();
    }
  });

  test("artifact-custody bounds pending continuations durably across restarts and fails terminally with artifact_unavailable", async () => {
    const { db, sql } = await createV1Db();
    try {
      const { fileBytes, manifestBytes, manifestDigest } = makeWorkerBundleArtifacts();
      let nowMs = Date.now() + 60_000;
      const clock = () => new Date(nowMs);

      const makeHost = (fetchPublic: V2PublicOnlyArtifactFetch) => {
        const source = createV2PublicHttpsArtifactSource({
          fetchPublic,
          maxRetries: 1,
          baseBackoffMilliseconds: 0,
        });
        const native = createTakoformV1NativeBackends({
          sql,
          targetKey: "bounded-continuation-target",
          artifactSource: source,
          clock,
        });
        return createTakoformV1Host({
          sql,
          objects: createMemoryObjectStore(),
          ...native,
          clock,
          autoExecute: false,
          auth: { authenticate: async () => OWNER, authorize: async () => true },
          cursorKey: CURSOR_KEY,
          baseUrl: BASE_URL,
        });
      };

      // Case A: Persistent 503 across 4 slices (1 initial + 3 durable continuations) -> terminal artifact_unavailable.
      let fetchesA = 0;
      const failFetch: V2PublicOnlyArtifactFetch = async () => {
        fetchesA++;
        return new Response(null, { status: 503 });
      };
      const hostA1 = makeHost(failFetch);
      const opA = (
        await hostA1.core.createResource(
          OWNER,
          {
            form: EDGE_FORM_URLS.WorkerBundle,
            name: "always-503-bundle",
            spec: { artifact: { url: MANIFEST_URL, sha256: manifestDigest } },
          },
          { idempotencyKey: "stability-artifact-503-0001" },
        )
      ).operation;

      // Slices 1..3 yield pending/partial cleanly (simulating fresh Worker isolate each slice!).
      for (const expectedAttempts of [1, 2, 3]) {
        const sliceHost = makeHost(failFetch);
        const step = await sliceHost.runNext();
        expect(step).toMatchObject({
          id: opA.id,
          status: "pending",
          reconciling: false,
          effect: "partial",
        });
        const journalRow = (
          await sql.query("SELECT value_json FROM tf_v1_payment_rail_journal WHERE key = ?", [
            `artifact-fetch-retry:${opA.id}`,
          ])
        )[0];
        expect(JSON.parse(String(journalRow?.value_json))).toMatchObject({
          attempts: expectedAttempts,
        });
        nowMs += 1_000;
      }

      // Slice 4 exhausts continuation budget -> terminal failed/none artifact_unavailable & journal cleaned up.
      const finalStep = await makeHost(failFetch).runNext();
      expect(finalStep).toMatchObject({
        id: opA.id,
        status: "failed",
        effect: "none",
        error: { code: "artifact_unavailable" },
      });
      // 4 slices * (1 initial + 1 retry) = 8 upstream fetches total.
      expect(fetchesA).toBe(8);
      expect(
        await sql.query("SELECT * FROM tf_v1_payment_rail_journal WHERE key = ?", [
          `artifact-fetch-retry:${opA.id}`,
        ]),
      ).toEqual([]);

      // Case B: Transient 503 on slices 1-2, recovers on slice 3 -> succeeds & cleans retry journal.
      let sliceCalls = 0;
      const recoveringFetch: V2PublicOnlyArtifactFetch = async (request) => {
        sliceCalls++;
        if (sliceCalls <= 4) return new Response(null, { status: 503 });
        if (request.url === MANIFEST_URL) return new Response(manifestBytes);
        if (request.url === ENTRY_URL) return new Response(fileBytes);
        return new Response(null, { status: 404 });
      };
      const opB = (
        await makeHost(recoveringFetch).core.createResource(
          OWNER,
          {
            form: EDGE_FORM_URLS.WorkerBundle,
            name: "recovering-503-bundle",
            spec: { artifact: { url: MANIFEST_URL, sha256: manifestDigest } },
          },
          { idempotencyKey: "stability-artifact-recover-0001" },
        )
      ).operation;
      expect(await makeHost(recoveringFetch).runNext()).toMatchObject({
        id: opB.id,
        status: "pending",
        effect: "partial",
      });
      nowMs += 1_000;
      expect(await makeHost(recoveringFetch).runNext()).toMatchObject({
        id: opB.id,
        status: "pending",
        effect: "partial",
      });
      nowMs += 1_000;
      expect(await makeHost(recoveringFetch).runNext()).toMatchObject({
        id: opB.id,
        status: "succeeded",
        effect: "complete",
      });
      expect(
        await sql.query("SELECT * FROM tf_v1_payment_rail_journal WHERE key = ?", [
          `artifact-fetch-retry:${opB.id}`,
        ]),
      ).toEqual([]);

      // Case C: Permanent 404 fails immediately on slice 1 with ZERO continuations and ZERO journal rows.
      let fetches404 = 0;
      const fetch404: V2PublicOnlyArtifactFetch = async () => {
        fetches404++;
        return new Response(null, { status: 404 });
      };
      const opC = (
        await makeHost(fetch404).core.createResource(
          OWNER,
          {
            form: EDGE_FORM_URLS.WorkerBundle,
            name: "permanent-404-bundle",
            spec: { artifact: { url: MANIFEST_URL, sha256: manifestDigest } },
          },
          { idempotencyKey: "stability-artifact-404-0001" },
        )
      ).operation;
      expect(await makeHost(fetch404).runNext()).toMatchObject({
        id: opC.id,
        status: "failed",
        effect: "none",
        error: { code: "artifact_unavailable" },
      });
      expect(fetches404).toBe(1);

      // Case D: SHA-256 mismatch fails immediately on slice 1 as artifact_invalid (0 retries, 0 continuations).
      let fetchesBadHash = 0;
      const fetchBadHash: V2PublicOnlyArtifactFetch = async () => {
        fetchesBadHash++;
        return new Response(new TextEncoder().encode("corrupt manifest"));
      };
      const opD = (
        await makeHost(fetchBadHash).core.createResource(
          OWNER,
          {
            form: EDGE_FORM_URLS.WorkerBundle,
            name: "bad-hash-bundle",
            spec: { artifact: { url: MANIFEST_URL, sha256: manifestDigest } },
          },
          { idempotencyKey: "stability-artifact-hash-0001" },
        )
      ).operation;
      expect(await makeHost(fetchBadHash).runNext()).toMatchObject({
        id: opD.id,
        status: "failed",
        effect: "none",
        error: { code: "artifact_invalid" },
      });
      expect(fetchesBadHash).toBe(1);

      // Case E: GC removes orphaned artifact-fetch-retry journal rows for settled/missing operations.
      await sql.run(
        "INSERT INTO tf_v1_payment_rail_journal (key, value_json, updated_at) VALUES (?, ?, ?)",
        [
          "artifact-fetch-retry:op_orphaned_1",
          JSON.stringify({ attempts: 2, updatedAtMs: nowMs }),
          new Date(nowMs).toISOString(),
        ],
      );
      await hostA1.store.gcExpiredState(nowMs, 64);
      expect(
        await sql.query("SELECT * FROM tf_v1_payment_rail_journal WHERE key = ?", [
          "artifact-fetch-retry:op_orphaned_1",
        ]),
      ).toEqual([]);
    } finally {
      db.close();
    }
  });
});

describe("Deliverable 3: Transient SQL/D1 overload normalization", () => {
  test("classifies busy/locked/overloaded/reset/timeout SQL errors as unavailable even when text contains 'check'", async () => {
    const transientMessages = [
      "SQLITE_BUSY: database is locked",
      "SQLITE_BUSY: database is locked (please check retry settings)",
      "SQLITE_LOCKED: database table is locked",
      "D1_ERROR: database is overloaded; please check back later",
      "D1_RESET: The database connection was reset",
      "D1_ERROR: Network connection lost",
      "D1_ERROR: Storage operation timed out",
      "D1_ERROR: Too many requests queued",
      "D1_ERROR: internal error",
    ];
    for (const message of transientMessages) {
      expect(classifySqlError(new Error(message)).code).toBe("unavailable");
      const d1 = createD1Sql({
        prepare: () => ({
          bind() {
            return this;
          },
          all: async () => {
            throw new Error(message);
          },
        }),
        batch: async () => {
          throw new Error(message);
        },
      });
      await expect(d1.query("SELECT 1")).rejects.toMatchObject({
        name: "SqlError",
        code: "unavailable",
      });
      await expect(d1.batch([{ sql: "SELECT 1" }])).rejects.toMatchObject({
        name: "SqlError",
        code: "unavailable",
      });
    }

    // Wrapped Error.cause (single hop, 3-hop nested, and circular) are inspected safely.
    const wrapped = new Error("D1_ERROR", {
      cause: new Error("SQLITE_BUSY: database is locked (check retry)"),
    });
    expect(classifySqlError(wrapped).code).toBe("unavailable");

    const deepBusy = new Error("D1 outer", {
      cause: new Error("layer 1", {
        cause: new Error("layer 2", {
          cause: Object.assign(new Error("inner locked"), { code: "SQLITE_BUSY" }),
        }),
      }),
    });
    expect(classifySqlError(deepBusy).code).toBe("unavailable");

    const deepConstraint = new Error("D1 outer", {
      cause: new Error("layer 1", {
        cause: new Error("constraint: immutable enrollment original"),
      }),
    });
    expect(classifySqlError(deepConstraint).code).toBe("constraint");

    const cycleA: Error & { cause?: unknown } = new Error("cyclic error A");
    const cycleB: Error & { cause?: unknown } = new Error("cyclic error B", { cause: cycleA });
    cycleA.cause = cycleB;
    expect(classifySqlError(cycleA).code).toBe("unavailable");

    // D1 HTTP adapter uses the same normalization.
    const d1Http = createD1HttpSql({
      accountId: "acc",
      databaseId: "db",
      authorize: () => "Bearer token",
      fetch: async () =>
        Response.json(
          {
            success: false,
            errors: [{ message: "D1_ERROR: database is overloaded; please check back later" }],
          },
          { status: 503 },
        ),
    });
    await expect(d1Http.query("SELECT 1")).rejects.toMatchObject({
      name: "SqlError",
      code: "unavailable",
    });
  });

  test("keeps permanent constraint violations, D1 trigger aborts, and SQL syntax/size/type errors non-retryable", async () => {
    for (const message of [
      "UNIQUE constraint failed: users.email",
      "CHECK constraint failed: amount >= 0",
      "D1_ERROR: CHECK constraint failed: timeout > 0",
      "D1_ERROR: CHECK constraint failed: timeout > 0: SQLITE_CONSTRAINT",
      "D1_ERROR: constraint: immutable enrollment original",
      "D1_ERROR: constraint: timeout_ms must be positive",
      "FOREIGN KEY constraint failed",
      "NOT NULL constraint failed: resources.name",
      "D1_ERROR: tf_v2_reference_target_unavailable: SQLITE_CONSTRAINT",
    ]) {
      expect(classifySqlError(new Error(message)).code).toBe("constraint");
    }

    for (const message of [
      'near "SELEC": syntax error',
      'D1_ERROR: near "FROM": syntax error: SQLITE_ERROR',
      "datatype mismatch",
      "wrong number of arguments to function json_extract()",
      "D1_TYPE_ERROR: Type 'undefined' not supported for value 'undefined'",
      "D1_ERROR: too many SQL variables",
      "D1_ERROR: string or blob too big: SQLITE_TOOBIG",
      "SQLITE_MISUSE: bad parameter or other API misuse",
      "SQLITE_MISMATCH: datatype mismatch",
      "SQLITE_RANGE: column index out of range",
    ]) {
      expect(classifySqlError(new Error(message)).code).toBe("invalid");
    }

    expect(
      classifySqlError(Object.assign(new Error("type mismatch"), { code: "D1_TYPE_ERROR" })).code,
    ).toBe("invalid");
    expect(
      classifySqlError(Object.assign(new Error("value oversized"), { code: "SQLITE_TOOBIG" })).code,
    ).toBe("invalid");

    // Real bun:sqlite syntax error -> SqlError("invalid"), and locked batch BEGIN IMMEDIATE -> SqlError("unavailable").
    using db = new Database(":memory:");
    const sql = createSqliteSql(db);
    await expect(sql.query("SELEC 1")).rejects.toMatchObject({
      name: "SqlError",
      code: "invalid",
    });

    const fakeLockedDb = {
      exec(statement: string) {
        if (statement === "BEGIN IMMEDIATE") {
          const err = new Error("database is locked") as Error & { code?: string };
          err.code = "SQLITE_BUSY";
          throw err;
        }
      },
      query() {
        return { all: () => [], get: () => ({ changes: 0 }) };
      },
    } as unknown as Database;
    const lockedSql = createSqliteSql(fakeLockedDb);
    await expect(lockedSql.batch([{ sql: "SELECT 1" }])).rejects.toMatchObject({
      name: "SqlError",
      code: "unavailable",
    });
  });

  test("maps SqlError('unavailable') to HTTP 503 + Retry-After: 1 across v1, v2, control, and Worker startup, keeping constraint/invalid as 500", async () => {
    // 1. Direct control plane
    const ctrlUnavailable = controlErrorResponse(
      new SqlError("unavailable", "D1_ERROR: database is overloaded"),
    );
    expect(ctrlUnavailable.status).toBe(503);
    expect(ctrlUnavailable.headers.get("retry-after")).toBe("1");
    expect(await ctrlUnavailable.json()).toMatchObject({ error: { code: "backend_unavailable" } });

    const ctrlConstraint = controlErrorResponse(
      new SqlError("constraint", "UNIQUE constraint failed: orgs.name"),
    );
    expect(ctrlConstraint.status).toBe(500);
    expect(ctrlConstraint.headers.get("retry-after")).toBeNull();

    const ctrlInvalid = controlErrorResponse(new SqlError("invalid", 'near "SELEC": syntax error'));
    expect(ctrlInvalid.status).toBe(500);
    expect(ctrlInvalid.headers.get("retry-after")).toBeNull();

    // 2. Worker startup failure
    const startupUnavailable = workerStartupFailureResponse(
      new SqlError("unavailable", "D1_RESET: The database connection was reset"),
    );
    expect(startupUnavailable.status).toBe(503);
    expect(startupUnavailable.headers.get("retry-after")).toBe("1");

    // 3. Takoform v1 HTTP routes
    const { db, sql } = await createV1Db();
    try {
      let v1InjectedError: SqlError | null = null;
      const proxySql = {
        query: (statement: string, params?: readonly (string | number | null | ArrayBuffer)[]) => {
          if (v1InjectedError) return Promise.reject(v1InjectedError);
          return sql.query(statement, params);
        },
        run: (statement: string, params?: readonly (string | number | null | ArrayBuffer)[]) => {
          if (v1InjectedError) return Promise.reject(v1InjectedError);
          return sql.run(statement, params);
        },
        batch: (statements: readonly { readonly sql: string }[]) => {
          if (v1InjectedError) return Promise.reject(v1InjectedError);
          return sql.batch(statements);
        },
      };
      const source = createV2PublicHttpsArtifactSource({
        fetchPublic: async () => new Response(null, { status: 404 }),
      });
      const v1Host = createTakoformV1Host({
        sql: proxySql,
        objects: createMemoryObjectStore(),
        ...createTakoformV1NativeBackends({
          sql: proxySql,
          targetKey: "http-503-test",
          artifactSource: source,
        }),
        autoExecute: false,
        auth: { authenticate: async () => OWNER, authorize: async () => true },
        cursorKey: CURSOR_KEY,
        baseUrl: BASE_URL,
      });

      v1InjectedError = new SqlError("unavailable", "D1_ERROR: database is overloaded");
      const v1Busy = await v1Host.fetch(new Request(`${BASE_URL}/resources`));
      expect(v1Busy.status).toBe(503);
      expect(v1Busy.headers.get("retry-after")).toBe("1");

      v1InjectedError = new SqlError("invalid", 'near "SELEC": syntax error');
      const v1Syntax = await v1Host.fetch(new Request(`${BASE_URL}/resources`));
      expect(v1Syntax.status).toBe(500);
      expect(v1Syntax.headers.get("retry-after")).toBeNull();

      v1InjectedError = new SqlError("constraint", "UNIQUE constraint failed");
      const v1Constraint = await v1Host.fetch(new Request(`${BASE_URL}/resources`));
      expect(v1Constraint.status).toBe(500);
      expect(v1Constraint.headers.get("retry-after")).toBeNull();
    } finally {
      db.close();
    }

    // 4. Takoform v2 HTTP routes
    let v2InjectedError: SqlError = new SqlError("unavailable", "SQLITE_BUSY: database is locked");
    const v2Engine = createTakoformV2Engine({
      sql: {
        query: () => Promise.reject(v2InjectedError),
        run: () => Promise.reject(v2InjectedError),
        batch: () => Promise.reject(v2InjectedError),
      },
      now: () => new Date("2026-12-09T11:00:00.000Z"),
      replayWindowSeconds: 3_600,
      leaseMilliseconds: 1_000,
      authorize: async () => true,
      forms: {},
    });
    const v2Routes = createTakoformV2Routes(v2Engine, {
      baseUrl: "https://host.example.test/apis/forms.takoform.com/v2",
      documentation: "https://docs.example.test/v2",
      authenticationDocumentation: "https://docs.example.test/auth",
      authenticationSchemes: ["Bearer"],
      maxRequestBytes: 65_536,
      maxPageSize: 50,
      replayWindowSeconds: 3_600,
      cursorSigningKey: CURSOR_KEY,
      authenticate: async () => ({ principal: OWNER.principal, access: "write" }),
    });

    const v2Busy = await v2Routes.fetch(
      new Request("https://host.example.test/apis/forms.takoform.com/v2/resources"),
    );
    expect(v2Busy?.status).toBe(503);
    expect(v2Busy?.headers.get("retry-after")).toBe("1");
    expect(await v2Busy?.json()).toMatchObject({ code: "temporarily_unavailable" });

    v2InjectedError = new SqlError("invalid", 'near "SELEC": syntax error');
    const v2Syntax = await v2Routes.fetch(
      new Request("https://host.example.test/apis/forms.takoform.com/v2/resources"),
    );
    expect(v2Syntax?.status).toBe(500);
    expect(v2Syntax?.headers.get("retry-after")).toBeNull();

    v2InjectedError = new SqlError("constraint", "CHECK constraint failed");
    const v2Constraint = await v2Routes.fetch(
      new Request("https://host.example.test/apis/forms.takoform.com/v2/resources"),
    );
    expect(v2Constraint?.status).toBe(500);
    expect(v2Constraint?.headers.get("retry-after")).toBeNull();
  });
});
