import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pricing from "../../config/shared-hosted-pricing.json";
import { type Actor, AuthError } from "../../src/auth.ts";
import { createMemoryObjectStore } from "../../src/objects-mem.ts";
import type { HoldReceipt } from "../../src/org-billing.ts";
import type { JsonObject } from "../../src/ports.ts";
import { createSqliteSql } from "../../src/sql-sqlite.ts";
import {
  type Allowance,
  applyTakoformV1Schema,
  createInMemoryPaymentRailAdapters,
  createSimulatedEdgeBackend,
  createTakoformV1Application,
  createTakoformV1Host,
  EDGE_FORM_DEFINITIONS,
  EDGE_FORM_URLS,
  EDGE_METER_URLS,
  type EdgeFormKind,
  type LoginApproved,
  type LoginPending,
  type Offering,
  type Operation,
  type OrgWalletRailDependencies,
  type Page,
  type PaymentRailJournal,
  type PrincipalInfo,
  type Resource,
  type SimulatedEdgeTarget,
  type StripeCheckoutRailDependencies,
  TAKOFORM_V1_PAYMENT_METHODS,
  type TakoformV1AuthAction,
  type UsageRecord,
} from "../../src/takoform-v1/index.ts";
import type { V2Execution } from "../../src/takoform-v2/types.ts";
import { loadTakoformV1Probe } from "./probe-loader.ts";

type ProbeResult = {
  ok: boolean;
  passed: number;
  failed: number;
  skipped: number;
  cleanupFailures: readonly unknown[];
  results: readonly { id: string; status: string; error?: string; detail?: string }[];
};

const PRIMARY = "qualification-primary";
const SECONDARY = "qualification-secondary";
const READ_ONLY = "qualification-read-only";
const primaryForm = EDGE_FORM_URLS.EdgeKVNamespace;
const primarySpec = {};
const termsUrl = "https://takoserver.com/terms";
const paidOffering: Offering = {
  id: "qualification-kv-metered",
  revision: "v1",
  form: primaryForm,
  pricing: "metered",
  asset: "USD",
  taxMode: "exclusive",
  billingPrecision: 2,
  exitGraceSeconds: 60,
  termsUrl,
  acceptedMethods: [
    TAKOFORM_V1_PAYMENT_METHODS.orgWallet,
    TAKOFORM_V1_PAYMENT_METHODS.stripeCheckout,
  ],
  components: [
    { kind: "action", id: "create", action: "create", price: "0.01" },
    {
      kind: "metered",
      id: "kv-reads",
      meter: EDGE_METER_URLS["kv-reads"],
      unitPrice: "0.01",
      unitQuantity: "1",
    },
  ],
};

type QualificationMode = "full" | "core-only" | "loopback-no-auth";

/** The same disposable Host can be driven without a listener for local diagnostics. */
async function createV1QualificationRuntime(mode: QualificationMode, root: string) {
  const database = new Database(":memory:");
  try {
    const sql = createSqliteSql(database);
    await applyTakoformV1Schema(sql);
    const rails = createInMemoryPaymentRailAdapters({
      balances: { "org-primary": "1000", "org-secondary": "1000" },
    });
    const identities: Readonly<Record<string, PrincipalInfo>> = {
      [PRIMARY]: { principal: "org-primary", label: "Primary" },
      [SECONDARY]: { principal: "org-secondary", label: "Secondary" },
      [READ_ONLY]: { principal: "org-primary", label: "Primary read only", actor: "reader" },
    };
    const noAuth = mode === "loopback-no-auth";
    const approvalCsrf = crypto.randomUUID();
    const authorize = async (principal: PrincipalInfo, action: TakoformV1AuthAction) => {
      if (principal.actor !== "reader") return true;
      return (
        action.kind === "resource.read" ||
        action.kind === "operation.read" ||
        action.kind === "allowance.read" ||
        action.kind === "billing.read" ||
        action.kind === "session.list"
      );
    };
    const host = createTakoformV1Host({
      sql,
      objects: createMemoryObjectStore(),
      cursorKey: new Uint8Array(32).fill(43),
      privateInputsSealKey: new Uint8Array(32).fill(47),
      baseUrl: root,
      verificationUrl: `${new URL(root).origin}/approve`,
      allowLoopbackHttp: true,
      authentication: { schemes: noAuth ? [] : ["Bearer"] },
      ...(!noAuth && {
        auth: {
          async authenticate(request: Request) {
            const authorization = request.headers.get("authorization");
            if (!authorization?.startsWith("Bearer ")) return null;
            const token = authorization.slice(7);
            return Object.hasOwn(identities, token) ? (identities[token] ?? null) : null;
          },
          authorize,
        },
      }),
      simulateMissingBackends: true,
      termsUrl,
      ...(mode === "full"
        ? { offerings: [paidOffering], paymentRails: [rails.wallet, rails.checkout] }
        : {}),
      enableSettlement: mode === "full",
      publicForms: true,
      publicOfferings: true,
      privateInputs: true,
      login: mode === "full",
      autoExecute: true,
      limits: { maxPageSize: 10 },
    });
    return {
      root,
      database,
      sql,
      host,
      core: host.core,
      settlement: host.settlement,
      store: host.store,
      rails,
      async browserApproval(request: Request): Promise<Response> {
        if (new URL(request.url).pathname !== "/approve")
          return new Response(null, { status: 404 });
        if (request.headers.get("authorization") !== "Bearer qualification-operator-browser")
          return new Response(null, { status: 401, headers: { "Cache-Control": "no-store" } });
        if (request.method === "GET") {
          const code = new URL(request.url).searchParams.get("userCode");
          const pending = code ? await host.store.getPendingLoginByUserCode(code) : null;
          if (pending?.state !== "pending") return new Response(null, { status: 404 });
          return Response.json({
            userCode: pending.userCode,
            clientName: pending.clientName,
            csrf: approvalCsrf,
          });
        }
        if (request.method !== "POST") return new Response(null, { status: 405 });
        if (request.headers.get("x-csrf-token") !== approvalCsrf)
          return new Response(null, { status: 403 });
        let body: { userCode?: string };
        try {
          body = (await request.json()) as { userCode?: string };
        } catch {
          return new Response(null, { status: 400 });
        }
        const pending = body.userCode
          ? await host.store.getPendingLoginByUserCode(body.userCode)
          : null;
        if (pending?.state !== "pending") return new Response(null, { status: 404 });
        const approved = await host.core.approveLogin(pending.id, {
          principal: "org-primary",
          actor: "operator",
          label: "Primary",
        });
        return Response.json({ approved }, { status: approved ? 200 : 409 });
      },
      close() {
        database.close();
      },
    };
  } catch (error) {
    database.close();
    throw error;
  }
}

/** A disposable SQLite Host behind a real loopback HTTP listener. */
async function createV1QualificationHost(mode: QualificationMode = "full") {
  let runtime: Awaited<ReturnType<typeof createV1QualificationRuntime>> | undefined;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (new URL(request.url).pathname === "/approve")
        return runtime?.browserApproval(request) ?? new Response(null, { status: 503 });
      return runtime?.host.fetch(request) ?? new Response(null, { status: 503 });
    },
  });
  try {
    const origin = `http://127.0.0.1:${server.port}`;
    runtime = await createV1QualificationRuntime(mode, `${origin}/v1`);
    return {
      ...runtime,
      origin,
      server,
      async stop() {
        await server.stop(true);
        runtime?.close();
      },
    };
  } catch (error) {
    await server.stop(true);
    runtime?.close();
    throw error;
  }
}

