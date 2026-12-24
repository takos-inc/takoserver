import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DurableHostState, partitionUsageParts } from "../scripts/conformance-harness-host.ts";
import { get, put } from "../src/storage/transaction.ts";

const HOST_SCRIPT = resolve(import.meta.dir, "../scripts/conformance-harness-host.ts");
const TOK_A = "tok-a";
const TOK_B = "tok-b";
const TOK_RO = "tok-ro";
const FORM_KV = "https://forms.publisher.example/key-value-entry/1.0.0";
const FORM_NOTE = "https://forms.publisher.example/immutable-note/1.0.0";
const METHOD_CORP_INVOICE = "https://payment-methods.example/corporate-invoice/1.0.0";
const METHOD_POSTPAID_CHECKOUT = "https://payment-methods.example/postpaid-checkout/1.0.0";
const PROBLEM_PREFIX = "https://takoform.com/v1/problems/";

const conformanceDir =
  [
    resolve(import.meta.dir, "../../takoform/conformance/v1"),
    resolve(import.meta.dir, "../../../takoform/conformance/v1"),
  ].find((dir) => existsSync(join(dir, "harness.mjs")) && existsSync(join(dir, "probe.mjs"))) ??
  null;

type HarnessInstance = {
  origin: string;
  adminOrigin: string;
  baseUrl: string;
  stateDir: string;
  start(): Promise<HarnessInstance>;
  stop(opts?: { removeState?: boolean }): Promise<void>;
  restart(): Promise<HarnessInstance>;
  waitForExit(timeoutMs?: number): Promise<{ code: number | null; signal: string | null }>;
  setFaults(point: string, count?: number): Promise<unknown>;
  advanceClock(advanceSeconds: number): Promise<{ now: string }>;
  getClock(): Promise<{ now: string }>;
  resolveTarget(operationId: string, outcome: "complete" | "none" | "partial"): Promise<unknown>;
  removeTarget(resourceUid: string): Promise<unknown>;
  delistForm(form: string): Promise<unknown>;
  bumpOffering(offeringId: string, opts?: { unitPrice?: string }): Promise<{ revision: string }>;
  recordUsage(input: {
    allowanceId?: string;
    resourceUid: string;
    componentId: string;
    quantity: string;
    periodStart: string;
    periodEnd: string;
    measurementId: string;
  }): Promise<unknown>;
  drainUsage(allowanceId: string): Promise<Record<string, unknown>>;
  runBillingCycle(input: { allowanceId: string; taxRate?: string }): Promise<unknown>;
  confirmCheckout(input: {
    allowanceId: string;
    attemptId?: string;
    taxAmount?: string;
  }): Promise<Record<string, unknown>>;
  getMovements(): Promise<{
    items: Array<{ key: string; kind: string; amount: string; asset: string }>;
  }>;
  startBrowserSession(input: {
    username: string;
    password: string;
  }): Promise<{ cookie: string; setCookie?: string }>;
};

type UpstreamHarnessModule = {
  ReferenceHostHarness: new (opts: Record<string, unknown>) => HarnessInstance;
  stopAllHosts: () => Promise<void>;
};

type ProbeReport = {
  ok: boolean;
  complete: boolean;
  passed: number;
  failed: number;
  skipped: number;
  cleanupFailures: unknown[];
  results: Array<{ id: string; status: string; error?: unknown; detail?: string }>;
  requirements: {
    executed: string[];
    failed: string[];
    partial: string[];
    untested: string[];
  };
};

type UpstreamProbeModule = {
  runCoreConformance: (opts: Record<string, unknown>) => Promise<ProbeReport>;
  runSettlementConformance: (opts: Record<string, unknown>) => Promise<ProbeReport>;
  freshKey: (prefix: string) => string;
  parseDecimal: (value: string) => bigint;
};

let upstreamHarness: UpstreamHarnessModule | null = null;
let upstreamProbe: UpstreamProbeModule | null = null;

if (conformanceDir) {
  upstreamHarness = (await import(
    pathToFileURL(join(conformanceDir, "harness.mjs")).href
  )) as UpstreamHarnessModule;
  upstreamProbe = (await import(
    pathToFileURL(join(conformanceDir, "probe.mjs")).href
  )) as UpstreamProbeModule;
}

async function apiJson(
  host: HarnessInstance,
  routePath: string,
  opts: {
    method?: string;
    token?: string | null;
    headers?: Record<string, string>;
    body?: unknown;
  } = {},
) {
  const method = opts.method ?? "GET";
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  const token = opts.token === undefined ? TOK_A : opts.token;
  if (token) headers.Authorization = `Bearer ${token}`;
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${host.baseUrl}${routePath}`, {
    method,
    headers,
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
  const text = await res.text();
  const json = text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : null;
  return { status: res.status, headers: res.headers, json, text };
}

function rawWireRequest(
  origin: string,
  rawPath: string,
  opts: { method?: string; headers?: Record<string, string>; rawBody?: string } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }> {
  const u = new URL(origin);
  return new Promise((resolveReq, rejectReq) => {
    const req = http.request(
      {
        hostname: u.hostname,
        port: Number(u.port),
        method: opts.method ?? "GET",
        path: rawPath,
        headers: opts.headers ?? {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on("end", () => {
          resolveReq({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", rejectReq);
    if (opts.rawBody !== undefined) req.write(opts.rawBody);
    req.end();
  });
}

async function adminRaw(adminOrigin: string, routePath: string, body: unknown) {
  const res = await fetch(`${adminOrigin}${routePath}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return {
    status: res.status,
    json: text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : null,
  };
}

