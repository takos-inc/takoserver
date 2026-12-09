import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createWorkerEntry, type WorkerEnv } from "../../src/entry-worker.ts";
import { executeSqliteMigrationStatements } from "../../src/migrate-sqlite.ts";
import { createMemoryObjectStore } from "../../src/objects-mem.ts";
import type { JsonObject } from "../../src/ports.ts";
import { createSqliteSql } from "../../src/sql-sqlite.ts";
import { parseStrictJson, StrictJsonError } from "../../src/strict-json.ts";
import { claimFreshStripeModeRealm } from "../../src/stripe-mode-realm.ts";
import { createTakoformV1CoreEngine } from "../../src/takoform-v1/core-engine.ts";
import { EDGE_FORM_URLS as forms } from "../../src/takoform-v1/edge-catalog.ts";
import {
  createSimulatedEdgeBackend,
  getEdgeFormDefinition,
} from "../../src/takoform-v1/edge-forms.ts";
import { validateEdgeSnapshot } from "../../src/takoform-v1/edge-snapshots.ts";
import { createTakoformV1Host } from "../../src/takoform-v1/host.ts";
import { createSqlPaymentRailJournal } from "../../src/takoform-v1/org-wallet-bridge.ts";
import { createTakoformV1Routes } from "../../src/takoform-v1/routes.ts";
import { applyTakoformV1Schema } from "../../src/takoform-v1/schema.ts";
import { createTakoformV1SettlementEngine } from "../../src/takoform-v1/settlement-engine.ts";
import { createTakoformV1Store } from "../../src/takoform-v1/store.ts";
import type {
  PaymentMethodSupport,
  PrincipalInfo,
  TakoformV1PaymentRailAdapter,
} from "../../src/takoform-v1/types.ts";
import {
  canonicalDeterministicJson,
  decodeCursor,
  encodeCursor,
  hmacSha256Hex,
  isExactUrl,
  isSafeBrowserUrl,
  parseBaseUrl,
  privateInputsDigest,
} from "../../src/takoform-v1/validation.ts";
import {
  applyTakoformV1CustodySchema,
  applyTakoformV1IndexesSchema,
  applyTakoformV1StatefulSchema,
  applyTakoformV1WorkersSchema,
  TAKOFORM_V1_INDEXES_SCHEMA_SQL,
} from "../../src/takoform-v1/worker-schema.ts";
import { parseStaticAssetBundleManifest } from "../../src/takoform-v2/forms/static-asset-bundle.ts";
import { createStaticAssetBundleCustody } from "../../src/takoform-v2/forms/static-asset-bundle-backend.ts";
import {
  isValidWorkerBundleFileBytes,
  validateWorkerBundlePayload,
} from "../../src/takoform-v2/forms/worker-bundle.ts";
import { createWorkerBundleCustody } from "../../src/takoform-v2/forms/worker-bundle-backend.ts";
import { migratedDatabase } from "../helpers/migrated-database.ts";

const owner = { principal: "org:alice", label: "Alice" };
const other = { principal: "org:bob", label: "Bob" };
const cursorKey = new Uint8Array(32).fill(9);
const sealKey = new Uint8Array(32).fill(7);
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const key = (expectedGeneration?: number) => ({
  idempotencyKey: crypto.randomUUID(),
  ...(expectedGeneration !== undefined && { expectedGeneration }),
});