async function v1Request(
  root: string,
  path: string,
  {
    method = "GET",
    token = PRIMARY,
    body,
    headers = {},
  }: {
    method?: string;
    token?: string | null;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
) {
  const requestHeaders = new Headers(headers);
  if (token) requestHeaders.set("authorization", `Bearer ${token}`);
  if (body !== undefined) requestHeaders.set("content-type", "application/json");
  const response = await fetch(`${root}${path}`, {
    method,
    headers: requestHeaders,
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  // biome-ignore lint/suspicious/noExplicitAny: the helper carries several independent wire response shapes.
  let json: any = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      /* retained as raw text for diagnostics */
    }
  }
  return { status: response.status, headers: response.headers, text, json };
}

function reportProbe(label: string, report: ProbeResult) {
  console.info(
    `${label}: passed=${report.passed} failed=${report.failed} skipped=${report.skipped} cleanupFailures=${report.cleanupFailures.length}`,
  );
  for (const result of report.results) {
    if (result.status !== "pass")
      console.info(
        `  ${result.id}: ${result.status}${result.error || result.detail ? ` (${result.error ?? result.detail})` : ""}`,
      );
  }
  expect(
    report.ok,
    `${label} failed checks: ${JSON.stringify(report.results.filter((r) => r.status === "fail"))}`,
  ).toBe(true);
  expect(report.failed).toBe(0);
  expect(report.cleanupFailures).toHaveLength(0);
}

const fixtureSpec = {
  form: primaryForm,
  createSpec: primarySpec,
  offering: { id: paidOffering.id, revision: paidOffering.revision },
};

async function acceptedResource(
  root: string,
  form: string,
  name: string,
  spec: unknown,
  privateInputs?: Record<string, string>,
  idempotencyKey = crypto.randomUUID(),
) {
  const response = await v1Request(root, "/resources", {
    method: "POST",
    headers: { "Idempotency-Key": idempotencyKey },
    body: { form, name, spec, ...(privateInputs && { privateInputs }) },
  });
  expect([200, 202], `POST /resources ${form}: ${response.text}`).toContain(response.status);
  let operation = response.json;
  for (let attempts = 0; operation.status === "pending" && attempts < 100; attempts++) {
    await Bun.sleep(10);
    const next = await v1Request(root, `/operations/${operation.id}`);
    expect(next.status).toBe(200);
    operation = next.json;
  }
  expect(operation.status, `Resource ${form} did not succeed: ${JSON.stringify(operation)}`).toBe(
    "succeeded",
  );
  return operation.resourceUid as string;
}

async function removeResource(root: string, uid: string) {
  const current = await v1Request(root, `/resources/${uid}`);
  expect(current.status).toBe(200);
  const deletion = await v1Request(root, `/resources/${uid}`, {
    method: "DELETE",
    headers: {
      "Idempotency-Key": crypto.randomUUID(),
      "Expected-Generation": String(current.json.generation),
    },
  });
  expect([200, 202], `DELETE ${uid}: ${deletion.text}`).toContain(deletion.status);
  let operation = deletion.json;
  for (let attempts = 0; operation.status === "pending" && attempts < 100; attempts++) {
    await Bun.sleep(10);
    operation = (await v1Request(root, `/operations/${operation.id}`)).json;
  }
  expect(operation.status).toBe("succeeded");
}

describe("Takoform v1 independent protocol qualification", () => {
  test("authenticated Core and Settlement over real HTTP", async () => {
    const fixture = await createV1QualificationHost("full");
    try {
      const options = {
        origin: fixture.origin,
        token: PRIMARY,
        secondaryToken: SECONDARY,
        readOnlyToken: READ_ONLY,
        disposable: true,
        allowLocalHttp: true,
        fixtures: fixtureSpec,
        maxPollDelayMs: 25,
        confirmCheckout: async (allowance: { id: string }) => {
          const attempt = [...fixture.rails.attempts.values()].find(
            (item) => item.allowanceId === allowance.id && item.status === "pending",
          );
          expect(attempt, "checkout callback requires a pending attempt").toBeDefined();
          if (attempt) fixture.rails.completeAttempt(attempt.attemptId);
        },
      };
      const probe = await loadTakoformV1Probe();
      reportProbe("full Core", (await probe.runCoreConformance(options)) as ProbeResult);
      reportProbe(
        "full Settlement",
        (await probe.runSettlementConformance(options)) as ProbeResult,
      );
    } finally {
      await fixture.stop();
    }
  }, 120_000);

  test("Direct Login requires approval, then supports HTTP poll and revocation", async () => {
    const fixture = await createV1QualificationHost("full");
    try {
      const rejectedAlias = await v1Request(fixture.root, "/login/start", {
        method: "POST",
        token: null,
        body: { clientName: "qualification" },
      });
      expect(rejectedAlias.status).toBe(404);
      const started = await v1Request(fixture.root, "/login", {
        method: "POST",
        token: null,
        body: { clientName: "qualification" },
      });
      expect(started.status).toBe(202);
      const { id, pollSecret } = started.json;
      const before = await v1Request(fixture.root, `/login/${id}/poll`, {
        method: "POST",
        token: null,
        body: { pollSecret },
      });
      expect(before.status).toBe(202);
      expect(before.json.status).toBe("pending");
      const browserHeaders = { authorization: "Bearer qualification-operator-browser" };
      const approvalUrl = `${fixture.origin}/approve`;
      const anonymousDisplayed = await fetch(`${approvalUrl}?userCode=${started.json.userCode}`);
      expect(anonymousDisplayed.status).toBe(401);
      expect(anonymousDisplayed.headers.get("Cache-Control")).toBe("no-store");
      const displayed = await fetch(`${approvalUrl}?userCode=${started.json.userCode}`, {
        headers: browserHeaders,
      });
      expect(displayed.status).toBe(200);
      const confirmation = (await displayed.json()) as {
        userCode: string;
        clientName: string;
        csrf: string;
      };
      expect(confirmation.userCode).toBe(started.json.userCode);
      expect(confirmation.clientName).toBe("qualification");
      expect(
        (
          await v1Request(fixture.root, `/login/${id}/poll`, {
            method: "POST",
            token: null,
            body: { pollSecret },
          })
        ).status,
      ).toBe(202);
      expect(
        (
          await fetch(approvalUrl, {
            method: "POST",
            headers: { ...browserHeaders, "content-type": "application/json" },
            body: JSON.stringify({ userCode: confirmation.userCode }),
          })
        ).status,
      ).toBe(403);
      const approvedInBrowser = await fetch(approvalUrl, {
        method: "POST",
        headers: {
          ...browserHeaders,
          "content-type": "application/json",
          "x-csrf-token": confirmation.csrf,
        },
        body: JSON.stringify({ userCode: confirmation.userCode }),
      });
      expect(approvedInBrowser.status).toBe(200);
      expect(await approvedInBrowser.json()).toEqual({ approved: true });
      const approved = await v1Request(fixture.root, `/login/${id}/poll`, {
        method: "POST",
        token: null,
        body: { pollSecret },
      });
      expect(approved.status).toBe(200);
      const token = approved.json.credential.token as string;
      const sessionId = approved.json.session.id as string;
      expect((await v1Request(fixture.root, "/me", { token })).json.sessionId).toBe(sessionId);
      const sessions = await v1Request(fixture.root, "/login/sessions", { token });
      expect(sessions.status).toBe(200);
      expect(
        sessions.json.items.some(
          (item: { id: string; current: boolean }) => item.id === sessionId && item.current,
        ),
      ).toBe(true);
      expect(sessions.text).not.toContain(token);
      const revoked = await v1Request(fixture.root, `/login/sessions/${sessionId}`, {
        method: "DELETE",
        token,
      });
      expect(revoked.status).toBe(200);
      expect(revoked.json).toEqual({ revoked: true });
      expect((await v1Request(fixture.root, "/me", { token })).status).toBe(401);
    } finally {
      await fixture.stop();
    }
  });

  test("Core-only profile rejects Settlement routes and passes the disposable Core probe", async () => {
    const probe = await loadTakoformV1Probe();
    const fixture = await createV1QualificationHost("core-only");
    try {
      reportProbe(
        "core-only Core",
        (await probe.runCoreConformance({
          origin: fixture.origin,
          token: PRIMARY,
          secondaryToken: SECONDARY,
          readOnlyToken: READ_ONLY,
          disposable: true,
          allowLocalHttp: true,
          fixtures: fixtureSpec,
          maxPollDelayMs: 25,
        })) as ProbeResult,
      );
      const discovery = await fetch(`${fixture.origin}/.well-known/takoform`).then((response) =>
        response.json(),
      );
      expect(discovery.login).toBe(false);
      expect(discovery.settlement).toBeUndefined();
      for (const path of ["/offerings", "/allowances", "/billing/summary", "/login/sessions"]) {
        expect((await v1Request(fixture.root, path)).status).toBe(404);
      }
    } finally {
      await fixture.stop();
    }
  }, 120_000);

  test("no-auth loopback disposable probe executes the Host and Origin guard", async () => {
    const probe = await loadTakoformV1Probe();
    const fixture = await createV1QualificationHost("loopback-no-auth");
    try {
      const report = (await probe.runCoreConformance({
        origin: fixture.origin,
        allowLocalHttp: true,
        disposable: true,
        fixtures: fixtureSpec,
        maxPollDelayMs: 25,
      })) as ProbeResult;
      reportProbe("no-auth disposable Core", report);
      expect(
        report.results.find((result) => result.id === "loopback-host-origin-guard")?.status,
      ).toBe("pass");
    } finally {
      await fixture.stop();
    }
  }, 120_000);

  test("shipped Edge Forms enforce immutable fields, private input secrecy, and references over HTTP", async () => {
    const fixture = await createV1QualificationHost("core-only");
    try {
      const digestA = "a".repeat(64);
      const digestB = "b".repeat(64);
      const artifact = {
        artifact: { url: "https://artifacts.example.invalid/manifest.json", sha256: digestA },
      };
      const bundleUid = await acceptedResource(
        fixture.root,
        EDGE_FORM_URLS.WorkerBundle,
        "qual-bundle",
        artifact,
      );
      const immutable = await v1Request(fixture.root, `/resources/${bundleUid}`, {
        method: "PUT",
        headers: { "Idempotency-Key": crypto.randomUUID(), "Expected-Generation": "1" },
        body: { spec: { artifact: { ...artifact.artifact, sha256: digestB } } },
      });
      expect(immutable.status).toBe(422);
      expect(immutable.json.type).toBe("https://takoform.com/v1/problems/invalid-spec");
      await removeResource(fixture.root, bundleUid);

      const secret = "private-qualification-value";
      const containerSpec = {
        image: `registry.example.invalid/example/app@sha256:${digestA}`,
        httpPort: 8080,
        healthPath: "/health",
        workloadRevision: "rev-1",
        requiredSensitiveVars: ["TOKEN"],
      };
      const omitted = await v1Request(fixture.root, "/resources", {
        method: "POST",
        headers: { "Idempotency-Key": crypto.randomUUID() },
        body: { form: EDGE_FORM_URLS.Container, name: "qual-omitted-secret", spec: containerSpec },
      });
      expect(omitted.status).toBe(422);
      const containerKey = crypto.randomUUID();
      const containerUid = await acceptedResource(
        fixture.root,
        EDGE_FORM_URLS.Container,
        "qual-container",
        containerSpec,
        { TOKEN: secret },
        containerKey,
      );
      const containerRead = await v1Request(fixture.root, `/resources/${containerUid}`);
      expect(containerRead.status).toBe(200);
      expect(containerRead.text).not.toContain(secret);
      expect(
        (await v1Request(fixture.root, `/operations?resourceUid=${containerUid}`)).text,
      ).not.toContain(secret);
      const replay = await v1Request(fixture.root, "/resources", {
        method: "POST",
        headers: { "Idempotency-Key": containerKey },
        body: {
          form: EDGE_FORM_URLS.Container,
          name: "qual-container",
          spec: containerSpec,
          privateInputs: { TOKEN: secret },
        },
      });
      expect(replay.status).toBe(200);
      expect(replay.text).not.toContain(secret);
      const changedSecret = await v1Request(fixture.root, "/resources", {
        method: "POST",
        headers: { "Idempotency-Key": containerKey },
        body: {
          form: EDGE_FORM_URLS.Container,
          name: "qual-container",
          spec: containerSpec,
          privateInputs: { TOKEN: "changed" },
        },
      });
      expect(changedSecret.status).toBe(409);
      expect(changedSecret.json.type).toBe("https://takoform.com/v1/problems/idempotency-conflict");
      await removeResource(fixture.root, containerUid);

      const workerUid = await acceptedResource(
        fixture.root,
        EDGE_FORM_URLS.ModuleWorker,
        "qual-worker",
        {},
      );
      const actorUid = await acceptedResource(
        fixture.root,
        EDGE_FORM_URLS.ActorNamespace,
        "qual-actor",
        { worker: { resourceUid: workerUid }, className: "Counter" },
      );
      const refs = await v1Request(fixture.root, `/resources?references=${workerUid}`);
      expect(refs.status).toBe(200);
      expect(refs.json.items.some((item: { uid: string }) => item.uid === actorUid)).toBe(true);
      const blocked = await v1Request(fixture.root, `/resources/${workerUid}`, {
        method: "DELETE",
        headers: { "Idempotency-Key": crypto.randomUUID(), "Expected-Generation": "1" },
      });
      expect(blocked.status).toBe(409);
      expect(blocked.json.type).toBe("https://takoform.com/v1/problems/dependency-conflict");
      await removeResource(fixture.root, actorUid);
      await removeResource(fixture.root, workerUid);
    } finally {
      await fixture.stop();
    }
  }, 120_000);
});

test("a reopened SQLite file preserves sessions, accounting, and accepted Operations across HTTP servers", async () => {
  const principal = { principal: "persistence-org", label: "Durable owner" };
  const apiKey = "static-persistence-credential";
  const cursorKey = crypto.getRandomValues(new Uint8Array(32));
  const rails = createInMemoryPaymentRailAdapters({ balances: { [principal.principal]: "50" } });
  const offering: Offering = {
    id: "kv-usage",
    form: EDGE_FORM_URLS.EdgeKVNamespace,
    revision: "1",
    asset: "USD",
    pricing: "metered",
    taxMode: "exclusive",
    billingPrecision: 2,
    acceptedMethods: [rails.wallet.support.method],
    components: [
      {
        id: "reads",
        kind: "metered",
        meter: EDGE_METER_URLS["kv-reads"],
        unitPrice: "0.25",
        unitQuantity: "1",
      },
    ],
    exitGraceSeconds: 60,
    termsUrl: "https://example.test/terms",
  };
  const createKey = crypto.randomUUID();
  let now = Date.UTC(2026, 11, 4);
  const targetState = new Map<string, SimulatedEdgeTarget>();
  const dispatches: string[] = [];
  const reconciled: string[] = [];
  const directory = await mkdtemp(join(tmpdir(), "takoform-v1-reopen-"));
  async function withServer<T>(
    visit: (
      host: ReturnType<typeof createTakoformV1Host>,
      sql: ReturnType<typeof createSqliteSql>,
      root: string,
    ) => Promise<T>,
  ) {
    const db = new Database(join(directory, "host.sqlite"));
    try {
      const sql = createSqliteSql(db);
      await applyTakoformV1Schema(sql);
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: () => new Response(null, { status: 503 }),
      });
      try {
        const root = `${server.url.origin}/v1`;
        const backend = createSimulatedEdgeBackend({
          state: targetState,
          onCreate: async (context, apply) => {
            dispatches.push(context.operation.id);
            const result = await apply();
            // The external target applied this write, but the Host lost its acknowledgement.
            if (context.resource.name === "interrupted") throw new Error("Acknowledgement lost");
            return result;
          },
          onReconcile: (context, read) => {
            reconciled.push(context.operation.id);
            expect(context.operation).toMatchObject({
              status: "pending",
              reconciling: true,
              effect: "unknown",
            });
            return read();
          },
        });
        const host = createTakoformV1Host({
          sql,
          objects: createMemoryObjectStore(),
          clock: () => new Date(now),
          backend,
          cursorKey,
          baseUrl: root,
          allowLoopbackHttp: true,
          autoExecute: false,
          leaseMs: 1000,
          auth: {
            authenticate: async (r) =>
              r.headers.get("authorization") === `Bearer ${apiKey}` ? principal : null,
            authorize: async (p) => p.principal === principal.principal,
          },
          login: true,
          offerings: [offering],
          paymentRails: [rails.wallet],
          termsUrl: offering.termsUrl,
        });
        server.reload({ fetch: host.fetch });
        return await visit(host, sql, root);
      } finally {
        await server.stop(true);
      }
    } finally {
      db.close();
    }
  }
  async function request<T>(
    root: string,
    path: string,
    status: number,
    method = "GET",
    body?: unknown,
    key?: string,
    token = apiKey,
  ): Promise<T> {
    const response = await fetch(root + path, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined && { "Content-Type": "application/json" }),
        ...(key && { "Idempotency-Key": key }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    expect(response.status, `${method} ${path}`).toBe(status);
    return (await response.json()) as T;
  }
  const create = (name: string, allowanceId: string) => ({
    form: offering.form,
    name,
    spec: {},
    settlement: { offering: { id: offering.id, revision: offering.revision }, allowanceId },
  });
  try {
    const prior = await withServer(async (host, sql, root) => {
      const { id: allowanceId } = await request<Allowance>(
        root,
        "/allowances",
        200,
        "POST",
        {
          method: rails.wallet.support.method,
          asset: "USD",
          maxAmount: "10",
        },
        crypto.randomUUID(),
      );
      const first = await request<Operation>(
        root,
        "/resources",
        202,
        "POST",
        create("confirmed", allowanceId),
        createKey,
      );
      expect(await host.runNext()).toMatchObject({ id: first.id, status: "succeeded" });
      const periodStart = new Date(now).toISOString();
      now += 1000;
      if (!host.settlement) throw new Error("Expected Settlement engine");
      expect(
        await host.settlement.recordMeteredUsage({
          principal,
          resourceUid: first.resourceUid,
          meter: EDGE_METER_URLS["kv-reads"],
          periodStart,
          periodEnd: new Date(now).toISOString(),
          quantity: "3",
          dedupeKey: "reads-interval-1",
        }),
      ).toBe(true);
      const usage = await request<Page<UsageRecord>>(root, `/allowances/${allowanceId}/usage`, 200);
      expect(usage.items).toContainEqual(
        expect.objectContaining({
          resourceUid: first.resourceUid,
          kind: "metered",
          amount: "0.75",
        }),
      );
      const pending = await request<LoginPending>(root, "/login", 202, "POST", {});
      expect(await host.core.approveLogin(pending.id, principal)).toBe(true);
      const login = await request<LoginApproved>(root, `/login/${pending.id}/poll`, 200, "POST", {
        pollSecret: pending.pollSecret,
      });
      const second = await request<Operation>(
        root,
        "/resources",
        202,
        "POST",
        create("interrupted", allowanceId),
        crypto.randomUUID(),
      );
      expect(await host.runNext()).toMatchObject({
        id: second.id,
        status: "pending",
        effect: "unknown",
      });
      expect(
        await sql.query("SELECT dispatch_possible FROM tf_v1_operations WHERE id=?", [second.id]),
      ).toEqual([{ dispatch_possible: 1 }]);
      return {
        first,
        second,
        login,
        allowanceId,
        usage,
        allowance: await request<Allowance>(root, `/allowances/${allowanceId}`, 200),
        confirmed: await request<Resource>(root, `/resources/${first.resourceUid}`, 200),
      };
    });
    now += 1001;
    await withServer(async (host, _sql, root) => {
      expect(
        await request<PrincipalInfo>(
          root,
          "/me",
          200,
          "GET",
          undefined,
          undefined,
          prior.login.credential.token,
        ),
      ).toMatchObject({
        ...principal,
        sessionId: prior.login.session.id,
      });
      expect(await request<Resource>(root, `/resources/${prior.first.resourceUid}`, 200)).toEqual(
        prior.confirmed,
      );
      expect(
        await request<Operation>(
          root,
          "/resources",
          200,
          "POST",
          create("confirmed", prior.allowanceId),
          createKey,
        ),
      ).toMatchObject({
        id: prior.first.id,
        resourceUid: prior.first.resourceUid,
        status: "succeeded",
      });
      expect(await request<Operation>(root, `/operations/${prior.second.id}`, 200)).toMatchObject({
        status: "pending",
        reconciling: true,
      });
      expect(await host.runNext()).toMatchObject({ id: prior.second.id, status: "succeeded" });
      expect(await host.runNext()).toBeNull();
      expect(
        await request<Resource>(root, `/resources/${prior.second.resourceUid}`, 200),
      ).toMatchObject({ phase: "idle", confirmed: { generation: 1 } });
      expect(dispatches).toEqual([prior.first.id, prior.second.id]);
      expect(reconciled).toEqual([prior.second.id]);
      expect(
        await request<Page<UsageRecord>>(root, `/allowances/${prior.allowanceId}/usage`, 200),
      ).toEqual(prior.usage);
      expect(await request<Allowance>(root, `/allowances/${prior.allowanceId}`, 200)).toEqual(
        prior.allowance,
      );
      expect(prior.allowance).toMatchObject({ chargedAmount: "0.75", availableAmount: "9.25" });
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the native v2 adapter receives the durable operation identity and current lease on dispatch and reconciliation", async () => {
  const db = new Database(":memory:");
  try {
    const sql = createSqliteSql(db);
    await applyTakoformV1Schema(sql);
    const root = "https://edge.example.test/v1";
    const principal = { principal: "org:test", label: null };
    let now = 1700000000000;
    const calls: { backendKey: string; leaseToken: string }[] = [];
    const observation = {
      namespaceExists: true,
      maxKeyBytes: 467,
      maxValueBytes: 26214400,
      maxMetadataBytes: 1024,
      consistency: "eventual",
    };
    const host = createTakoformV1Host({
      baseUrl: root,
      sql,
      objects: createMemoryObjectStore(),
      cursorKey: crypto.getRandomValues(new Uint8Array(32)),
      forms: Object.values(EDGE_FORM_DEFINITIONS).filter(
        (form) => form.form === EDGE_FORM_URLS.EdgeKVNamespace,
      ),
      v2Observers: { EdgeKVNamespace: async () => ({ observed: observation, output: {} }) },
      v2Backends: new Map([
        [
          EDGE_FORM_URLS.EdgeKVNamespace,
          {
            id: "kv-backend",
            targetKey: "kv-target",
            async execute(input: V2Execution) {
              calls.push(input);
              return { kind: "unknown" as const };
            },
            async reconcile(input: V2Execution) {
              calls.push(input);
              return { kind: "complete" as const, observed: observation, output: {} };
            },
          },
        ],
      ]),
      auth: { authenticate: async () => principal, authorize: async () => true },
      autoExecute: false,
      leaseMs: 10,
      clock: () => new Date(now),
    });
    const accepted = await host.fetch(
      new Request(`${root}/resources`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
        body: JSON.stringify({ form: EDGE_FORM_URLS.EdgeKVNamespace, name: "fenced", spec: {} }),
      }),
    );
    expect(accepted.status).toBe(202);
    const { id } = (await accepted.json()) as Operation;
    expect(await host.runNext()).toMatchObject({ id, status: "pending" });
    const [row] = await sql.query(
      "SELECT lease_token,backend_key FROM tf_v1_operations WHERE id=?",
      [id],
    );
    expect(calls[0]).toMatchObject({ backendKey: row?.backend_key, leaseToken: row?.lease_token });
    now += 11;
    expect(await host.runNext()).toMatchObject({ id, status: "succeeded" });
    expect(calls[1]).toMatchObject({ backendKey: calls[0]?.backendKey });
    expect(calls[1]?.leaseToken).toBeTruthy();
    expect(calls[1]?.leaseToken).not.toBe(calls[0]?.leaseToken);
    expect(calls).toHaveLength(2);
  } finally {
    db.close();
  }
});

test("private catalogs, CORS, and request limits apply at the Worker fetch boundary", async () => {
  const db = new Database(":memory:");
  try {
    const origin = "http://127.0.0.1:42123";
    const sql = createSqliteSql(db);
    await applyTakoformV1Schema(sql);
    const host = createTakoformV1Host({
      publicOrigin: origin,
      basePath: "",
      allowLoopbackHttp: true,
      sql,
      objects: createMemoryObjectStore(),
      cursorKey: crypto.getRandomValues(new Uint8Array(32)),
      simulateMissingBackends: true,
      auth: {
        authenticate: async (r) =>
          r.headers.get("authorization") === "Bearer owner"
            ? { principal: "owner", label: null }
            : null,
        authorize: async () => true,
      },
      enableSettlement: true,
      publicForms: false,
      publicOfferings: false,
      termsUrl: "https://example.test/terms",
      limits: { maxRequestBytes: 32 },
    });
    const send = (path: string, options: RequestInit = {}) =>
      host.fetch(new Request(origin + path, options));
    const headers = { Authorization: "Bearer owner", Origin: origin };
    for (const path of ["/me", "/forms", "/offerings", "/offerings/missing/revisions/1"]) {
      const denied = await send(`${path}?bad=filter`);
      expect(denied.status).toBe(401);
      expect(denied.headers.get("WWW-Authenticate")).toBe("Bearer");
      const get = await send(path, { headers });
      expect(get.status).toBe(path.includes("revisions") ? 404 : 200);
      expect(get.headers.get("Cache-Control")).toBe("no-store");
      expect(get.headers.get("Access-Control-Allow-Origin")).toBe(origin);
      const head = await send(path, { method: "HEAD", headers });
      expect(head.status).toBe(get.status);
      expect(Object.fromEntries(head.headers)).toEqual(Object.fromEntries(get.headers));
      expect(head.body).toBeNull();
    }
    const preflight = await send("/resources/unknown", {
      method: "OPTIONS",
      headers: { Origin: origin, "Access-Control-Request-Method": "PUT" },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Vary")).toContain("Origin");
    expect(preflight.headers.get("Access-Control-Allow-Headers")).toContain("Expected-Generation");
    expect(preflight.headers.get("Access-Control-Allow-Methods")).toContain("PUT");
    expect((await send("/forms?limit=1&", { headers })).status).toBe(200);
    for (const path of [
      "/forms?limit=0",
      "/forms?limit=1&limit=2",
      "/resources//bad",
      "/resources/a%2Fb",
      "/resources/a%5Cb",
      "/resources/%ff",
      "/forms?cursor=%ff",
    ]) {
      expect((await send(path, { headers })).status, path).toBe(400);
    }
    const bodyHeaders = {
      ...headers,
      "Content-Type": "application/json",
      "Idempotency-Key": crypto.randomUUID(),
    };
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(20));
        controller.enqueue(new Uint8Array(20));
        controller.close();
      },
    });
    expect(
      (await send("/resources", { method: "POST", headers: bodyHeaders, body: stream })).status,
    ).toBe(413);
    expect(
      (
        await send("/resources", {
          method: "POST",
          headers: bodyHeaders,
          body: new Uint8Array([123, 34, 0xff, 34, 58, 49, 125]),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await send("/resources", {
          method: "POST",
          headers: { ...bodyHeaders, "Content-Type": "text/plain" },
          body: "{}",
        })
      ).status,
    ).toBe(415);
    expect(
      (
        await send("/allowances/unknown/close", {
          method: "POST",
          headers: bodyHeaders,
          body: "{}",
        })
      ).status,
    ).toBe(400);
    expect(await sql.query("SELECT COUNT(*) AS n FROM tf_v1_idempotency")).toEqual([{ n: 0 }]);
  } finally {
    db.close();
  }
});

test("organization API key scopes separate resource writes from funding and human session management", async () => {
  const db = new Database(":memory:");
  try {
    const sql = createSqliteSql(db);
    await applyTakoformV1Schema(sql);
    const origin = "https://accounts.example.test";
    const grants = new Map<string, Actor["scopes"]>([
      ["reader", ["resources:read"]],
      ["writer", ["resources:write"]],
      ["wallet-reader", ["wallet:read"]],
      ["wallet-writer", ["wallet:write"]],
      ["checkout-writer", ["payments:write"]],
    ]);
    let isOwner = true;
    const rails = createInMemoryPaymentRailAdapters({ balances: { "org:sample": "20" } });
    const host = createTakoformV1Application({
      publicOrigin: origin,
      basePath: "",
      sql,
      objects: createMemoryObjectStore(),
      cursorKey: crypto.getRandomValues(new Uint8Array(32)),
      simulateMissingBackends: true,
      login: true,
      accounts: {
        async authenticate(header) {
          const key = header?.slice("Bearer ".length) ?? "";
          const scopes = grants.get(key);
          if (!scopes) return null;
          return {
            principalId: "human",
            hostPrincipalId: `key-${key}`,
            kind: "api_key",
            organizationId: "sample",
            scopes,
          };
        },
        async requireOwner(actor, orgId) {
          if (!isOwner || actor.principalId !== "human" || orgId !== "sample")
            throw new AuthError("not_found");
          return {
            id: orgId,
            ownerPrincipalId: "human",
            name: "Sample",
            createdAt: "2026-12-01T00:00:00Z",
          };
        },
      },
      termsUrl: "https://example.test/terms",
      paymentRails: [rails.wallet, rails.checkout],
    });
    const send = (token: string, path: string, body?: unknown) =>
      host.fetch(
        new Request(origin + path, {
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
            "Idempotency-Key": crypto.randomUUID(),
            "Takoform-Organization": "other-org",
          },
          ...(body !== undefined && { method: "POST", body: JSON.stringify(body) }),
        }),
      );
    expect(await (await send("reader", "/me")).json()).toMatchObject({
      principal: "org:sample",
      actor: "key-reader",
    });
    expect(
      (
        await send("reader", "/resources", {
          form: EDGE_FORM_URLS.EdgeKVNamespace,
          name: "forbidden",
          spec: {},
        })
      ).status,
    ).toBe(403);
    const openBody = { method: rails.wallet.support.method, asset: "USD", maxAmount: "3" };
    for (const key of ["writer", "wallet-reader", "checkout-writer"])
      expect((await send(key, "/allowances", openBody)).status).toBe(403);
    expect((await send("writer", "/login/sessions")).status).toBe(403);
    expect((await send("wallet-reader", "/billing/summary")).status).toBe(200);
    expect(await sql.query("SELECT count(*) AS n FROM tf_v1_allowances")).toEqual([{ n: 0 }]);
    const checkoutBody = { ...openBody, method: rails.checkout.support.method };
    expect((await send("wallet-writer", "/allowances", checkoutBody)).status).toBe(403);
    expect((await send("wallet-writer", "/allowances", openBody)).status).toBe(200);
    const checkout = await send("checkout-writer", "/allowances", checkoutBody);
    expect(checkout.status).toBe(202);
    const checkoutAllowance = (await checkout.json()) as Allowance;
    expect((await send("checkout-writer", `/allowances/${checkoutAllowance.id}`)).status).toBe(200);
    expect((await send("checkout-writer", "/billing/summary")).status).toBe(403);
    const redacted = await send("wallet-reader", `/allowances/${checkoutAllowance.id}`);
    expect(redacted.status).toBe(200);
    expect(((await redacted.json()) as Allowance).nextAction).toBeNull();
    const pending = await host.core.startLogin({});
    expect(
      await host.core.approveLogin(pending.id, { principal: "org:sample", actor: "human" }),
    ).toBe(true);
    const session = await host.core.pollLogin(pending.id, { pollSecret: pending.pollSecret });
    if (session.status !== "approved") throw new Error("Expected approved login");
    expect((await send(session.credential.token, "/me")).status).toBe(200);
    isOwner = false;
    expect((await send(session.credential.token, "/me")).status).toBe(401);
  } finally {
    db.close();
  }
});

const principal: PrincipalInfo = { principal: "lifecycle-org", label: "Lifecycle" };
const token = "v1-lifecycle-static-token";
const artifactDigest = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const artifact = {
  artifact: {
    url: "https://artifacts.example.invalid/lifecycle-manifest.json",
    sha256: artifactDigest,
  },
};

function paymentJournal(): PaymentRailJournal {
  const rows = new Map<string, JsonObject>();
  return {
    async read(key) {
      return rows.get(key) ?? null;
    },
    async write(key, value) {
      rows.set(key, value);
    },
    async list(prefix) {
      return [...rows]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, value]) => ({ key, value }));
    },
  };
}