async function waitTerminalOp(host: HarnessInstance, opId: string) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const r = await apiJson(host, `/operations/${opId}`);
    expect(r.status).toBe(200);
    if (r.json?.status !== "pending") return r.json as Record<string, unknown>;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 10));
  }
  throw new Error(`Timed out waiting for terminal Operation ${opId}`);
}

async function waitReconcilingOp(host: HarnessInstance, opId: string) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const r = await apiJson(host, `/operations/${opId}`);
    expect(r.status).toBe(200);
    if (r.json?.status === "pending" && r.json?.reconciling === true) {
      return r.json as Record<string, unknown>;
    }
    if (r.json?.status !== "pending") {
      throw new Error(`Operation ${opId} ended as ${String(r.json?.status)} before reconciling`);
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 10));
  }
  throw new Error(`Timed out waiting for reconciling Operation ${opId}`);
}

afterEach(async () => {
  if (upstreamHarness) {
    await upstreamHarness.stopAllHosts();
  }
});

describe("clean-room upstream conformance harness adapter", () => {
  test.if(conformanceDir !== null)(
    "boots, emits READY, and passes unmodified upstream probe.mjs Core + Settlement checks",
    async () => {
      if (!upstreamHarness || !upstreamProbe) {
        throw new Error("Upstream takoform/conformance/v1 checkout not found");
      }
      const corsOrigin = "https://spa.example";
      const host = new upstreamHarness.ReferenceHostHarness({
        hostScript: HOST_SCRIPT,
        settlement: true,
        login: true,
        privateInputs: true,
        corsOrigins: corsOrigin,
        execDelayMs: 0,
      });
      try {
        await host.start();
        expect(host.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
        expect(host.adminOrigin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

        const confirmCheckout = async (alw: {
          id: string;
          nextAction?: { url?: string } | null;
        }) => {
          const attemptId = alw.nextAction?.url?.split("/").pop();
          await host.confirmCheckout({ allowanceId: alw.id, attemptId });
        };

        const coreReport = await upstreamProbe.runCoreConformance({
          origin: host.origin,
          token: TOK_A,
          secondaryToken: TOK_B,
          readOnlyToken: TOK_RO,
          allowLocalHttp: true,
          disposable: true,
          corsOrigin,
          confirmCheckout,
          maxPollDelayMs: 10,
        });
        expect(coreReport.ok).toBe(true);
        expect(coreReport.failed).toBe(0);
        expect(coreReport.skipped).toBe(0);
        expect(coreReport.passed).toBe(14);
        expect(coreReport.cleanupFailures).toEqual([]);
        expect(coreReport.requirements.executed.length).toBe(28);
        expect(coreReport.requirements.failed).toEqual([]);
        expect(coreReport.requirements.partial).toEqual([]);
        // probe.mjs catalog includes 3 white-box-only Core requirements (covered by tests below).
        expect(coreReport.requirements.untested).toEqual([
          "CORE-OP-03",
          "CORE-PRIV-02",
          "CORE-RES-07",
        ]);

        const settlementReport = await upstreamProbe.runSettlementConformance({
          origin: host.origin,
          token: TOK_A,
          secondaryToken: TOK_B,
          readOnlyToken: TOK_RO,
          allowLocalHttp: true,
          disposable: true,
          corsOrigin: "https://browser.example",
          confirmCheckout,
          absentRevision: "rev-does-not-exist-999",
          maxPollDelayMs: 10,
        });
        expect(settlementReport.ok).toBe(true);
        expect(settlementReport.failed).toBe(0);
        expect(settlementReport.skipped).toBe(0);
        expect(settlementReport.passed).toBe(7);
        expect(settlementReport.cleanupFailures).toEqual([]);
        expect(settlementReport.requirements.executed.length).toBe(13);
        expect(settlementReport.requirements.failed).toEqual([]);
        expect(settlementReport.requirements.partial).toEqual([]);
        // probe.mjs catalog includes 3 white-box-only Settlement requirements (covered by tests below).
        expect(settlementReport.requirements.untested).toEqual([
          "SETT-ALW-05",
          "SETT-EXIT-01",
          "SETT-LEDGER-02",
        ]);
      } finally {
        await host.stop();
      }
    },
    15000,
  );

  test.if(conformanceDir !== null)(
    "drives HARNESS.md faults, virtual clock timeout, billing cycle, offering bump, delist, key_conflict, rate-limited, checkout replay, and browser hardening",
    async () => {
      if (!upstreamHarness || !upstreamProbe) {
        throw new Error("Upstream takoform/conformance/v1 checkout not found");
      }
      const { freshKey, parseDecimal } = upstreamProbe;
      const host = new upstreamHarness.ReferenceHostHarness({
        hostScript: HOST_SCRIPT,
        settlement: true,
        login: true,
        operationTimeout: 60,
        execDelayMs: 0,
      });
      try {
        await host.start();

        // 1. payment-decline returns 402 without registering Idempotency-Key; retry succeeds.
        const openKey = freshKey("h-open");
        await host.setFaults("payment-decline", 1);
        const declined = await apiJson(host, "/allowances", {
          method: "POST",
          headers: { "Idempotency-Key": openKey },
          body: {
            method: METHOD_CORP_INVOICE,
            asset: "USD",
            maxAmount: "10.00",
            windowSeconds: null,
          },
        });
        expect(declined.status).toBe(402);
        expect(declined.json?.type).toBe(`${PROBLEM_PREFIX}payment-failed`);

        const opened = await apiJson(host, "/allowances", {
          method: "POST",
          headers: { "Idempotency-Key": openKey },
          body: {
            method: METHOD_CORP_INVOICE,
            asset: "USD",
            maxAmount: "10.00",
            windowSeconds: null,
          },
        });
        expect(opened.status).toBe(200);
        const allowanceId = String(opened.json?.id);

        // 1b. rate-limited fault returns 429 with Retry-After without registering Idempotency-Key.
        const rlKey = freshKey("h-rl");
        await host.setFaults("rate-limited", 1);
        const rlRes = await apiJson(host, "/resources", {
          method: "POST",
          headers: { "Idempotency-Key": rlKey },
          body: {
            form: FORM_NOTE,
            name: "rl-note",
            spec: { text: "retry-after-429" },
            settlement: { offering: { id: "note-free", revision: "r1" }, allowanceId: null },
          },
        });
        expect(rlRes.status).toBe(429);
        expect(rlRes.json?.type).toBe(`${PROBLEM_PREFIX}rate-limited`);
        expect(rlRes.headers.get("retry-after")).toBeTruthy();

        const afterRl = await apiJson(host, "/resources", {
          method: "POST",
          headers: { "Idempotency-Key": rlKey },
          body: {
            form: FORM_NOTE,
            name: "rl-note",
            spec: { text: "retry-after-429" },
            settlement: { offering: { id: "note-free", revision: "r1" }, allowanceId: null },
          },
        });
        expect(afterRl.status).toBe(202);
        expect((await waitTerminalOp(host, String(afterRl.json?.id))).status).toBe("succeeded");

        // 2. execution-uncertain + virtual clock advance past operationTimeout fences with effect:unknown and releases hold at $0.
        await host.setFaults("execution-uncertain", 1);
        const createdUncertain = await apiJson(host, "/resources", {
          method: "POST",
          headers: { "Idempotency-Key": freshKey("h-unc") },
          body: {
            form: FORM_KV,
            name: "timeout-kv",
            spec: { key: "tk", value: "v" },
            settlement: { offering: { id: "kv-standard", revision: "r1" }, allowanceId },
          },
        });
        expect(createdUncertain.status).toBe(202);
        const opUnc = await waitReconcilingOp(host, String(createdUncertain.json?.id));
        expect(opUnc.effect).toBe("unknown");

        await host.advanceClock(65);
        const opTimedOut = await apiJson(host, `/operations/${String(opUnc.id)}`);
        expect(opTimedOut.status).toBe(200);
        expect(opTimedOut.json?.status).toBe("failed");
        expect(opTimedOut.json?.reconciling).toBe(false);
        expect(opTimedOut.json?.effect).toBe("unknown");

        const alwAfterTimeout = await apiJson(host, `/allowances/${allowanceId}`);
        expect(parseDecimal(String(alwAfterTimeout.json?.heldAmount))).toBe(0n);
        expect(parseDecimal(String(alwAfterTimeout.json?.chargedAmount))).toBe(0n);

        // 3. Create live KV, verify duplicate live (owner, key) fails with key_conflict, record usage, run billing/cycle.
        const createdLive = await apiJson(host, "/resources", {
          method: "POST",
          headers: { "Idempotency-Key": freshKey("h-live") },
          body: {
            form: FORM_KV,
            name: "live-kv",
            spec: { key: "lk", value: "v1" },
            settlement: { offering: { id: "kv-standard", revision: "r1" }, allowanceId },
          },
        });
        expect(createdLive.status).toBe(202);
        const opLive = await waitTerminalOp(host, String(createdLive.json?.id));
        expect(opLive.status).toBe("succeeded");
        const liveUid = String(opLive.resourceUid);

        const dupKeyCreate = await apiJson(host, "/resources", {
          method: "POST",
          headers: { "Idempotency-Key": freshKey("h-dup-key") },
          body: {
            form: FORM_KV,
            name: "live-kv-dup-key",
            spec: { key: "lk", value: "v2" },
            settlement: { offering: { id: "kv-standard", revision: "r1" }, allowanceId },
          },
        });
        expect(dupKeyCreate.status).toBe(202);
        const opDupKey = await waitTerminalOp(host, String(dupKeyCreate.json?.id));
        expect(opDupKey.status).toBe("failed");
        expect(opDupKey.effect).toBe("none");
        expect((opDupKey.error as { code?: string })?.code).toBe("key_conflict");

        const t0 = (await host.getClock()).now;
        await host.advanceClock(60);
        const t1 = (await host.getClock()).now;
        await host.recordUsage({
          allowanceId,
          resourceUid: liveUid,
          componentId: "storage",
          quantity: "10000000",
          periodStart: t0,
          periodEnd: t1,
          measurementId: "meas-harness-1",
        });
        // Identical measurementId replay is idempotent (no double charge).
        await host.recordUsage({
          allowanceId,
          resourceUid: liveUid,
          componentId: "storage",
          quantity: "10000000",
          periodStart: t0,
          periodEnd: t1,
          measurementId: "meas-harness-1",
        });

        await host.runBillingCycle({ allowanceId, taxRate: "0.10" });
        const alwBilled = await apiJson(host, `/allowances/${allowanceId}`);
        expect(parseDecimal(String(alwBilled.json?.chargedAmount))).toBe(parseDecimal("0.08"));
        expect(parseDecimal(String(alwBilled.json?.billedAmount))).toBe(parseDecimal("0.08"));
        expect(typeof alwBilled.json?.receiptUrl).toBe("string");

        // 4. Bump offering r1 -> r2 updating metered component unitPrice (not action component), delist FORM_KV.
        const bumped = await host.bumpOffering("kv-standard", { unitPrice: "0.000014" });
        expect(bumped.revision).toBe("r2");
        const rev2 = await apiJson(host, "/offerings/kv-standard/revisions/r2", { token: null });
        expect(rev2.status).toBe(200);
        const rev2Comps = (rev2.json?.components ?? []) as Array<{
          id: string;
          kind: string;
          price?: string;
          unitPrice?: string;
        }>;
        expect(rev2Comps.find((c) => c.id === "create-fee")?.price).toBe("0.01");
        expect(rev2Comps.find((c) => c.id === "storage")?.unitPrice).toBe("0.000014");

        await host.delistForm(FORM_KV);

        const formsAfter = await apiJson(host, "/forms", { token: null });
        const formItems = (formsAfter.json?.items as Array<{ form: string }>) ?? [];
        expect(formItems.some((f) => f.form === FORM_KV)).toBe(false);

        const rev1 = await apiJson(host, "/offerings/kv-standard/revisions/r1", { token: null });
        expect(rev1.status).toBe(200);

        const newRejected = await apiJson(host, "/resources", {
          method: "POST",
          headers: { "Idempotency-Key": freshKey("h-delist-rej") },
          body: {
            form: FORM_KV,
            name: "blocked-kv",
            spec: { key: "bk", value: "no" },
            settlement: { offering: { id: "kv-standard", revision: "r2" }, allowanceId },
          },
        });
        expect(newRejected.status).toBe(422);

        const putLive = await apiJson(host, `/resources/${liveUid}`, {
          method: "PUT",
          headers: { "Idempotency-Key": freshKey("h-delist-put"), "Expected-Generation": "1" },
          body: { spec: { key: "lk", value: "v2" } },
        });
        expect(putLive.status).toBe(202);
        expect((await waitTerminalOp(host, String(putLive.json?.id))).status).toBe("succeeded");

        // 5. Out-of-band target removal: ?refresh=true reports entryExists:false and DELETE converges cleanly.
        await host.removeTarget(liveUid);
        const refreshed = await apiJson(host, `/resources/${liveUid}?refresh=true`);
        expect(refreshed.status).toBe(200);
        expect((refreshed.json?.observed as { entryExists?: boolean })?.entryExists).toBe(false);

        const deleted = await apiJson(host, `/resources/${liveUid}`, {
          method: "DELETE",
          headers: { "Idempotency-Key": freshKey("h-del-oob"), "Expected-Generation": "2" },
        });
        expect(deleted.status).toBe(202);
        expect((await waitTerminalOp(host, String(deleted.json?.id))).status).toBe("succeeded");
        expect((await apiJson(host, `/resources/${liveUid}`)).status).toBe(404);

        // 6. POST /checkout/confirm replay on already-confirmed attempt is idempotent with zero late-void movements.
        const asyncOpen = await apiJson(host, "/allowances", {
          method: "POST",
          headers: { "Idempotency-Key": freshKey("h-async-chk") },
          body: {
            method: METHOD_POSTPAID_CHECKOUT,
            asset: "USD",
            maxAmount: "5.00",
            windowSeconds: null,
          },
        });
        expect(asyncOpen.status).toBe(202);
        const asyncAlwId = String(asyncOpen.json?.id);
        const asyncAttemptId = String(
          (asyncOpen.json?.nextAction as { url?: string })?.url?.split("/").pop(),
        );
        await host.confirmCheckout({ allowanceId: asyncAlwId, attemptId: asyncAttemptId });
        const replayConfirm = await host.confirmCheckout({
          allowanceId: asyncAlwId,
          attemptId: asyncAttemptId,
        });
        expect(replayConfirm.idempotent).toBe(true);
        const movements = await host.getMovements();
        expect(movements.items.some((m) => m.key === `late-void:${asyncAttemptId}`)).toBe(false);

        // 7. Browser hardening: /takoform/v1/login/verify/.. goes through transport.ts (400),
        // and POST /login-confirm burns single-use CSRF token on failed userCode guess.
        const traversal = await rawWireRequest(
          host.origin,
          "/takoform/v1/login/verify/..%2fsecret",
        );
        expect(traversal.status).toBe(400);
        expect(String(traversal.headers["content-type"] ?? "")).toContain(
          "application/problem+json",
        );

        const loginStart = await apiJson(host, "/login", {
          method: "POST",
          token: null,
          body: { clientName: "csrf-burn-test" },
        });
        expect(loginStart.status).toBe(202);
        const userCode = String(loginStart.json?.userCode);
        const browserSess = await host.startBrowserSession({
          username: "alice",
          password: "alice-pass",
        });
        const confirmGet = await rawWireRequest(
          host.origin,
          `/login-confirm?code=${encodeURIComponent(userCode)}`,
          { headers: { Cookie: browserSess.cookie, Accept: "application/json" } },
        );
        expect(confirmGet.status).toBe(200);
        const csrfToken = String((JSON.parse(confirmGet.text) as { csrfToken?: string }).csrfToken);
        expect(csrfToken.length).toBeGreaterThanOrEqual(16);

        // Wrong userCode burns the single-use CSRF token immediately.
        const wrongCodePost = await rawWireRequest(host.origin, "/login-confirm", {
          method: "POST",
          headers: {
            Cookie: browserSess.cookie,
            "Content-Type": "application/x-www-form-urlencoded",
          },
          rawBody: new URLSearchParams({
            csrfToken,
            userCode: "WRONG-CODE",
            decision: "approve",
          }).toString(),
        });
        expect(wrongCodePost.status).toBe(400);

        const reuseCsrfPost = await rawWireRequest(host.origin, "/login-confirm", {
          method: "POST",
          headers: {
            Cookie: browserSess.cookie,
            "Content-Type": "application/x-www-form-urlencoded",
          },
          rawBody: new URLSearchParams({
            csrfToken,
            userCode,
            decision: "approve",
          }).toString(),
        });
        expect(reuseCsrfPost.status).toBe(403);
      } finally {
        await host.stop();
      }
    },
    15000,
  );

  test.if(conformanceDir !== null)(
    "partitions multi-boundary POST /usage with exact non-negative sums, validates allowanceId, and preserves metering-drain-pending until /usage/drain",
    async () => {
      if (!upstreamHarness || !upstreamProbe) {
        throw new Error("Upstream takoform/conformance/v1 checkout not found");
      }
      // Unit check on largest-remainder partitioning across edge cases (zero negative quantities).
      const tinyParts = partitionUsageParts(
        [
          {
            periodStart: "2026-01-01T00:00:00.000Z",
            periodEnd: "2026-01-01T00:00:10.000Z",
            active: true,
          },
          {
            periodStart: "2026-01-01T00:00:10.000Z",
            periodEnd: "2026-01-01T00:00:20.000Z",
            active: true,
          },
          {
            periodStart: "2026-01-01T00:00:20.000Z",
            periodEnd: "2026-01-01T00:00:30.000Z",
            active: true,
          },
        ],
        1n,
      );
      expect(tinyParts.map((p) => BigInt(p.quantity))).toEqual([1n, 0n, 0n]);
      expect(tinyParts.every((p) => BigInt(p.quantity) >= 0n)).toBe(true);

      const borrowedParts = partitionUsageParts(
        [
          {
            periodStart: "2026-01-01T00:00:00.000Z",
            periodEnd: "2026-01-01T00:01:30.000Z",
            active: true,
          },
          {
            periodStart: "2026-01-01T00:01:30.000Z",
            periodEnd: "2026-01-01T00:01:31.000Z",
            active: true,
          },
          {
            periodStart: "2026-01-01T00:01:31.000Z",
            periodEnd: "2026-01-01T00:01:32.000Z",
            active: true,
          },
        ],
        5n,
      );
      expect(borrowedParts.map((p) => BigInt(p.quantity))).toEqual([3n, 1n, 1n]);
      expect(borrowedParts.reduce((s, p) => s + BigInt(p.quantity), 0n)).toBe(5n);

      const { freshKey } = upstreamProbe;
      const host = new upstreamHarness.ReferenceHostHarness({
        hostScript: HOST_SCRIPT,
        settlement: true,
        login: false,
        execDelayMs: 0,
      });
      try {
        await host.start();

        const openAlw = async (prefix: string) => {
          const r = await apiJson(host, "/allowances", {
            method: "POST",
            headers: { "Idempotency-Key": freshKey(prefix) },
            body: {
              method: METHOD_CORP_INVOICE,
              asset: "USD",
              maxAmount: "10.00",
              windowSeconds: null,
            },
          });
          expect(r.status).toBe(200);
          return String(r.json?.id);
        };

        const alw1 = await openAlw("mb-a1");
        const alw2 = await openAlw("mb-a2");
        const alwUnrelated = await openAlw("mb-a3");

        // Create KV on alw1, switch to alw2, switch back to alw1 -> 3 contiguous segments across [t0, t3].
        const createRes = await apiJson(host, "/resources", {
          method: "POST",
          headers: { "Idempotency-Key": freshKey("mb-kv") },
          body: {
            form: FORM_KV,
            name: "multi-bound-kv",
            spec: { key: "mbk", value: "v1" },
            settlement: { offering: { id: "kv-metered-only", revision: "r1" }, allowanceId: alw1 },
          },
        });
        expect(createRes.status).toBe(202);
        const createOp = await waitTerminalOp(host, String(createRes.json?.id));
        expect(createOp.status).toBe("succeeded");
        const uid = String(createOp.resourceUid);

        const t0 = (await host.getClock()).now;
        await host.advanceClock(30);
        const sw1 = await apiJson(host, `/resources/${uid}/billing`, {
          method: "POST",
          headers: { "Idempotency-Key": freshKey("mb-sw1"), "Expected-Generation": "1" },
          body: { allowanceId: alw2 },
        });
        expect(sw1.status).toBe(200);
        await host.advanceClock(1);
        const sw2 = await apiJson(host, `/resources/${uid}/billing`, {
          method: "POST",
          headers: { "Idempotency-Key": freshKey("mb-sw2"), "Expected-Generation": "2" },
          body: { allowanceId: alw1 },
        });
        expect(sw2.status).toBe(200);
        await host.advanceClock(1);
        const t3 = (await host.getClock()).now;

        // Multi-boundary reading with tiny total quantity "1" across 3 active segments must NEVER fail with negative qty.
        await host.recordUsage({
          allowanceId: alw1,
          resourceUid: uid,
          componentId: "storage",
          quantity: "1",
          periodStart: t0,
          periodEnd: t3,
          measurementId: "mb-tiny-1",
        });

        // Multi-boundary reading with quantity "100" across 3 active segments: all parts >= 1n summing strictly to 100n.
        await host.recordUsage({
          allowanceId: alw1,
          resourceUid: uid,
          componentId: "storage",
          quantity: "100",
          periodStart: t0,
          periodEnd: t3,
          measurementId: "mb-100",
        });

        const u1 = await apiJson(host, `/allowances/${alw1}/usage`);
        const u2 = await apiJson(host, `/allowances/${alw2}/usage`);
        const allItems = [
          ...((u1.json?.items as Array<{ quantity: string; measurementId?: string }>) ?? []),
          ...((u2.json?.items as Array<{ quantity: string; measurementId?: string }>) ?? []),
        ];
        expect(allItems.every((rec) => BigInt(rec.quantity) >= 0n)).toBe(true);
        const sumQty = allItems.reduce((acc, rec) => acc + BigInt(rec.quantity), 0n);
        expect(sumQty).toBe(101n);

        // Unrelated allowanceId is rejected; replaying measurementId with a different allowanceId returns 409.
        const badAlw = await adminRaw(host.adminOrigin, "/usage", {
          allowanceId: alwUnrelated,
          resourceUid: uid,
          componentId: "storage",
          quantity: "10",
          periodStart: t0,
          periodEnd: t3,
          measurementId: "mb-bad-alw",
        });
        expect(badAlw.status).toBe(422);

        const conflictReplay = await adminRaw(host.adminOrigin, "/usage", {
          allowanceId: alw2,
          resourceUid: uid,
          componentId: "storage",
          quantity: "100",
          periodStart: t0,
          periodEnd: t3,
          measurementId: "mb-100",
        });
        expect(conflictReplay.status).toBe(409);

        // metering-drain-pending survives clock ticks (< usageDelayLimitSeconds) and unrelated op completions until /usage/drain.
        const drainAlw = await openAlw("drain-alw");
        await host.setFaults("metering-drain-pending", 1);
        const rCloseDrain = await apiJson(host, `/allowances/${drainAlw}/close`, {
          method: "POST",
          headers: { "Idempotency-Key": freshKey("drain-close") },
        });
        expect(rCloseDrain.status).toBe(202);
        expect(rCloseDrain.json?.status).toBe("closing");

        // Advance clock by 60s (< 300s usageDelayLimitSeconds) AND complete an unrelated note op.
        await host.advanceClock(60);
        const unrelatedNote = await apiJson(host, "/resources", {
          method: "POST",
          headers: { "Idempotency-Key": freshKey("drain-unrel") },
          body: {
            form: FORM_NOTE,
            name: "unrelated-drain-note",
            spec: { text: "keep-closing" },
            settlement: { offering: { id: "note-free", revision: "r1" }, allowanceId: null },
          },
        });
        expect(unrelatedNote.status).toBe(202);
        expect((await waitTerminalOp(host, String(unrelatedNote.json?.id))).status).toBe(
          "succeeded",
        );

        const stillClosing = await apiJson(host, `/allowances/${drainAlw}`);
        expect(stillClosing.status).toBe(200);
        expect(stillClosing.json?.status).toBe("closing");

        // Explicit /usage/drain finalizes cleanly to "closed".
        const drained = await host.drainUsage(drainAlw);
        expect(drained.status).toBe("closed");
      } finally {
        await host.stop();
      }
    },
    15000,
  );

  test.if(conformanceDir !== null)(
    "recovers durably across crash-after-accept and crash-during-execution SIGKILL without clock drift",
    async () => {
      if (!upstreamHarness || !upstreamProbe) {
        throw new Error("Upstream takoform/conformance/v1 checkout not found");
      }
      const { freshKey } = upstreamProbe;

      // Part A: crash-after-accept
      const hostA = new upstreamHarness.ReferenceHostHarness({
        hostScript: HOST_SCRIPT,
        settlement: false,
        execDelayMs: 0,
      });
      try {
        await hostA.start();
        const keyA = freshKey("sigkill-acc");
        const bodyA = { form: FORM_KV, name: "survives-accept", spec: { key: "sak", value: "v1" } };

        await hostA.setFaults("crash-after-accept", 1);
        try {
          await apiJson(hostA, "/resources", {
            method: "POST",
            headers: { "Idempotency-Key": keyA },
            body: bodyA,
          });
        } catch {
          // Expected abrupt TCP disconnect on SIGKILL.
        }
        expect((await hostA.waitForExit()).signal).toBe("SIGKILL");

        await hostA.restart();
        const replayA = await apiJson(hostA, "/resources", {
          method: "POST",
          headers: { "Idempotency-Key": keyA },
          body: bodyA,
        });
        expect([200, 202]).toContain(replayA.status);
        const opA = await waitTerminalOp(hostA, String(replayA.json?.id));
        expect(opA.status).toBe("succeeded");
        const listA = await apiJson(hostA, "/resources");
        expect((listA.json?.items as unknown[] | undefined)?.length).toBe(1);
      } finally {
        await hostA.stop();
      }

      // Part B: crash-during-execution -> reconciling:true, effect:"unknown", zero clock drift -> resolveTarget("complete")
      const hostB = new upstreamHarness.ReferenceHostHarness({
        hostScript: HOST_SCRIPT,
        settlement: false,
        execDelayMs: 0,
      });
      try {
        await hostB.start();
        const clockBefore = (await hostB.getClock()).now;
        const keyB = freshKey("sigkill-exec");
        const bodyB = {
          form: FORM_KV,
          name: "survives-exec",
          spec: { key: "sek", value: "resolved-after-crash" },
        };

        await hostB.setFaults("crash-during-execution", 1);
        try {
          await apiJson(hostB, "/resources", {
            method: "POST",
            headers: { "Idempotency-Key": keyB },
            body: bodyB,
          });
        } catch {
          // Expected abrupt TCP disconnect on SIGKILL.
        }
        expect((await hostB.waitForExit()).signal).toBe("SIGKILL");

        await hostB.restart();
        expect((await hostB.getClock()).now).toBe(clockBefore);

        const replayB = await apiJson(hostB, "/resources", {
          method: "POST",
          headers: { "Idempotency-Key": keyB },
          body: bodyB,
        });
        expect(replayB.status).toBe(202);
        expect(replayB.json?.status).toBe("pending");
        expect(replayB.json?.reconciling).toBe(true);
        expect(replayB.json?.effect).toBe("unknown");

        await hostB.resolveTarget(String(replayB.json?.id), "complete");
        const opB = await waitTerminalOp(hostB, String(replayB.json?.id));
        expect(opB.status).toBe("succeeded");
        const listB = await apiJson(hostB, "/resources");
        expect((listB.json?.items as unknown[] | undefined)?.length).toBe(1);
      } finally {
        await hostB.stop();
      }
    },
    15000,
  );

  test.if(conformanceDir !== null)(
    "recovers durably across crash-after-target-effect SIGKILL directly from target-state.json receipt even on 'none' resolution",
    async () => {
      if (!upstreamHarness || !upstreamProbe) {
        throw new Error("Upstream takoform/conformance/v1 checkout not found");
      }
      const { freshKey } = upstreamProbe;
      const host = new upstreamHarness.ReferenceHostHarness({
        hostScript: HOST_SCRIPT,
        settlement: false,
        execDelayMs: 0,
      });
      try {
        await host.start();
        const key = freshKey("sigkill-tgt");
        const body = {
          form: FORM_KV,
          name: "survives-target",
          spec: { key: "stk", value: "persisted-in-target" },
        };

        await host.setFaults("crash-after-target-effect", 1);
        try {
          await apiJson(host, "/resources", {
            method: "POST",
            headers: { "Idempotency-Key": key },
            body,
          });
        } catch {
          // Expected abrupt TCP disconnect on SIGKILL.
        }
        expect((await host.waitForExit()).signal).toBe("SIGKILL");

        const targetStatePath = join(host.stateDir, "target-state.json");
        expect(existsSync(targetStatePath)).toBe(true);
        const rawTargetBeforeRestart = readFileSync(targetStatePath, "utf8");
        expect(rawTargetBeforeRestart).toContain("stk");
        expect(rawTargetBeforeRestart).toContain("persisted-in-target");

        await host.restart();
        const replay = await apiJson(host, "/resources", {
          method: "POST",
          headers: { "Idempotency-Key": key },
          body,
        });
        expect(replay.status).toBe(202);
        expect(replay.json?.status).toBe("pending");
        expect(replay.json?.reconciling).toBe(true);

        // Passing "none" proves target-state.json receipt is honored directly without re-applying.
        await host.resolveTarget(String(replay.json?.id), "none");
        const op = await waitTerminalOp(host, String(replay.json?.id));
        expect(op.status).toBe("succeeded");
        const readRes = await apiJson(host, `/resources/${String(op.resourceUid)}?refresh=true`);
        expect(readRes.status).toBe(200);
        expect((readRes.json?.observed as { value?: string })?.value).toBe("persisted-in-target");
        const list = await apiJson(host, "/resources");
        expect((list.json?.items as unknown[] | undefined)?.length).toBe(1);
      } finally {
        await host.stop();
      }
    },
    15000,
  );

  test.if(conformanceDir !== null)(
    "recovers durably across crash-after-rail-effect SIGKILL with zero double-billing",
    async () => {
      if (!upstreamHarness || !upstreamProbe) {
        throw new Error("Upstream takoform/conformance/v1 checkout not found");
      }
      const { freshKey, parseDecimal } = upstreamProbe;
      const host = new upstreamHarness.ReferenceHostHarness({
        hostScript: HOST_SCRIPT,
        settlement: true,
        login: true,
        execDelayMs: 0,
      });
      try {
        await host.start();

        const opened = await apiJson(host, "/allowances", {
          method: "POST",
          headers: { "Idempotency-Key": freshKey("rail-open") },
          body: {
            method: METHOD_CORP_INVOICE,
            asset: "USD",
            maxAmount: "10.00",
            windowSeconds: null,
          },
        });
        expect(opened.status).toBe(200);
        const allowanceId = String(opened.json?.id);

        // Create one non-metered note ($0.01 charged) so close requires an external invoice rail movement.
        const n1 = await apiJson(host, "/resources", {
          method: "POST",
          headers: { "Idempotency-Key": freshKey("rail-n1") },
          body: {
            form: FORM_NOTE,
            name: "rail-note-1",
            spec: { text: "charged-once" },
            settlement: { offering: { id: "note-standard", revision: "r1" }, allowanceId },
          },
        });
        expect(n1.status).toBe(202);
        expect((await waitTerminalOp(host, String(n1.json?.id))).status).toBe("succeeded");

        // Hold a second create in-flight so /close enters "closing" waiting on the last hold.
        await host.setFaults("execution-uncertain", 1);
        const n2 = await apiJson(host, "/resources", {
          method: "POST",
          headers: { "Idempotency-Key": freshKey("rail-n2") },
          body: {
            form: FORM_NOTE,
            name: "rail-note-2",
            spec: { text: "held-pending" },
            settlement: { offering: { id: "note-standard", revision: "r1" }, allowanceId },
          },
        });
        expect(n2.status).toBe(202);
        const opHeld = await waitReconcilingOp(host, String(n2.json?.id));

        const rClose = await apiJson(host, `/allowances/${allowanceId}/close`, {
          method: "POST",
          headers: { "Idempotency-Key": freshKey("rail-close") },
        });
        expect(rClose.status).toBe(202);
        expect(rClose.json?.status).toBe("closing");

        // Arm crash-after-rail-effect, then release last hold -> SIGKILL after rail write, BEFORE host commit!
        await host.setFaults("crash-after-rail-effect", 1);
        try {
          await host.resolveTarget(String(opHeld.id), "none");
        } catch {
          // Expected abrupt TCP disconnect on SIGKILL.
        }
        expect((await host.waitForExit()).signal).toBe("SIGKILL");

        // Inspect rail-state.json BEFORE restart: external rail recorded the invoice once.
        const railStatePath = join(host.stateDir, "rail-state.json");
        expect(existsSync(railStatePath)).toBe(true);
        const railBefore = JSON.parse(readFileSync(railStatePath, "utf8")) as {
          movements: Array<{ key: string; kind: string; amount: string }>;
        };
        const closeMovementsBefore = railBefore.movements.filter(
          (m) => m.key === `close-invoice:${allowanceId}`,
        );
        expect(closeMovementsBefore.length).toBe(1);
        expect(parseDecimal(closeMovementsBefore[0]?.amount ?? "0")).toBe(parseDecimal("0.01"));

        // Inspect host-state.json BEFORE restart: allowance was NOT yet committed as "closed".
        const hostStatePath = join(host.stateDir, "host-state.json");
        const hostDiskBefore = JSON.parse(readFileSync(hostStatePath, "utf8")) as {
          store: Record<string, Record<string, Record<string, string>>>;
        };
        const rawAlwBefore = hostDiskBefore.store["principal-a"]?.allowance?.[allowanceId];
        expect(rawAlwBefore).toBeDefined();
        expect((JSON.parse(rawAlwBefore as string) as { status?: string }).status).toBe("closing");

        // Restart host -> recovery finalizes closing allowance cleanly with ZERO duplicate rail movements!
        await host.restart();
        const alwAfter = await apiJson(host, `/allowances/${allowanceId}`);
        expect(alwAfter.status).toBe(200);
        expect(alwAfter.json?.status).toBe("closed");
        expect(parseDecimal(String(alwAfter.json?.billedAmount))).toBe(parseDecimal("0.01"));

        const movementsAfter = await host.getMovements();
        const closeMovementsAfter = movementsAfter.items.filter(
          (m) => m.key === `close-invoice:${allowanceId}`,
        );
        expect(closeMovementsAfter.length).toBe(1);
      } finally {
        await host.stop();
      }
    },
    15000,
  );

  test("DurableHostState.createFileStore().transact() rolls back atomically on throw and isolates prototype keys", async () => {
    const tmpDir = mkdtempSync(join(os.tmpdir(), "takoserver-filestore-unit-"));
    try {
      const durable = new DurableHostState(tmpDir);
      const store = durable.createFileStore();

      await store.transact("org-1", function* () {
        yield* put("bucket-a", "k1", { value: "initial" });
      });

      // Mutate existing + insert new key, then throw -> must roll back completely.
      await expect(
        store.transact("org-1", function* () {
          yield* put("bucket-a", "k1", { value: "corrupted" });
          yield* put("bucket-a", "k2", { value: "leaked" });
          throw new Error("simulated transaction abort");
        }),
      ).rejects.toThrow("simulated transaction abort");

      const afterRollback = await store.transact("org-1", function* () {
        const k1 = yield* get<{ value: string }>("bucket-a", "k1");
        const k2 = yield* get<{ value: string }>("bucket-a", "k2");
        return { k1, k2 };
      });
      expect(afterRollback.k1).toEqual({ value: "initial" });
      expect(afterRollback.k2).toBeNull();

      // Re-open from disk to prove zero uncommitted mutations were persisted.
      const reloaded = new DurableHostState(tmpDir).createFileStore();
      const fromDisk = await reloaded.transact("org-1", function* () {
        const k1 = yield* get<{ value: string }>("bucket-a", "k1");
        const k2 = yield* get<{ value: string }>("bucket-a", "k2");
        return { k1, k2 };
      });
      expect(fromDisk.k1).toEqual({ value: "initial" });
      expect(fromDisk.k2).toBeNull();

      // Prototype-shaped org/bucket/key names must not collide with Object.prototype.
      const protoMissing = await store.transact("constructor", function* () {
        return yield* get("toString", "__proto__");
      });
      expect(protoMissing).toBeNull();

      await store.transact("constructor", function* () {
        yield* put("toString", "__proto__", { safe: true });
      });
      const protoHit = await store.transact("constructor", function* () {
        return yield* get<{ safe: boolean }>("toString", "__proto__");
      });
      expect(protoHit).toEqual({ safe: true });
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