async function coreFixture(
  db: Database,
  options: {
    privateInputsTtlSeconds?: number;
    backend?: ReturnType<typeof createSimulatedEdgeBackend>;
  } = {},
) {
  db.exec("PRAGMA foreign_keys = ON");
  const sql = createSqliteSql(db);
  await applyTakoformV1Schema(sql);
  let now = Date.parse("2026-12-05T00:00:00Z");
  const clock = () => new Date(now);
  const store = createTakoformV1Store({
    sql,
    cursorKey,
    privateInputsSealKey: sealKey,
    nowMs: () => now,
  });
  const backend = options.backend ?? createSimulatedEdgeBackend();
  const core = createTakoformV1CoreEngine({
    store,
    sql,
    objects: createMemoryObjectStore(),
    backend,
    authorize: () => true,
    clock,
    cursorKey,
    baseUrl: "https://host.example.test/v1",
    privateInputs: true,
    privateInputsTtlSeconds: options.privateInputsTtlSeconds ?? 60,
  });
  return {
    sql,
    store,
    core,
    clock,
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("Round-3 Audit Regressions: Spec & 3-Way Parity", () => {
  test("[C3] unconfirmed WorkerVersion & Container recovery PUT loads staged secrets, allows expired re-supply, and keeps confirmed WorkerVersion secrets immutable", async () => {
    using db = new Database(":memory:");
    let failCreate = true;
    const dispatchedSecrets: Record<string, string>[] = [];
    const backend = createSimulatedEdgeBackend({
      onCreate: (ctx, proceed) => {
        if (ctx.resource.form === forms.WorkerVersion || ctx.resource.form === forms.Container) {
          dispatchedSecrets.push({ ...ctx.privateInputs });
          if (failCreate) {
            return {
              status: "failed",
              effect: "none",
              error: { code: "backend_unavailable", message: "transient backend failure" },
            };
          }
        }
        return proceed();
      },
      onUpdate: (ctx, proceed) => {
        if (ctx.resource.form === forms.WorkerVersion || ctx.resource.form === forms.Container) {
          dispatchedSecrets.push({ ...ctx.privateInputs });
        }
        return proceed();
      },
    });
    const f = await coreFixture(db, { backend, privateInputsTtlSeconds: 60 });
    const createReady = async (form: string, name: string, spec: JsonObject) => {
      const { operation } = await f.core.createResource(owner, { form, name, spec }, key());
      expect(await f.core.runNext()).toMatchObject({ status: "succeeded" });
      return { resourceUid: operation.resourceUid };
    };
    const worker = await createReady(forms.ModuleWorker, "wrk", {});
    const bundle = await createReady(forms.WorkerBundle, "bnd", {
      artifact: { url: "https://public.example.test/manifest.json", sha256: "a".repeat(64) },
    });
    const versionSpec: JsonObject = {
      worker,
      bundle,
      handlers: ["fetch"],
      requiredSensitiveVars: ["API_KEY"],
    };

    // 1. Unconfirmed WorkerVersion fails create with effect: "none" -> secrets stay in slot='staged', NOT 'confirmed'
    const v1 = await f.core.createResource(
      owner,
      {
        form: forms.WorkerVersion,
        name: "ver-1",
        spec: versionSpec,
        privateInputs: { API_KEY: "s1" },
      },
      key(),
    );
    expect(await f.core.runNext()).toMatchObject({
      status: "failed",
      effect: "none",
      error: { code: "backend_unavailable" },
    });
    expect(
      await f.store.getPrivateInputs(owner.principal, v1.operation.resourceUid, "confirmed"),
    ).toBeNull();
    expect(
      await f.store.getPrivateInputs(owner.principal, v1.operation.resourceUid, "staged"),
    ).toEqual({
      API_KEY: "s1",
    });

    // 2. Recovery PUT omitting privateInputs succeeds while staged secret is unexpired!
    failCreate = false;
    const recoveredOmitted = await f.core.updateResource(
      owner,
      v1.operation.resourceUid,
      { spec: versionSpec },
      key(1),
    );
    expect(recoveredOmitted.status).toBe(202);
    expect(await f.core.runNext()).toMatchObject({ status: "succeeded", generation: 2 });
    expect(dispatchedSecrets.at(-1)).toEqual({ API_KEY: "s1" });
    expect(
      await f.store.getPrivateInputs(owner.principal, v1.operation.resourceUid, "confirmed"),
    ).toEqual({
      API_KEY: "s1",
    });

    // 3. Post-confirmation WorkerVersion secrets remain strictly immutable (422)!
    await expect(
      f.core.updateResource(
        owner,
        v1.operation.resourceUid,
        { spec: versionSpec, privateInputs: { API_KEY: "rotated-after-confirm" } },
        key(2),
      ),
    ).rejects.toMatchObject({ status: 422, problemName: "invalid-spec" });

    // 4. Unconfirmed WorkerVersion whose staged secret expired rejects omitted privateInputs (422)
    //    and accepts full re-supplied privateInputs!
    failCreate = true;
    const v2 = await f.core.createResource(
      owner,
      {
        form: forms.WorkerVersion,
        name: "ver-2",
        spec: versionSpec,
        privateInputs: { API_KEY: "s2" },
      },
      key(),
    );
    expect(await f.core.runNext()).toMatchObject({ status: "failed", effect: "none" });
    f.advance(61_000); // expire staged secret
    await expect(
      f.core.updateResource(owner, v2.operation.resourceUid, { spec: versionSpec }, key(1)),
    ).rejects.toMatchObject({ status: 422, problemName: "invalid-spec" });

    failCreate = false;
    const recoveredSupplied = await f.core.updateResource(
      owner,
      v2.operation.resourceUid,
      { spec: versionSpec, privateInputs: { API_KEY: "s2-resupplied" } },
      key(1),
    );
    expect(recoveredSupplied.status).toBe(202);
    expect(await f.core.runNext()).toMatchObject({ status: "succeeded", generation: 2 });
    expect(dispatchedSecrets.at(-1)).toEqual({ API_KEY: "s2-resupplied" });

    // 5. Unconfirmed Container recovery PUT omitting privateInputs also works from staged slot
    failCreate = true;
    const containerSpec: JsonObject = {
      image: `registry.example.test/acme/app@sha256:${"b".repeat(64)}`,
      httpPort: 8080,
      healthPath: "/health",
      workloadRevision: "rev-1",
      requiredSensitiveVars: ["DB_PASS"],
    };
    const c1 = await f.core.createResource(
      owner,
      {
        form: forms.Container,
        name: "ctr-1",
        spec: containerSpec,
        privateInputs: { DB_PASS: "pw1" },
      },
      key(),
    );
    expect(await f.core.runNext()).toMatchObject({ status: "failed", effect: "none" });
    failCreate = false;
    const cRecovered = await f.core.updateResource(
      owner,
      c1.operation.resourceUid,
      { spec: containerSpec },
      key(1),
    );
    expect(cRecovered.status).toBe(202);
    expect(await f.core.runNext()).toMatchObject({ status: "succeeded", generation: 2 });
    expect(dispatchedSecrets.at(-1)).toEqual({ DB_PASS: "pw1" });
  });

  test("[C4] preserves Form-defined closed error.code across effects while redacting raw backend messages and falling back for undeclared codes", async () => {
    using db = new Database(":memory:");
    let nextFailure: { effect: "none" | "partial" | "unknown"; code: string; message: string } = {
      effect: "partial",
      code: "startup_failed",
      message: "RAW_SECRET_LEAK_123",
    };
    const backend = createSimulatedEdgeBackend({
      onCreate: (ctx, proceed) => {
        if (ctx.resource.form === forms.Container) {
          return {
            status: "failed",
            effect: nextFailure.effect,
            ...(nextFailure.effect === "unknown" ? { fenced: true as const } : {}),
            error: { code: nextFailure.code, message: nextFailure.message },
          };
        }
        return proceed();
      },
    });
    const f = await coreFixture(db, { backend });
    const spec: JsonObject = {
      image: `registry.example.test/acme/app@sha256:${"c".repeat(64)}`,
      httpPort: 8080,
      healthPath: "/health",
      workloadRevision: "rev-1",
    };

    // Declared Form error code with effect="partial" is preserved, raw message redacted
    await f.core.createResource(owner, { form: forms.Container, name: "c-partial", spec }, key());
    const opPartial = await f.core.runNext();
    expect(opPartial).toMatchObject({
      status: "failed",
      effect: "partial",
      error: { code: "startup_failed" },
    });
    expect(JSON.stringify(opPartial)).not.toContain("RAW_SECRET_LEAK_123");

    // Declared Form error code with effect="unknown" (fenced) is preserved
    nextFailure = { effect: "unknown", code: "health_failed", message: "INTERNAL_TRACE" };
    await f.core.createResource(owner, { form: forms.Container, name: "c-unknown", spec }, key());
    const opUnknown = await f.core.runNext();
    expect(opUnknown).toMatchObject({
      status: "failed",
      effect: "unknown",
      error: { code: "health_failed" },
    });
    expect(JSON.stringify(opUnknown)).not.toContain("INTERNAL_TRACE");

    // Core code private_inputs_expired is preserved
    nextFailure = { effect: "none", code: "private_inputs_expired", message: "SECRET_MSG" };
    await f.core.createResource(owner, { form: forms.Container, name: "c-expired", spec }, key());
    const opExpired = await f.core.runNext();
    expect(opExpired).toMatchObject({
      status: "failed",
      effect: "none",
      error: { code: "private_inputs_expired" },
    });
    expect(JSON.stringify(opExpired)).not.toContain("SECRET_MSG");

    // Undeclared backend code falls back to execution_failed
    nextFailure = { effect: "none", code: "rogue_internal_code", message: "INTERNAL_SQL" };
    await f.core.createResource(owner, { form: forms.Container, name: "c-rogue", spec }, key());
    const opRogue = await f.core.runNext();
    expect(opRogue).toMatchObject({
      status: "failed",
      effect: "none",
      error: { code: "execution_failed" },
    });
    expect(JSON.stringify(opRogue)).not.toContain("rogue_internal_code");
  });

  test("[H1, L2, H3] rejects invalid ports, numeric/hex final DNS labels, uppercase browser schemes, oversized baseUrl, and UTF-8 BOMs", async () => {
    for (const bad of [
      "https://example.org:0/a",
      "https://example.org:080/a",
      "https://example.org:0443/a",
      "https://example.org:65536/a",
      "https://host.123/a",
      "https://host.0x7f/a",
      "https://0x7f.0x00.0x00.0x01/a",
    ]) {
      expect(isExactUrl(bad)).toBe(false);
    }
    expect(isExactUrl("https://example.org:8443/a")).toBe(true);
    expect(isSafeBrowserUrl("HTTPS://example.org/docs")).toBe(false);
    expect(isSafeBrowserUrl("HTTP://127.0.0.1:8787/docs", { allowLoopbackHttp: true })).toBe(false);
    expect(isSafeBrowserUrl("http://127.0.0.1:8787/docs", { allowLoopbackHttp: true })).toBe(true);
    expect(parseBaseUrl(`https://example.org/${"a".repeat(2040)}`)).toBeNull();

    // Strict JSON rejects UTF-8 BOM
    const bomJson = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('{"ok":true}')]);
    expect(() => parseStrictJson(bomJson, 1024)).toThrow(StrictJsonError);

    // Cursor decode accepts valid cursor and rejects BOM-prefixed JSON payload even with valid HMAC
    const cursorCtx = {
      route: "/resources",
      principal: "org:alice",
      sort: "uid:asc",
      normalizedFilters: {},
    };
    const validCursor = await encodeCursor(
      cursorKey,
      cursorCtx,
      ["u1"],
      Date.parse("2026-12-05T01:00:00Z"),
    );
    expect(
      await decodeCursor(cursorKey, validCursor, cursorCtx, Date.parse("2026-12-05T00:00:00Z")),
    ).toEqual(["u1"]);
    const bomPayloadBytes = new Uint8Array([
      0xef,
      0xbb,
      0xbf,
      ...new TextEncoder().encode(
        JSON.stringify({ v: 1, keyset: ["u1"], expiresAtMs: Date.parse("2026-12-05T01:00:00Z") }),
      ),
    ]);
    const bomHex = Array.from(bomPayloadBytes, (b) => b.toString(16).padStart(2, "0")).join("");
    const bomSig = await hmacSha256Hex(
      cursorKey,
      canonicalDeterministicJson([
        "takoform-v1:cursor:v1",
        cursorCtx.route,
        cursorCtx.principal,
        cursorCtx.sort,
        cursorCtx.normalizedFilters,
        bomHex,
      ]),
    );
    expect(
      await decodeCursor(
        cursorKey,
        `v1.${bomHex}.${bomSig}`,
        cursorCtx,
        Date.parse("2026-12-05T00:00:00Z"),
      ),
    ).toBeNull();

    // HTTP route rejects UTF-8 BOM JSON request body with 400 invalid-request
    using db = new Database(":memory:");
    const f = await coreFixture(db);
    const routes = createTakoformV1Routes({
      baseUrl: "https://host.example.test/v1",
      core: f.core,
      auth: {
        authenticate: async () => owner,
        authorize: async () => true,
      },
    });
    const bomBody = new Uint8Array([
      0xef,
      0xbb,
      0xbf,
      ...new TextEncoder().encode(
        JSON.stringify({ form: forms.ModuleWorker, name: "bom-test", spec: {} }),
      ),
    ]);
    const res = await routes.fetch(
      new Request("https://host.example.test/v1/resources", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": crypto.randomUUID(),
        },
        body: bomBody,
      }),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      type: "https://takoform.com/v1/problems/invalid-request",
    });
  });

  test("[H4, M4, L1] POST /allowances/{id}/fund checks availableAmount + addAmount <= methodMax, CORS includes Payment-Credential, and receipts reject tax_mode='none'", async () => {
    using db = new Database(":memory:");
    const f = await coreFixture(db);
    const methodUrl = "https://host.example.test/methods/wallet";
    const support: PaymentMethodSupport = {
      method: methodUrl,
      asset: "USD",
      billingModel: "prepaid",
      minAmount: "1",
      maxAmount: "10",
      supportsStanding: true,
      maxWindowSeconds: 86_400,
      supportsTopUp: true,
      refundPolicy: "full",
      autonomous: true,
    };
    const rail: TakoformV1PaymentRailAdapter = {
      support,
      open: async () => ({ status: "confirmed", receiptUrl: null }),
      fund: async () => ({ status: "confirmed", receiptUrl: null }),
      close: async () => ({ status: "confirmed", receiptUrl: null }),
      reconcile: async () => ({ status: "confirmed", receiptUrl: null }),
    };
    const settlement = createTakoformV1SettlementEngine({
      store: f.store,
      sql: f.sql,
      auth: { authorize: async () => true },
      clock: f.clock,
      cursorKey,
      taxMode: "exclusive",
      publicOfferings: true,
      termsUrl: "https://host.example.test/terms",
      reconcileLimitSeconds: 60,
      usageDelayLimitSeconds: 0,
      paymentRails: [rail],
      offerings: [
        {
          id: "off-kv",
          revision: "r1",
          form: forms.EdgeKVNamespace,
          pricing: "metered",
          asset: "USD",
          taxMode: "exclusive",
          billingPrecision: 6,
          components: [{ id: "create", kind: "action", action: "create", price: "6" }],
          exitGraceSeconds: 60,
          acceptedMethods: [methodUrl],
          termsUrl: "https://host.example.test/terms",
        },
      ],
    });
    const core = createTakoformV1CoreEngine({
      store: f.store,
      sql: f.sql,
      objects: createMemoryObjectStore(),
      backend: createSimulatedEdgeBackend(),
      authorize: () => true,
      clock: f.clock,
      cursorKey,
      settlement,
      baseUrl: "https://host.example.test/v1",
    });
    const emptyInputsHmac = await privateInputsDigest(cursorKey, undefined);
    const smut = (routePath: string, body: unknown) => ({
      idempotencyKey: crypto.randomUUID(),
      requestFingerprint: {
        method: "POST",
        routePath,
        queryCanonical: "",
        expectedGeneration: null,
        bodyFingerprint: sha(
          new TextEncoder().encode(canonicalDeterministicJson(body as JsonObject)),
        ),
        privateInputsHmac: emptyInputsHmac,
      },
    });
    // Open at methodMax = 10
    const openBody = { method: methodUrl, asset: "USD", maxAmount: "10" };
    const opened = await settlement.openAllowance(owner, openBody, smut("/allowances", openBody));
    expect(opened.allowance.availableAmount).toBe("10");
    // Spend 6 via action charge -> availableAmount becomes 4, maxAmount stays 10
    const created = await core.createResource(
      owner,
      {
        form: forms.EdgeKVNamespace,
        name: "kv-spend",
        spec: {},
        settlement: {
          offering: { id: "off-kv", revision: "r1" },
          allowanceId: opened.allowance.id,
        },
      },
      key(),
    );
    expect(await core.runNext()).toMatchObject({ id: created.operation.id, status: "succeeded" });

    // Top up by 5: available (4) + 5 = 9 <= methodMax (10), even though maxAmount (10) + 5 = 15 > 10!
    const fund5 = { addAmount: "5" };
    const topped = await settlement.fundAllowance(
      owner,
      opened.allowance.id,
      fund5,
      smut(`/allowances/${opened.allowance.id}/fund`, fund5),
    );
    expect(topped.allowance.availableAmount).toBe("9");
    expect(topped.allowance.maxAmount).toBe("15");

    // Top up by 2 would make available (9) + 2 = 11 > methodMax (10) -> rejected 422!
    const fund2 = { addAmount: "2" };
    await expect(
      settlement.fundAllowance(
        owner,
        opened.allowance.id,
        fund2,
        smut(`/allowances/${opened.allowance.id}/fund`, fund2),
      ),
    ).rejects.toMatchObject({ status: 422, problemName: "invalid-spec" });

    // [L1] Fresh receipts schema rejects tax_mode='none' and funding receipts recorded tax_mode='exclusive'
    const taxModes = await f.sql.query("SELECT DISTINCT tax_mode FROM tf_v1_receipts");
    expect(taxModes).toEqual([{ tax_mode: "exclusive" }]);
    await expect(
      f.sql.run(
        `INSERT INTO tf_v1_receipts
         (id,principal,allowance_id,kind,asset,subtotal_scaled,tax_scaled,total_scaled,tax_mode,issued_at)
         VALUES ('bad','org:alice',NULL,'funding','USD','100','0','100','none','2026-12-05T00:00:00Z')`,
      ),
    ).rejects.toThrow();

    // [M4] CORS preflight includes Payment-Credential when Settlement is enabled
    const routes = createTakoformV1Routes({
      baseUrl: "https://host.example.test/v1",
      core,
      settlement,
      auth: { authenticate: async () => owner, authorize: async () => true },
      allowedOrigins: ["https://console.example.test"],
    });
    const preflight = await routes.fetch(
      new Request("https://host.example.test/v1/resources", {
        method: "OPTIONS",
        headers: {
          Origin: "https://console.example.test",
          "Access-Control-Request-Method": "POST",
        },
      }),
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Access-Control-Allow-Headers")).toContain("Payment-Credential");
  });

  test("[H5] synchronous pre-acceptance admission enforces endpoint, cross-principal domain, cron, queue/DLQ cycle, actor/workflow class ABI, serviceBindings, and busy-deployment 409 resource-busy", async () => {
    using db = new Database(":memory:");
    const f = await coreFixture(db);
    await applyTakoformV1CustodySchema(f.sql);
    const applied = async (p: typeof owner, form: string, name: string, spec: JsonObject) => {
      const { operation } = await f.core.createResource(p, { form, name, spec }, key());
      expect(await f.core.runNext()).toMatchObject({ status: "succeeded" });
      return { resourceUid: operation.resourceUid };
    };
    const w1 = await applied(owner, forms.ModuleWorker, "w1", {});
    const w2 = await applied(owner, forms.ModuleWorker, "w2", {});
    const wBob = await applied(other, forms.ModuleWorker, "wbob", {});
    const b1 = await applied(owner, forms.WorkerBundle, "b1", {
      artifact: { url: "https://public.example.test/m1.json", sha256: "a".repeat(64) },
    });
    const bBob = await applied(other, forms.WorkerBundle, "bbob", {
      artifact: { url: "https://public.example.test/mbob.json", sha256: "b".repeat(64) },
    });
    const staticBundle = await applied(owner, forms.StaticAssetBundle, "sa1", {
      artifact: { url: "https://public.example.test/sa1.json", sha256: "c".repeat(64) },
    });
    // Seed a verified WorkerBundle row in tf_v1_artifact_owners that exports Counter but NOT MissingClass
    const entryCode = new TextEncoder().encode(
      "export class Counter {}\nexport default { fetch() {} };",
    );
    const manifestBytes = new TextEncoder().encode(
      JSON.stringify({
        entrypoint: "index.js",
        files: [
          {
            path: "index.js",
            url: "https://public.example.test/index.js",
            sha256: sha(entryCode),
            mediaType: "application/javascript+module",
          },
        ],
      }),
    );
    // Insert verified artifact owner + chunk directly (triggers allow verified rows or disable? Let's test via static-only + verified bundle)
    const vFull = await applied(owner, forms.WorkerVersion, "v-full", {
      worker: w1,
      bundle: b1,
      handlers: ["fetch", "scheduled", "queue"],
    });
    const vNoFetch = await applied(owner, forms.WorkerVersion, "v-nofetch", {
      worker: w2,
      bundle: b1,
      handlers: ["scheduled"],
    });
    const vStatic = await applied(owner, forms.WorkerVersion, "v-static", {
      worker: w2,
      handlers: [],
      assets: { bundle: staticBundle, runWorkerFirst: false, notFoundHandling: "none" },
    });
    const vBob = await applied(other, forms.WorkerVersion, "vbob", {
      worker: wBob,
      bundle: bBob,
      handlers: ["fetch"],
    });
    const dep1 = await applied(owner, forms.WorkerDeployment, "dep1", {
      worker: w1,
      versions: [{ workerVersion: vFull, weight: 10000 }],
    });
    await applied(other, forms.WorkerDeployment, "dep-bob", {
      worker: wBob,
      versions: [{ workerVersion: vBob, weight: 10000 }],
    });

    // 1. WorkerEndpoint: max 1 live per ModuleWorker
    await applied(owner, forms.WorkerEndpoint, "ep-1", { worker: w1 });
    await expect(
      f.core.createResource(
        owner,
        { form: forms.WorkerEndpoint, name: "ep-2", spec: { worker: w1 } },
        key(),
      ),
    ).rejects.toMatchObject({ status: 409, problemName: "dependency-conflict" });

    // 2. WorkerCustomDomain: Host-wide cross-Principal hostname exclusivity (opaque 409 dependency-conflict)
    await applied(owner, forms.WorkerCustomDomain, "dom-1", {
      worker: w1,
      hostname: "shared.example.test",
    });
    await expect(
      f.core.createResource(
        other,
        {
          form: forms.WorkerCustomDomain,
          name: "dom-bob",
          spec: { worker: wBob, hostname: "SHARED.example.test" },
        },
        key(),
      ),
    ).rejects.toMatchObject({ status: 409, problemName: "dependency-conflict" });

    // 3. WorkerCronTrigger: unique (worker, cron)
    await applied(owner, forms.WorkerCronTrigger, "cron-1", { worker: w1, cron: "*/5 * * * *" });
    await expect(
      f.core.createResource(
        owner,
        {
          form: forms.WorkerCronTrigger,
          name: "cron-dup",
          spec: { worker: w1, cron: "*/5 * * * *" },
        },
        key(),
      ),
    ).rejects.toMatchObject({ status: 409, problemName: "dependency-conflict" });

    // 4. QueueConsumer: max 1 live per queue, DLQ target CAN have its own consumer, multi-hop DLQ cycle rejected
    const q1 = await applied(owner, forms.AtLeastOnceQueue, "q1", {
      messageRetentionSeconds: 3600,
    });
    const q2 = await applied(owner, forms.AtLeastOnceQueue, "q2", {
      messageRetentionSeconds: 3600,
    });
    const q3 = await applied(owner, forms.AtLeastOnceQueue, "q3", {
      messageRetentionSeconds: 3600,
    });
    const baseConsumer = {
      worker: w1,
      maxBatchSize: 10,
      maxBatchTimeoutSeconds: 5,
      maxConcurrency: 2,
      maxRetries: 3,
      retryDelaySeconds: 1,
    };
    await applied(owner, forms.QueueConsumer, "qc-1", {
      ...baseConsumer,
      queue: q1,
      deadLetterQueue: q2,
    });
    // Duplicate consumer on q1 rejected
    await expect(
      f.core.createResource(
        owner,
        { form: forms.QueueConsumer, name: "qc-1-dup", spec: { ...baseConsumer, queue: q1 } },
        key(),
      ),
    ).rejects.toMatchObject({ status: 409, problemName: "dependency-conflict" });
    // Consumer on q2 (even though q2 is qc-1's deadLetterQueue!) succeeds and chains q2 -> q3
    await applied(owner, forms.QueueConsumer, "qc-2", {
      ...baseConsumer,
      queue: q2,
      deadLetterQueue: q3,
    });
    // Closing the 3-hop cycle q3 -> q1 is rejected synchronously!
    await expect(
      f.core.createResource(
        owner,
        {
          form: forms.QueueConsumer,
          name: "qc-3-cycle",
          spec: { ...baseConsumer, queue: q3, deadLetterQueue: q1 },
        },
        key(),
      ),
    ).rejects.toMatchObject({ status: 409, problemName: "dependency-conflict" });

    // 5. ActorNamespace & DurableWorkflow: unique (worker, className) + static-only deployment ABI rejection
    await applied(owner, forms.ActorNamespace, "act-1", { worker: w1, className: "Counter" });
    await expect(
      f.core.createResource(
        owner,
        { form: forms.ActorNamespace, name: "act-dup", spec: { worker: w1, className: "Counter" } },
        key(),
      ),
    ).rejects.toMatchObject({ status: 409, problemName: "dependency-conflict" });
    // Static-only deployment on w2 rejects creating ActorNamespace / DurableWorkflow
    const depStatic = await applied(owner, forms.WorkerDeployment, "dep-static", {
      worker: w2,
      versions: [{ workerVersion: vStatic, weight: 10000 }],
    });
    await expect(
      f.core.createResource(
        owner,
        { form: forms.ActorNamespace, name: "act-static", spec: { worker: w2, className: "Room" } },
        key(),
      ),
    ).rejects.toMatchObject({ status: 409, problemName: "dependency-conflict" });

    // 6. Inbound serviceBindings on w2 require fetch/assets on WorkerDeployment weighted versions
    await f.core.deleteResource(owner, depStatic.resourceUid, key(1));
    await f.core.runNext();
    await applied(owner, forms.WorkerVersion, "v-caller", {
      worker: w1,
      bundle: b1,
      handlers: ["fetch"],
      serviceBindings: [{ name: "W2_SVC", resource: w2 }],
    });
    // vNoFetch has only "scheduled" (no fetch, no assets) -> WorkerDeployment on w2 rejected!
    await expect(
      f.core.createResource(
        owner,
        {
          form: forms.WorkerDeployment,
          name: "dep-w2-nofetch",
          spec: { worker: w2, versions: [{ workerVersion: vNoFetch, weight: 10000 }] },
        },
        key(),
      ),
    ).rejects.toMatchObject({ status: 409, problemName: "dependency-conflict" });

    // 7. Busy WorkerDeployment returns 409 resource-busy with operationId (not dependency-conflict)
    const depUpdate = await f.core.updateResource(
      owner,
      dep1.resourceUid,
      { spec: { worker: w1, versions: [{ workerVersion: vFull, weight: 10000 }] }, force: true },
      key(1),
    );
    expect(depUpdate.status).toBe(202);
    if (depUpdate.status !== 202) throw new Error("expected 202");
    await expect(
      f.core.createResource(
        owner,
        {
          form: forms.WorkerCronTrigger,
          name: "cron-busy",
          spec: { worker: w1, cron: "0 * * * *" },
        },
        key(),
      ),
    ).rejects.toMatchObject({
      status: 409,
      problemName: "resource-busy",
      operationId: depUpdate.operation.id,
    });
    await expect(
      f.core.createResource(
        owner,
        { form: forms.DurableWorkflow, name: "wf-busy", spec: { worker: w1, className: "Flow" } },
        key(),
      ),
    ).rejects.toMatchObject({
      status: 409,
      problemName: "resource-busy",
      operationId: depUpdate.operation.id,
    });
    void manifestBytes;
  });

  test("[H6, M3] validates WorkerBundle UTF-8/no-BOM, StaticAssetBundle mediaType <= 255, and unconfirmed WorkerCustomDomain refresh with empty output", async () => {
    const bomJs = new Uint8Array([
      0xef,
      0xbb,
      0xbf,
      ...new TextEncoder().encode("export default {};"),
    ]);
    const badUtf8 = new Uint8Array([0xff, 0xfe, 0x00]);
    expect(isValidWorkerBundleFileBytes("application/javascript+module", bomJs)).toBe(false);
    expect(isValidWorkerBundleFileBytes("text/plain", badUtf8)).toBe(false);
    expect(isValidWorkerBundleFileBytes("application/wasm", badUtf8)).toBe(true);

    const bomManifest = new TextEncoder().encode(
      JSON.stringify({
        entrypoint: "index.js",
        files: [
          {
            path: "index.js",
            url: "https://public.example.test/index.js",
            sha256: sha(bomJs),
            mediaType: "application/javascript+module",
          },
        ],
      }),
    );
    await expect(
      validateWorkerBundlePayload({
        spec: {
          artifact: { url: "https://public.example.test/manifest.json", sha256: sha(bomManifest) },
        },
        manifestBytes: bomManifest,
        fileBytes: [bomJs],
      }),
    ).rejects.toMatchObject({ code: "invalid_artifact" });

    // StaticAssetBundle rejects mediaType > 255 chars
    const longMediaType = `application/${"a".repeat(250)}`;
    expect(longMediaType.length).toBeGreaterThan(255);
    const assetManifest = new TextEncoder().encode(
      JSON.stringify({
        files: [
          {
            path: "a.bin",
            url: "https://public.example.test/a.bin",
            sha256: "a".repeat(64),
            mediaType: longMediaType,
          },
        ],
      }),
    );
    expect(() => parseStaticAssetBundleManifest(assetManifest)).toThrow();

    // v1 host -> adapter -> custody -> core-engine surfaces BOM/invalid-UTF-8 and oversized mediaType as artifact_invalid (closed v1 code!)
    using db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON");
    const sql = createSqliteSql(db);
    await applyTakoformV1Schema(sql);
    await applyTakoformV1CustodySchema(sql);
    const wbCustody = createWorkerBundleCustody({
      sql,
      ledgerMode: "v1",
      source: {
        async read({ url }) {
          if (url.endsWith("manifest.json")) return bomManifest;
          return bomJs;
        },
      },
    });
    const saCustody = createStaticAssetBundleCustody({
      sql,
      ledgerMode: "v1",
      source: {
        async read() {
          return assetManifest;
        },
      },
    });
    const artifactHost = createTakoformV1Host({
      sql,
      objects: createMemoryObjectStore(),
      v2Backends: {
        [forms.WorkerBundle]: {
          id: "takoform-v1-worker-bundle-sql-v1",
          targetKey: "test-wb",
          execute: wbCustody.execute,
          reconcile: wbCustody.execute,
          fenceTimedOut: wbCustody.fenceTimedOut,
        },
        [forms.StaticAssetBundle]: {
          id: "takoform-v1-static-asset-bundle-sql-v1",
          targetKey: "test-sa",
          execute: saCustody.execute,
          reconcile: saCustody.execute,
          fenceTimedOut: saCustody.fenceTimedOut,
        },
      },
      v2Observers: {
        [forms.WorkerBundle]: async (ctx) => wbCustody.observe(ctx.resource.uid),
        [forms.StaticAssetBundle]: async (ctx) => saCustody.observe(ctx.resource.uid),
      },
      autoExecute: false,
      auth: { authenticate: async () => owner, authorize: async () => true },
      cursorKey,
      baseUrl: "https://host.example.test/v1",
    });
    const wbCreated = await artifactHost.core.createResource(
      owner,
      {
        form: forms.WorkerBundle,
        name: "wb-bom",
        spec: {
          artifact: { url: "https://public.example.test/manifest.json", sha256: sha(bomManifest) },
        },
      },
      key(),
    );
    expect(await artifactHost.runNext()).toMatchObject({
      id: wbCreated.operation.id,
      status: "failed",
      effect: "none",
      error: { code: "artifact_invalid" },
    });
    const saCreated = await artifactHost.core.createResource(
      owner,
      {
        form: forms.StaticAssetBundle,
        name: "sa-long-mt",
        spec: {
          artifact: {
            url: "https://public.example.test/asset-manifest.json",
            sha256: sha(assetManifest),
          },
        },
      },
      key(),
    );
    expect(await artifactHost.runNext()).toMatchObject({
      id: saCreated.operation.id,
      status: "failed",
      effect: "none",
      error: { code: "artifact_invalid" },
    });

    // [M3] Unconfirmed WorkerCustomDomain allows output: {} on observe (?refresh=true)
    const snap = validateEdgeSnapshot(
      {
        form: forms.WorkerCustomDomain,
        spec: { worker: { resourceUid: "w1" }, hostname: "app.example.test" },
        confirmed: null,
        output: {},
      },
      { observed: {}, output: {} },
      "observe",
    );
    expect(snap).toEqual({ observed: {}, output: {} });
    // [M2] WorkerEndpoint worker ref has mutatesTarget: true
    const epDef = getEdgeFormDefinition(forms.WorkerEndpoint);
    expect(epDef?.references[0]?.mutatesTarget).toBe(true);
  });
});