type FakeHold = {
  organizationId: string;
  reference: string;
  amountMicros: number;
  capturedMicros: number;
  status: "live" | "captured" | "released" | "expired";
};

function walletCollaborators() {
  const holds = new Map<string, FakeHold>();
  const receipt = (hold: FakeHold): HoldReceipt => ({
    organizationId: hold.organizationId,
    reference: hold.reference,
    workspaceRef: null,
    attributionPeriodStart: null,
    attributionPeriodEnd: null,
    moneyPolicy: "usd-micros-v2",
    amountMicros: hold.amountMicros,
    pricingRevision: "lifecycle-fixture",
    status: hold.status,
    capturedMicros: hold.capturedMicros,
    releasedMicros: hold.status === "released" ? hold.amountMicros : 0,
    actualMicros: hold.status === "captured" ? String(hold.capturedMicros) : null,
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
    closedAt: hold.status === "live" ? null : new Date().toISOString(),
  });
  const billing: OrgWalletRailDependencies["billing"] = {
    async hold(input: Parameters<OrgWalletRailDependencies["billing"]["hold"]>[0]) {
      const existing = holds.get(input.reference);
      if (existing) return receipt(existing);
      const hold: FakeHold = {
        organizationId: input.organizationId,
        reference: input.reference,
        amountMicros: input.amountMicros,
        capturedMicros: 0,
        status: "live",
      };
      holds.set(input.reference, hold);
      return receipt(hold);
    },
    async readHold(organizationId: string, reference: string) {
      const hold = holds.get(reference);
      if (!hold || hold.organizationId !== organizationId) throw new Error("unknown fixture hold");
      return receipt(hold);
    },
    async capture(input: Parameters<OrgWalletRailDependencies["billing"]["capture"]>[0]) {
      const hold = holds.get(input.reference);
      if (!hold || hold.organizationId !== input.organizationId)
        throw new Error("unknown fixture hold");
      hold.status = "captured";
      hold.capturedMicros = input.amountMicros;
      return receipt(hold);
    },
    async release(organizationId: string, reference: string) {
      const hold = holds.get(reference);
      if (!hold || hold.organizationId !== organizationId) throw new Error("unknown fixture hold");
      hold.status = "released";
      return receipt(hold);
    },
  };
  const deps: OrgWalletRailDependencies = {
    billing,
    organizationId: (owner) => owner.principal,
    journal: paymentJournal(),
    pricingRevision: "lifecycle-fixture",
    settlementBufferSeconds: 60,
  };
  return { deps, holds };
}

function stripeCollaborators() {
  const sessions = new Map<
    string,
    { amountCents: number; metadata: Readonly<Record<string, string>> }
  >();
  const paid = new Set<string>();
  const credited: { organizationId: string; amount: string }[] = [];
  let nextSession = 0;
  const deps: StripeCheckoutRailDependencies = {
    stripe: {
      async createCheckoutSession(input) {
        const id = `lifecycle-session-${++nextSession}`;
        sessions.set(id, { amountCents: input.amountCents, metadata: input.metadata });
        return { id, url: `https://checkout.example.invalid/session/${id}` };
      },
      async getCheckoutSessionStatus(sessionRef) {
        const session = sessions.get(sessionRef);
        if (!session) return { status: "failed", detail: "Fixture session is missing" };
        if (!paid.has(sessionRef)) return { status: "pending" };
        return {
          status: "paid",
          receiptUrl: `https://checkout.example.invalid/receipt/${sessionRef}`,
          amountCents: session.amountCents,
          currency: "usd",
          ...(session.metadata.organizationId !== undefined
            ? { organizationId: session.metadata.organizationId }
            : {}),
          ...(session.metadata.allowanceId !== undefined
            ? { allowanceId: session.metadata.allowanceId }
            : {}),
          ...(session.metadata.attemptId !== undefined
            ? { attemptId: session.metadata.attemptId }
            : {}),
        };
      },
    },
    journal: paymentJournal(),
    organizationId: (owner) => owner.principal,
    async credit(input) {
      credited.push({ organizationId: input.organizationId, amount: input.amount });
    },
    successUrl: "https://takoserver.com/billing/return/success",
    cancelUrl: "https://takoserver.com/billing/return/cancel",
  };
  return {
    deps,
    sessions,
    paid,
    credited,
    confirmAll() {
      for (const id of sessions.keys()) paid.add(id);
    },
  };
}