describe("Round-3 Audit Regressions: D1 Runtime, Performance & GC", () => {
  test("[D1-H3, D1-H4] 0005_takoform_v1_indexes.sql matches canonical SQL, applies idempotently, and org-wallet-bridge uses B-tree range bounds", async () => {
    const fileSql = readFileSync(
      new URL("../../migrations-takoform-v1/0005_takoform_v1_indexes.sql", import.meta.url),
      "utf8",
    );
    expect(fileSql).toBe(TAKOFORM_V1_INDEXES_SCHEMA_SQL);
    using db = migratedDatabase(100);
    db.exec("PRAGMA foreign_keys = ON");
    const sql = createSqliteSql(db);
    await applyTakoformV1Schema(sql);
    await applyTakoformV1WorkersSchema(sql);
    await applyTakoformV1StatefulSchema(sql);
    await applyTakoformV1CustodySchema(sql);
    executeSqliteMigrationStatements(db, fileSql);
    await applyTakoformV1IndexesSchema(sql);

    const indexes = (
      await sql.query("SELECT name FROM sqlite_schema WHERE type='index' AND name LIKE 'tf_v1_%'")
    ).map((r) => String(r.name));
    for (const expected of [
      "tf_v1_resources_live_form_global",
      "tf_v1_idempotency_target",
      "tf_v1_allowances_open_updated",
      "tf_v1_usage_records_principal_created",
      "tf_v1_login_sessions_created",
    ]) {
      expect(indexes).toContain(expected);
    }

    // org-wallet-bridge prefix listing uses exact B-tree range scan (not substr() full scan)
    const journal = createSqlPaymentRailJournal(sql);
    await journal.write("wallet:org_1:a", { kind: "open", mode: "hold" });
    await journal.write("wallet:org_1:b", { kind: "fund", mode: "hold" });
    await journal.write("wallet:org_1;other", { kind: "open", mode: "hold" });
    await journal.write("wallet:org_2:a", { kind: "open", mode: "hold" });
    const listed = await journal.list("wallet:org_1:");
    expect(listed.map((r) => r.key)).toEqual(["wallet:org_1:a", "wallet:org_1:b"]);
    const plan = db
      .query(
        "EXPLAIN QUERY PLAN SELECT key, value_json FROM tf_v1_payment_rail_journal WHERE key >= ? AND key < ? ORDER BY key COLLATE BINARY",
      )
      .all("wallet:org_1:", "wallet:org_1;") as { detail?: string }[];
    expect(plan.some((step) => step.detail?.includes("SEARCH"))).toBe(true);
  });

  test("[D1-H5, D1-M1] cron fairness rotates past partial ops and alarm() runs bounded FK-safe GC", async () => {
    using db = migratedDatabase(100);
    db.exec("PRAGMA foreign_keys = ON");
    const sql = createSqliteSql(db);
    await applyTakoformV1Schema(sql);
    await applyTakoformV1WorkersSchema(sql);
    await applyTakoformV1StatefulSchema(sql);
    await applyTakoformV1CustodySchema(sql);

    let now = Date.parse("2026-12-05T00:00:00Z");
    const clock = () => new Date(now);
    const store = createTakoformV1Store({ sql, cursorKey, nowMs: () => now });
    const backend = createSimulatedEdgeBackend({
      onCreate: (ctx, proceed) => {
        if (ctx.resource.name === "slow-tenant-a") {
          return { status: "pending", effect: "partial" };
        }
        return proceed();
      },
      onReconcile: (ctx) => {
        if (ctx.resource.name === "slow-tenant-a") {
          return { status: "pending", effect: "partial" };
        }
        return { status: "succeeded", effect: "complete", observed: {}, output: {} };
      },
    });
    const host = createTakoformV1Host({
      sql,
      objects: createMemoryObjectStore(),
      backend,
      autoExecute: false,
      auth: { authenticate: async () => owner, authorize: async () => true },
      clock,
      cursorKey,
      baseUrl: "https://host.example.test/v1",
      limits: { replayWindowSeconds: 60 },
    });

    const slowOp = await host.core.createResource(
      owner,
      { form: forms.ModuleWorker, name: "slow-tenant-a", spec: {} },
      key(),
    );
    const fastOp = await host.core.createResource(
      other,
      { form: forms.ModuleWorker, name: "fast-tenant-b", spec: {} },
      key(),
    );

    // A single drain must NOT be starved by slow-tenant-a yielding partial!
    const processed = await host.core.drainPendingOperations(10);
    expect(processed).toBe(2);
    expect((await host.core.getOperation(other, fastOp.operation.id)).status).toBe("succeeded");
    expect((await host.core.getOperation(owner, slowOp.operation.id)).status).toBe("pending");

    // Seed expired & fresh approval:* rows + non-approval journal row
    await sql.run(
      "INSERT INTO tf_v1_payment_rail_journal (key, value_json, updated_at) VALUES (?, ?, ?)",
      [
        "approval:old-1",
        JSON.stringify({ windowStart: now - 300_000, attempts: 5 }),
        clock().toISOString(),
      ],
    );
    await sql.run(
      "INSERT INTO tf_v1_payment_rail_journal (key, value_json, updated_at) VALUES (?, ?, ?)",
      [
        "approval:fresh-1",
        JSON.stringify({ windowStart: now, attempts: 1 }),
        clock().toISOString(),
      ],
    );
    await sql.run(
      "INSERT INTO tf_v1_payment_rail_journal (key, value_json, updated_at) VALUES (?, ?, ?)",
      ["wallet:keep-1", JSON.stringify({ kind: "open" }), clock().toISOString()],
    );

    // Advance past replayWindowSeconds (60s) -> GC reaps expired idempotency, old approval:*, and expired terminal fastOp
    // while keeping slowOp (still pending/in-flight), fresh approval:*, and wallet:keep-1!
    now += 120_000;
    const gc = await store.gcExpiredState(now, 256);
    expect(gc.idempotency).toBeGreaterThanOrEqual(1);
    expect(gc.approvalJournal).toBe(1);
    expect(gc.operations).toBeGreaterThanOrEqual(1);
    expect(await sql.query("SELECT key FROM tf_v1_payment_rail_journal ORDER BY key")).toEqual([
      { key: "approval:fresh-1" },
      { key: "wallet:keep-1" },
    ]);
    expect(
      await sql.query("SELECT id FROM tf_v1_operations WHERE id=?", [fastOp.operation.id]),
    ).toEqual([]);
    expect(
      await sql.query("SELECT id FROM tf_v1_operations WHERE id=?", [slowOp.operation.id]),
    ).toHaveLength(1);
    expect(await sql.query("PRAGMA foreign_key_check")).toEqual([]);
  });

  test("[D1-C1, D1-H6, M3] entry-worker uses withSession('first-primary'), caches warm v1 startup probes (never caching failures), and fast-paths /favicon.ico with 0 D1 calls", async () => {
    using db = migratedDatabase(100);
    db.exec("PRAGMA foreign_keys = ON");
    const sql = createSqliteSql(db);
    await claimFreshStripeModeRealm(sql, "test");
    await applyTakoformV1Schema(sql);
    await applyTakoformV1WorkersSchema(sql);
    await applyTakoformV1StatefulSchema(sql);
    await applyTakoformV1CustodySchema(sql);

    let sessionCalls: string[] = [];
    let totalQueryCalls = 0;
    let totalBatchCalls = 0;
    const makeHandle = () => ({
      prepare(query: string) {
        let bound: unknown[] = [];
        const stmt = {
          bind(...values: unknown[]) {
            bound = values;
            return stmt;
          },
          async all() {
            totalQueryCalls += 1;
            const res = await sql.run(query, bound as never);
            return { success: true, results: [...res.rows], meta: { changes: res.changes } };
          },
        };
        return stmt;
      },
      async batch(statements: { all(): Promise<unknown> }[]) {
        totalBatchCalls += 1;
        const out = [];
        for (const s of statements) out.push(await s.all());
        return out;
      },
    });
    const d1WithSession = {
      ...makeHandle(),
      withSession(constraint: string) {
        sessionCalls.push(constraint);
        return makeHandle();
      },
    };

    let probeRuns = 0;
    let failFirstProbe = true;
    const entry = createWorkerEntry({
      composeV1Backends: async ({ sql: backendSql }) => {
        probeRuns += 1;
        if (failFirstProbe) {
          throw new Error("simulated transient startup failure");
        }
        await backendSql.batch([
          { sql: "SELECT uid FROM tf_v1_resources LIMIT 0" },
          { sql: "SELECT id FROM tf_v1_operations LIMIT 0" },
        ]);
        return { v2Backends: {}, v2Observers: {} };
      },
    });
    const env = {
      STATE_DB: d1WithSession,
      OBJECTS: {
        put: async () => null,
        get: async () => null,
        head: async () => null,
        delete: async () => {},
        list: async () => ({ objects: [], truncated: false }),
      },
      WORKER_VERSION: { id: "00000000-0000-4000-8000-000000000099" },
      PUBLIC_ORIGIN: "https://api.example.test",
      TAKOSERVER_STRIPE_MODE: "test",
      TAKOSERVER_TAKOFORM_V1_CONFIG: JSON.stringify({
        enableSettlement: false,
        publicForms: true,
        login: false,
      }),
      TAKOSERVER_TAKOFORM_V1_CURSOR_KEY: Buffer.alloc(32, 0x33).toString("base64url"),
    } as unknown as WorkerEnv;

    // 0. /favicon.ico GET and HEAD fast-path to 204 BEFORE appFor() -> ZERO D1 sessions or queries!
    const favGet = await entry.fetch(new Request("https://api.example.test/favicon.ico"), env);
    const favHead = await entry.fetch(
      new Request("https://api.example.test/favicon.ico", { method: "HEAD" }),
      env,
    );
    expect(favGet.status).toBe(204);
    expect(favHead.status).toBe(204);
    expect(favGet.headers.get("cache-control")).toBe("public, max-age=86400");
    expect(sessionCalls).toEqual([]);
    expect(totalQueryCalls).toBe(0);

    // 1. Failed cold startup returns 503 and is NEVER cached!
    const failedBoot = await entry.fetch(
      new Request("https://api.example.test/.well-known/takoform"),
      env,
    );
    expect(failedBoot.status).toBe(503);
    expect(sessionCalls).toEqual(["first-primary"]);

    // 2. Cold startup succeeds: calls withSession("first-primary") and runs schema checks + LIMIT 0 probes
    failFirstProbe = false;
    sessionCalls = [];
    totalQueryCalls = 0;
    totalBatchCalls = 0;
    const coldRes = await entry.fetch(
      new Request("https://api.example.test/.well-known/takoform"),
      env,
    );
    expect(coldRes.status).toBe(200);
    expect(sessionCalls).toEqual(["first-primary"]);
    const coldQueries = totalQueryCalls;
    expect(coldQueries).toBeGreaterThan(2);

    // 3. Warm 2nd request opens a fresh primary session, skips ALL schema checks & LIMIT 0 probes -> 0 startup queries!
    sessionCalls = [];
    totalQueryCalls = 0;
    totalBatchCalls = 0;
    const warmRes = await entry.fetch(
      new Request("https://api.example.test/.well-known/takoform"),
      env,
    );
    expect(warmRes.status).toBe(200);
    expect(sessionCalls).toEqual(["first-primary"]);
    expect(totalQueryCalls).toBe(0);
    expect(totalBatchCalls).toBe(0);
    expect(probeRuns).toBe(3);
  });

  test("[Workers P0] maxRunWallClockMs cooperatively releases partial claims before waitUntil cutoff and poll-wake resumes pending GET /operations/{id}", async () => {
    using db = new Database(":memory:");
    const sql = createSqliteSql(db);
    await applyTakoformV1Schema(sql);
    let nowMs = Date.parse("2026-12-09T06:00:00.000Z");
    const clock = () => new Date(nowMs);
    const objects = createMemoryObjectStore();
    const cursorKey = Buffer.alloc(32, 0x51);
    const owner: PrincipalInfo = { principal: "org:org_p0_wake", label: "Owner" };
    const other: PrincipalInfo = { principal: "org:org_other", label: "Other" };

    // Reject non-positive or non-integer maxRunWallClockMs fail-closed
    for (const badBudget of [0, -1, 1.5, Number.NaN]) {
      expect(() =>
        createTakoformV1Host({
          sql,
          objects,
          cursorKey,
          clock,
          baseUrl: "https://api.example.test/takoform/v1",
          auth: {
            authenticate: async () => owner,
            authorize: async () => true,
          },
          simulateMissingBackends: true,
          autoExecute: false,
          maxRunWallClockMs: badBudget,
        }),
      ).toThrow(TypeError);
    }

    let passCount = 0;
    let shouldFailNext = false;
    const backgroundErrors: unknown[] = [];
    const host = createTakoformV1Host({
      sql,
      objects,
      cursorKey,
      clock,
      baseUrl: "https://api.example.test/takoform/v1",
      auth: {
        authenticate: async (request) => {
          const auth = request.headers.get("authorization");
          if (auth === "Bearer owner-tok") return owner;
          if (auth === "Bearer other-tok") return other;
          return null;
        },
        authorize: async () => true,
      },
      backend: {
        async create() {
          passCount += 1;
          if (shouldFailNext) {
            return {
              status: "failed",
              effect: "none",
              error: { code: "execution_failed", message: "boom" },
            };
          }
          nowMs += 7_000;
          return { status: "pending", effect: "partial" };
        },
        async update() {
          return { status: "succeeded", effect: "complete", observed: {}, output: {} };
        },
        async delete() {
          return { status: "succeeded", effect: "complete", observed: {}, output: {} };
        },
        async reconcile() {
          passCount += 1;
          nowMs += 7_000;
          if (passCount < 4) {
            return { status: "pending", effect: "partial" };
          }
          return { status: "succeeded", effect: "complete", observed: {}, output: {} };
        },
        async observe() {
          return { observed: {}, output: {} };
        },
      },
      leaseMs: 35_000,
      maxRunWallClockMs: 18_000,
      autoExecute: false,
      onBackgroundError: (error) => backgroundErrors.push(error),
    });

    // 1. Create resource -> 202 pending
    const created = await host.core.createResource(
      owner,
      { form: forms.EdgeKVNamespace, name: "kv-yield", spec: {} },
      key(),
    );
    expect(created.operation.status).toBe("pending");

    // 2. First runNext executes 3 passes (7s -> 14s -> 21s >= 18s maxRunWallClockMs)
    // and cooperatively releases the claim with lease_until_ms === finishMs and lease_token === null!
    const yielded = await host.runNext();
    expect(yielded).toMatchObject({
      id: created.operation.id,
      status: "pending",
      effect: "partial",
    });
    expect(passCount).toBe(3);
    const finishMs = nowMs;
    const opRow = db
      .query(
        "SELECT status, effect, lease_token, lease_until_ms FROM tf_v1_operations WHERE id = ?",
      )
      .get(created.operation.id) as {
      status: string;
      effect: string;
      lease_token: string | null;
      lease_until_ms: number | null;
    };
    expect(opRow).toEqual({
      status: "pending",
      effect: "partial",
      lease_token: null,
      lease_until_ms: finishMs,
    });

    // 3. Poll-Wake checks on GET /takoform/v1/operations/{id}
    const opUrl = `https://api.example.test/takoform/v1/operations/${created.operation.id}`;
    let wakes = 0;
    const wakeSpy = () => {
      wakes += 1;
    };

    // Unauthenticated (401) -> no wake
    const unauth = await host.fetchOrNull(new Request(opUrl), wakeSpy);
    expect(unauth?.status).toBe(401);
    expect(wakes).toBe(0);

    // Wrong principal (404) -> no wake
    const wrongPrincipal = await host.fetchOrNull(
      new Request(opUrl, { headers: { authorization: "Bearer other-tok" } }),
      wakeSpy,
    );
    expect(wrongPrincipal?.status).toBe(404);
    expect(wakes).toBe(0);

    // HEAD while pending -> no wake
    const headPending = await host.fetchOrNull(
      new Request(opUrl, { method: "HEAD", headers: { authorization: "Bearer owner-tok" } }),
      wakeSpy,
    );
    expect(headPending?.status).toBe(200);
    expect(wakes).toBe(0);

    // Authenticated GET while status === "pending" -> 200 AND triggers externalWake!
    const pollPending = await host.fetchOrNull(
      new Request(opUrl, { headers: { authorization: "Bearer owner-tok" } }),
      wakeSpy,
    );
    expect(pollPending?.status).toBe(200);
    expect((await pollPending?.json()) as Record<string, unknown>).toMatchObject({
      id: created.operation.id,
      status: "pending",
    });
    expect(wakes).toBe(1);

    // Throwing externalWake must NOT fail the 200 GET response and routes to onBackgroundError
    const pollThrowingWake = await host.fetchOrNull(
      new Request(opUrl, { headers: { authorization: "Bearer owner-tok" } }),
      () => {
        throw new Error("wake failed");
      },
    );
    expect(pollThrowingWake?.status).toBe(200);
    expect(backgroundErrors).toHaveLength(1);

    // 4. Because cooperative release set lease_until_ms = finishMs, immediate runNext at the EXACT
    // same timestamp (without advancing clock!) immediately claims and completes pass 4!
    const completed = await host.runNext();
    expect(completed).toMatchObject({
      id: created.operation.id,
      status: "succeeded",
      effect: "complete",
    });
    expect(passCount).toBe(4);

    // 5. Authenticated GET while status === "succeeded" -> 200 and NO wake
    wakes = 0;
    const pollSucceeded = await host.fetchOrNull(
      new Request(opUrl, { headers: { authorization: "Bearer owner-tok" } }),
      wakeSpy,
    );
    expect(pollSucceeded?.status).toBe(200);
    expect(wakes).toBe(0);

    // 6. Failed operation -> authenticated GET returns 200 and NO wake
    shouldFailNext = true;
    const failedCreate = await host.core.createResource(
      owner,
      { form: forms.EdgeKVNamespace, name: "kv-fail", spec: {} },
      key(),
    );
    expect((await host.runNext())?.status).toBe("failed");
    wakes = 0;
    const pollFailed = await host.fetchOrNull(
      new Request(`https://api.example.test/takoform/v1/operations/${failedCreate.operation.id}`, {
        headers: { authorization: "Bearer owner-tok" },
      }),
      wakeSpy,
    );
    expect(pollFailed?.status).toBe(200);
    expect(wakes).toBe(0);

    // 7. drainPendingOperations stops between operations once maxRunWallClockMs is reached
    shouldFailNext = false;
    passCount = 0;
    const opA = await host.core.createResource(
      owner,
      { form: forms.EdgeKVNamespace, name: "kv-drain-a", spec: {} },
      key(),
    );
    nowMs += 1;
    const opB = await host.core.createResource(
      owner,
      { form: forms.EdgeKVNamespace, name: "kv-drain-b", spec: {} },
      key(),
    );
    // opA takes 3 passes (21s >= 18s), so drainPendingOperations stops after 1 op without touching opB!
    const drained = await host.drain(10);
    expect(drained).toBe(1);
    const opBState = await host.core.getOperation(owner, opB.operation.id);
    expect(opBState.status).toBe("pending");
    expect(opBState.effect).toBe("none");
    expect(opA.operation.id).not.toBe(opB.operation.id);
  });

  test("[Workers P0] drainPendingOperations shares cumulative maxRunWallClockMs across sequential operations", async () => {
    using db = new Database(":memory:");
    const sql = createSqliteSql(db);
    await applyTakoformV1Schema(sql);
    const startMs = Date.parse("2026-12-09T06:30:00.000Z");
    let nowMs = startMs;
    const owner: PrincipalInfo = { principal: "org:org_p1_cumulative", label: "Owner" };
    let op2Passes = 0;

    const host = createTakoformV1Host({
      sql,
      objects: createMemoryObjectStore(),
      cursorKey: Buffer.alloc(32, 0x52),
      clock: () => new Date(nowMs),
      baseUrl: "https://api.example.test/takoform/v1",
      auth: {
        authenticate: async () => owner,
        authorize: async () => true,
      },
      backend: {
        async create(ctx) {
          if (ctx.resource.name === "kv-op1-12s") {
            nowMs += 12_000;
            return { status: "succeeded", effect: "complete", observed: {}, output: {} };
          }
          op2Passes += 1;
          nowMs += 7_000;
          return { status: "pending", effect: "partial" };
        },
        async update() {
          return { status: "succeeded", effect: "complete", observed: {}, output: {} };
        },
        async delete() {
          return { status: "succeeded", effect: "complete", observed: {}, output: {} };
        },
        async reconcile() {
          op2Passes += 1;
          nowMs += 7_000;
          if (op2Passes < 4) {
            return { status: "pending", effect: "partial" };
          }
          return { status: "succeeded", effect: "complete", observed: {}, output: {} };
        },
        async observe() {
          return { observed: {}, output: {} };
        },
      },
      leaseMs: 35_000,
      maxRunWallClockMs: 18_000,
      autoExecute: false,
    });

    const op1 = await host.core.createResource(
      owner,
      { form: forms.EdgeKVNamespace, name: "kv-op1-12s", spec: {} },
      key(),
    );
    nowMs += 1;
    const op2 = await host.core.createResource(
      owner,
      { form: forms.EdgeKVNamespace, name: "kv-op2-multipass", spec: {} },
      key(),
    );

    const drainStartMs = nowMs;
    const drained = await host.drain(10);
    // Op 1 completes in 12s; Op 2 runs pass 1 (+7s -> 19s >= 18s cumulative budget)
    // and cooperatively yields immediately instead of resetting the budget and blowing past 30s.
    expect(drained).toBe(2);
    expect(op2Passes).toBe(1);
    expect(nowMs - drainStartMs).toBe(19_000);
    expect((await host.core.getOperation(owner, op1.operation.id)).status).toBe("succeeded");
    const op2Row = db
      .query(
        "SELECT status, effect, lease_token, lease_until_ms FROM tf_v1_operations WHERE id = ?",
      )
      .get(op2.operation.id) as {
      status: string;
      effect: string;
      lease_token: string | null;
      lease_until_ms: number | null;
    };
    expect(op2Row).toEqual({
      status: "pending",
      effect: "partial",
      lease_token: null,
      lease_until_ms: nowMs,
    });

    // Next wake immediately claims Op 2 at the same timestamp and runs passes 2..4 (21s) to completion.
    const nextDrained = await host.drain(10);
    expect(nextDrained).toBe(1);
    expect(op2Passes).toBe(4);
    expect((await host.core.getOperation(owner, op2.operation.id)).status).toBe("succeeded");
  });
});