type JsonResponse<T> = { readonly status: number; readonly body: T };

test("all 18 Takoform v1 Edge Forms complete their HTTP lifecycle with real wallet and checkout rails", async () => {
  const database = new Database(":memory:");
  let server: ReturnType<typeof Bun.serve> | undefined;
  let application: ReturnType<typeof createTakoformV1Application> | undefined;
  const targets = new Map<string, SimulatedEdgeTarget>();
  try {
    const sql = createSqliteSql(database);
    await applyTakoformV1Schema(sql);

    const wallet = walletCollaborators();
    const stripe = stripeCollaborators();
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) =>
        application?.fetch(request) ?? new Response("application starting", { status: 503 }),
    });
    const origin = `http://127.0.0.1:${server.port}`;
    const root = `${origin}/v1`;
    application = createTakoformV1Application({
      sql,
      objects: createMemoryObjectStore(),
      cursorKey: new Uint8Array(32).fill(73),
      privateInputsSealKey: new Uint8Array(32).fill(29),
      allowLoopbackHttp: true,
      publicOrigin: origin,
      basePath: "/v1",
      auth: {
        async authenticate(request) {
          return request.headers.get("authorization") === `Bearer ${token}` ? principal : null;
        },
        async authorize(owner) {
          return owner.principal === principal.principal;
        },
      },
      pricingConfig: pricing,
      orgBilling: wallet.deps,
      stripeCheckout: stripe.deps,
      simulateMissingBackends: true,
      simulation: { state: targets },
      // This simulator has no buffered metering producer after its resources are deleted.
      meteringDrained: async () => targets.size === 0,
      enableSettlement: true,
      termsUrl,
      publicForms: true,
      publicOfferings: true,
      privateInputs: true,
      autoExecute: true,
    });

    const request = async <T = unknown>(
      path: string,
      options: {
        readonly method?: string;
        readonly body?: unknown;
        readonly headers?: Readonly<Record<string, string>>;
      } = {},
    ): Promise<JsonResponse<T>> => {
      const headers = new Headers(options.headers);
      headers.set("Authorization", `Bearer ${token}`);
      if (options.body !== undefined) headers.set("Content-Type", "application/json");
      const response = await fetch(`${root}${path}`, {
        method: options.method ?? "GET",
        headers,
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      });
      const text = await response.text();
      return {
        status: response.status,
        body: (text.length ? JSON.parse(text) : null) as T,
      };
    };
    const idempotency = () => crypto.randomUUID();
    const waitForOperation = async (id: string) => {
      let latest: JsonResponse<Operation> | undefined;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        latest = await request<Operation>(`/operations/${id}`);
        if (latest.body?.status === "succeeded" || latest.body?.status === "failed") return latest;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      throw new Error(`Operation ${id} did not settle over HTTP: ${JSON.stringify(latest?.body)}`);
    };
    const openAllowance = async (method: string, maxAmount: string) => {
      const opened = await request<Allowance>("/allowances", {
        method: "POST",
        headers: { "Idempotency-Key": idempotency() },
        body: { method, asset: "USD", maxAmount, windowSeconds: 3600 },
      });
      return opened;
    };
    const walletOpen = await openAllowance(TAKOFORM_V1_PAYMENT_METHODS.orgWallet, "1000");
    expect(walletOpen.status, JSON.stringify(walletOpen.body)).toBe(200);
    const walletAllowance = walletOpen.body as Allowance;
    expect(walletAllowance.status).toBe("active");

    const checkoutOpen = await openAllowance(TAKOFORM_V1_PAYMENT_METHODS.stripeCheckout, "100");
    expect(checkoutOpen.status).toBe(202);
    const pendingCheckout = checkoutOpen.body as Allowance;
    expect(pendingCheckout.status).toBe("pending");
    expect(stripe.sessions.size).toBe(1);
    stripe.confirmAll();
    const confirmedCheckout = await request(`/allowances/${pendingCheckout.id}`);
    expect(confirmedCheckout.status).toBe(200);
    expect(confirmedCheckout.body).toMatchObject({ id: pendingCheckout.id, status: "active" });

    const catalog = await request<Page<Offering>>("/offerings");
    expect(catalog.status).toBe(200);
    expect(catalog.body.items).toHaveLength(18);
    expect(catalog.body.items.map((offering: { form: string }) => offering.form).sort()).toEqual(
      Object.values(EDGE_FORM_URLS).sort(),
    );
    const offeringByForm = new Map<string, Offering>(
      catalog.body.items.map((offering: Offering) => [offering.form, offering]),
    );
    const walletBinding = (form: string) => {
      const offering = offeringByForm.get(form);
      if (!offering) throw new Error(`Missing generated Offering for ${form}`);
      return {
        offering: { id: offering.id, revision: offering.revision },
        ...(offering.pricing === "metered" ? { allowanceId: walletAllowance.id } : {}),
      };
    };
    const resources: Resource[] = [];
    const byForm = (kind: EdgeFormKind) => {
      const resource = resources.find((r) => r.form === EDGE_FORM_URLS[kind]);
      if (!resource) throw new Error(`Expected a created ${kind}`);
      return resource;
    };
    const ref = (kind: EdgeFormKind) => ({ resourceUid: byForm(kind).uid });
    async function create(
      kind: EdgeFormKind,
      spec: JsonObject,
      privateInputs?: Record<string, string>,
    ) {
      const form = EDGE_FORM_URLS[kind];
      const offering = offeringByForm.get(form);
      if (!offering) throw new Error(`Missing Offering for ${form}`);
      const result = await request("/resources", {
        method: "POST",
        headers: { "Idempotency-Key": idempotency() },
        body: {
          form,
          name: `life-${offering.id}`,
          spec,
          ...(privateInputs && { privateInputs }),
          settlement: walletBinding(form),
        },
      });
      expect(result.status, `POST resource ${offering.id}`).toBe(202);
      const operation = result.body as Operation;
      const completed = await waitForOperation(operation.id);
      expect(completed.status).toBe(200);
      expect(completed.body, `create ${offering.id}`).toMatchObject({
        status: "succeeded",
        resourceUid: operation.resourceUid,
      });
      const read = await request(`/resources/${operation.resourceUid}`);
      expect(read.status).toBe(200);
      expect(read.body).toHaveProperty("uid", operation.resourceUid);
      expect(JSON.stringify(read.body)).not.toContain("private-lifecycle-value");
      resources.push(read.body as Resource);
    }
    await create("EdgeKVNamespace", {});
    await create("ObjectBucket", {});
    await create("SQLiteDatabase", {});
    await create("SQLiteMigrationSet", artifact);
    await create("SQLiteMigrationApplication", {
      database: ref("SQLiteDatabase"),
      migrationSet: ref("SQLiteMigrationSet"),
    });
    await create("AtLeastOnceQueue", { messageRetentionSeconds: 86400 });
    await create("ModuleWorker", {});
    const worker = ref("ModuleWorker");
    await create("ActorNamespace", { worker, className: "Counter" });
    await create("DurableWorkflow", { worker, className: "Workflow" });
    await create("WorkerBundle", artifact);
    await create("StaticAssetBundle", artifact);
    await create(
      "Container",
      {
        image: `registry.example.invalid/acme/app@sha256:${artifactDigest}`,
        httpPort: 8080,
        healthPath: "/health",
        workloadRevision: "lifecycle-1",
        requiredSensitiveVars: ["CONTAINER_TOKEN"],
      },
      { CONTAINER_TOKEN: "container-private-lifecycle-value" },
    );
    const binding = (name: string, kind: EdgeFormKind) => [{ name, resource: ref(kind) }];
    await create(
      "WorkerVersion",
      {
        worker,
        bundle: ref("WorkerBundle"),
        handlers: ["fetch", "scheduled", "queue"],
        requiredSensitiveVars: ["API_TOKEN"],
        kvBindings: binding("KV", "EdgeKVNamespace"),
        bucketBindings: binding("BUCKET", "ObjectBucket"),
        sqliteBindings: binding("DB", "SQLiteDatabase"),
        queueProducerBindings: binding("QUEUE", "AtLeastOnceQueue"),
        serviceBindings: binding("SERVICE", "ModuleWorker"),
        actorBindings: binding("ACTOR", "ActorNamespace"),
        workflowBindings: binding("WORKFLOW", "DurableWorkflow"),
        containerBindings: binding("CONTAINER", "Container"),
        assets: {
          bundle: ref("StaticAssetBundle"),
          runWorkerFirst: true,
          notFoundHandling: "single_page_application",
        },
      },
      { API_TOKEN: "worker-version-private-lifecycle-value" },
    );
    await create("WorkerDeployment", {
      worker,
      versions: [{ workerVersion: ref("WorkerVersion"), weight: 10000 }],
    });
    await create("WorkerEndpoint", { worker });
    await create("WorkerCronTrigger", { worker, cron: "*/5 * * * *" });
    await create("WorkerCustomDomain", { worker, hostname: "lifecycle.example.com" });
    await create("QueueConsumer", {
      worker,
      queue: ref("AtLeastOnceQueue"),
      maxBatchSize: 10,
      maxBatchTimeoutSeconds: 5,
      maxConcurrency: 4,
      maxRetries: 3,
      retryDelaySeconds: 1,
    });
    expect(resources).toHaveLength(18);
    const moduleWorker = byForm("ModuleWorker");
    const workerVersion = byForm("WorkerVersion");
    const versionGet = await request<Resource>(`/resources/${workerVersion.uid}?refresh=true`);
    expect(versionGet.status).toBe(200);
    expect(versionGet.body.observed).toMatchObject({ ready: true, resolvedBindings: true });
    expect(JSON.stringify(versionGet.body)).not.toContain("worker-version-private-lifecycle-value");

    const versionNoOp = await request(`/resources/${workerVersion.uid}`, {
      method: "PUT",
      headers: {
        "Idempotency-Key": idempotency(),
        "Expected-Generation": String(workerVersion.generation),
      },
      body: {
        spec: workerVersion.spec,
      },
    });
    expect(versionNoOp.status).toBe(204);
    const versionForced = await request(`/resources/${workerVersion.uid}`, {
      method: "PUT",
      headers: {
        "Idempotency-Key": idempotency(),
        "Expected-Generation": String(workerVersion.generation),
      },
      body: {
        spec: workerVersion.spec,
        privateInputs: { API_TOKEN: "worker-version-private-lifecycle-value" },
        force: true,
      },
    });
    expect(versionForced.status).toBe(202);
    const forcedOperation = versionForced.body as Operation;
    expect((await waitForOperation(forcedOperation.id)).body).toMatchObject({
      status: "succeeded",
      generation: workerVersion.generation + 1,
    });

    const blockedDelete = await request<{ type: string }>(`/resources/${moduleWorker.uid}`, {
      method: "DELETE",
      headers: {
        "Idempotency-Key": idempotency(),
        "Expected-Generation": String(moduleWorker.generation),
      },
    });
    expect(blockedDelete.status).toBe(409);
    expect(blockedDelete.body.type).toBe("https://takoform.com/v1/problems/dependency-conflict");

    const kv = byForm("EdgeKVNamespace");
    const kvOffering = walletBinding(kv.form).offering;
    const rejectedPutBilling = await fetch(`${root}/resources/${kv.uid}/billing`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "Idempotency-Key": idempotency(),
        "Expected-Generation": String(kv.generation),
      },
      body: JSON.stringify({
        offering: { id: kvOffering.id, revision: kvOffering.revision },
        allowanceId: pendingCheckout.id,
      }),
    });
    expect(rejectedPutBilling.status).toBe(405);
    expect(rejectedPutBilling.headers.get("allow")).toBe("POST");

    const switchToStripe = await request<Resource>(`/resources/${kv.uid}/billing`, {
      method: "POST",
      headers: {
        "Idempotency-Key": idempotency(),
        "Expected-Generation": String(kv.generation),
      },
      body: {
        offering: { id: kvOffering.id, revision: kvOffering.revision },
        allowanceId: pendingCheckout.id,
      },
    });
    expect(switchToStripe.status).toBe(200);
    expect(switchToStripe.body.settlement).toMatchObject({ allowanceId: pendingCheckout.id });
    const switchBackToWallet = await request<Resource>(`/resources/${kv.uid}/billing`, {
      method: "POST",
      headers: {
        "Idempotency-Key": idempotency(),
        "Expected-Generation": String(kv.generation + 1),
      },
      body: {
        offering: { id: kvOffering.id, revision: kvOffering.revision },
        allowanceId: walletAllowance.id,
      },
    });
    expect(switchBackToWallet.status).toBe(200);
    expect(switchBackToWallet.body.settlement).toMatchObject({ allowanceId: walletAllowance.id });

    for (const resource of [...resources].reverse()) {
      const expectedGeneration =
        resource.uid === kv.uid
          ? resource.generation + 2
          : resource.uid === workerVersion.uid
            ? workerVersion.generation + 1
            : resource.generation;
      const removed = await request(`/resources/${resource.uid}`, {
        method: "DELETE",
        headers: {
          "Idempotency-Key": idempotency(),
          "Expected-Generation": String(expectedGeneration),
        },
      });
      expect(removed.status, `DELETE ${resource.name}`).toBe(202);
      const operation = removed.body as Operation;
      expect((await waitForOperation(operation.id)).body).toMatchObject({ status: "succeeded" });
      expect((await request(`/resources/${resource.uid}`)).status).toBe(404);
    }
    expect((await request<Page<Resource>>("/resources")).body.items).toEqual([]);
    expect(targets.size).toBe(0);

    for (const allowance of [walletAllowance, pendingCheckout]) {
      expect((await request<Allowance>(`/allowances/${allowance.id}`)).body.chargedAmount).toBe(
        "0",
      );
      const closed = await request<Allowance>(`/allowances/${allowance.id}/close`, {
        method: "POST",
        headers: { "Idempotency-Key": idempotency() },
      });
      expect(closed.status).toBe(200);
      expect(closed.body.status).toBe("closed");
    }
    expect(stripe.credited).toContainEqual({ organizationId: principal.principal, amount: "100" });
  } finally {
    await server?.stop(true);
    database.close();
  }
});
