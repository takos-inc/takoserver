import { describe, expect, test } from "bun:test";
import pricing from "../../config/shared-hosted-pricing.json";
import type { HoldReceipt } from "../../src/org-billing.ts";
import type { JsonObject, JsonValue } from "../../src/ports.ts";
import { EDGE_FORM_URLS, EDGE_METER_URLS } from "../../src/takoform-v1/edge-catalog.ts";
import {
  adaptV2BackendToV1,
  buildTakoserverEdgeOfferings,
  createSimulatedEdgeBackend,
  getEdgeFormDefinition,
  listEdgeFormDefinitions,
  type SimulatedEdgeTarget,
} from "../../src/takoform-v1/edge-forms.ts";
import { formatDecimalAmount, parseDecimalAmount } from "../../src/takoform-v1/money.ts";
import {
  createInMemoryPaymentRailAdapters,
  createOrgWalletPaymentRailAdapter,
  createStripeCheckoutPaymentRailAdapter,
  type OrgWalletRailDependencies,
  TAKOFORM_V1_PAYMENT_METHODS,
} from "../../src/takoform-v1/payment-rails.ts";
import { TakoformV1Error } from "../../src/takoform-v1/problem.ts";
import type {
  Allowance,
  Operation,
  PrincipalInfo,
  Resource,
  TakoformV1ExecutionContext,
  TakoformV1ObservationContext,
  TakoformV1PaymentAttemptContext,
  TakoformV1ReconcileContext,
} from "../../src/takoform-v1/types.ts";
import { isExactUrl } from "../../src/takoform-v1/validation.ts";
import type { V2Backend, V2BackendResult, V2Execution } from "../../src/takoform-v2/types.ts";

const uid = (resourceUid: string) => ({ resourceUid });
const digest = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const artifact = {
  artifact: { url: "https://artifacts.example.invalid/manifest.json", sha256: digest },
};

const validSpecs: Readonly<Record<keyof typeof EDGE_FORM_URLS, JsonObject>> = {
  ActorNamespace: { worker: uid("worker"), className: "Counter" },
  AtLeastOnceQueue: { messageRetentionSeconds: 86400 },
  Container: {
    image: `registry.example.invalid/acme/app@sha256:${digest}`,
    httpPort: 8080,
    healthPath: "/health",
    workloadRevision: "rev-1",
  },
  DurableWorkflow: { worker: uid("worker"), className: "Workflow" },
  EdgeKVNamespace: {},
  ModuleWorker: {},
  ObjectBucket: {},
  QueueConsumer: {
    queue: uid("queue"),
    worker: uid("worker"),
    maxBatchSize: 10,
    maxBatchTimeoutSeconds: 5,
    maxConcurrency: 4,
    maxRetries: 3,
    retryDelaySeconds: 1,
  },
  SQLiteDatabase: {},
  SQLiteMigrationApplication: { database: uid("database"), migrationSet: uid("migration-set") },
  SQLiteMigrationSet: artifact,
  StaticAssetBundle: artifact,
  WorkerBundle: artifact,
  WorkerCronTrigger: { worker: uid("worker"), cron: "*/5 * * * *" },
  WorkerCustomDomain: { worker: uid("worker"), hostname: "api.example.com" },
  WorkerDeployment: {
    worker: uid("worker"),
    versions: [{ workerVersion: uid("version"), weight: 10000 }],
  },
  WorkerEndpoint: { worker: uid("worker") },
  WorkerVersion: { worker: uid("worker"), bundle: uid("bundle"), handlers: ["fetch"] },
};

function expectInvalidSpec(run: () => unknown) {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(TakoformV1Error);
  expect((caught as TakoformV1Error).status).toBe(422);
  expect((caught as TakoformV1Error).problemName).toBe("invalid-spec");
}

function required<T>(value: T | undefined, name: string): T {
  if (value === undefined) throw new Error(`Missing expected ${name}.`);
  return value;
}

function definition(kind: keyof typeof EDGE_FORM_URLS) {
  return required(getEdgeFormDefinition(EDGE_FORM_URLS[kind]), `${kind} definition`);
}

function validatePrivateInputs(
  form: ReturnType<typeof definition>,
  spec: JsonObject,
  inputs: Readonly<Record<string, string>>,
) {
  const validate = required(form.validatePrivateInputs, `${form.form} private input validator`);
  validate(spec, inputs);
}

function validateUpdatePrivateInputs(
  form: ReturnType<typeof definition>,
  spec: JsonObject,
  previous: Readonly<Record<string, string>>,
  inputs?: Readonly<Record<string, string>>,
) {
  const validate = required(
    form.validateUpdatePrivateInputs,
    `${form.form} update private input validator`,
  );
  validate(spec, previous, inputs);
}

describe("registered Edge Forms", () => {
  test("registers all 18 canonical exact Form URLs and supports exact lookup", () => {
    const definitions = listEdgeFormDefinitions();
    const expected = Object.values(EDGE_FORM_URLS).sort();
    expect(definitions).toHaveLength(18);
    expect(expected.every(isExactUrl)).toBe(true);
    expect(definitions.map((definition) => definition.form).sort()).toEqual(expected);
    for (const url of expected) expect(getEdgeFormDefinition(url)?.form).toBe(url);
    expect(getEdgeFormDefinition(`${expected[0]}?x=1`)).toBeUndefined();
    expect(
      getEdgeFormDefinition("https://edge.forms.takoform.com/forms/ActorNamespace/1.0.0"),
    ).toBeUndefined();
  });

  test("normalizes a valid spec for every registered Form and rejects unknown fields with 422", () => {
    for (const [kind, spec] of Object.entries(validSpecs) as [
      keyof typeof EDGE_FORM_URLS,
      JsonObject,
    ][]) {
      const definition = getEdgeFormDefinition(EDGE_FORM_URLS[kind]);
      expect(definition, kind).toBeDefined();
      expect(definition?.normalizeSpec(spec), kind).toBeDefined();
      for (const value of [
        { ...spec, unexpected: true },
        { ...spec, unexpected: null },
        Object.assign({}, spec, { constructor: "unexpected" }),
        Object.assign({}, spec, { 秘密: "unexpected" }),
      ]) {
        expectInvalidSpec(() => definition?.normalizeSpec(value as JsonObject));
      }
      expectInvalidSpec(() => definition?.normalizeSpec(null as unknown as JsonObject));
    }
  });

  test("allows mutable spec changes and rejects immutable identity changes", () => {
    const container = definition("Container");
    const containerSpec = validSpecs.Container;
    container.validateUpdate(containerSpec, { ...containerSpec, workloadRevision: "rev-2" });

    const version = definition("WorkerVersion");
    expectInvalidSpec(() =>
      version.validateUpdate(validSpecs.WorkerVersion, {
        ...validSpecs.WorkerVersion,
        worker: uid("other-worker"),
      }),
    );

    const deployment = definition("WorkerDeployment");
    deployment.validateUpdate(validSpecs.WorkerDeployment, {
      worker: uid("worker"),
      versions: [
        { workerVersion: uid("version"), weight: 9000 },
        { workerVersion: uid("canary"), weight: 1000 },
      ],
    });
    expectInvalidSpec(() =>
      deployment.validateUpdate(validSpecs.WorkerDeployment, {
        ...validSpecs.WorkerDeployment,
        worker: uid("other-worker"),
      }),
    );

    const migration = definition("SQLiteMigrationApplication");
    expectInvalidSpec(() =>
      migration.validateUpdate(validSpecs.SQLiteMigrationApplication, {
        ...validSpecs.SQLiteMigrationApplication,
        database: uid("other-database"),
      }),
    );
  });

  test("extracts every WorkerVersion binding reference with concrete array paths", () => {
    const form = definition("WorkerVersion");
    const bindings = {
      kvBindings: "kv",
      bucketBindings: "bucket",
      sqliteBindings: "sqlite",
      queueProducerBindings: "queue",
      serviceBindings: "service",
      actorBindings: "actor",
      workflowBindings: "workflow",
      containerBindings: "container",
    } as const;
    const spec: Record<string, JsonValue> = {
      worker: uid("worker"),
      bundle: uid("bundle"),
      handlers: ["fetch"],
      assets: { bundle: uid("assets"), runWorkerFirst: true, notFoundHandling: "none" },
    };
    for (const [key, target] of Object.entries(bindings)) {
      spec[key] = [{ name: key, resource: uid(target) }];
    }
    const references = form.extractReferences(spec as JsonObject);
    const byPath = new Map(references.map((reference) => [reference.path, reference]));
    expect([...byPath.keys()].sort()).toEqual([
      "actorBindings[0].resource",
      "assets.bundle",
      "bucketBindings[0].resource",
      "bundle",
      "containerBindings[0].resource",
      "kvBindings[0].resource",
      "queueProducerBindings[0].resource",
      "serviceBindings[0].resource",
      "sqliteBindings[0].resource",
      "worker",
      "workflowBindings[0].resource",
    ]);
    expect(byPath.get("serviceBindings[0].resource")?.allowedForms).toEqual([
      EDGE_FORM_URLS.ModuleWorker,
    ]);
    expect(byPath.get("containerBindings[0].resource")?.allowedForms).toEqual([
      EDGE_FORM_URLS.Container,
    ]);
    expect(byPath.get("worker")).toMatchObject({
      allowedForms: [EDGE_FORM_URLS.ModuleWorker],
      immutable: true,
      mutatesTarget: true,
    });
    expect(byPath.get("bundle")).toMatchObject({
      allowedForms: [EDGE_FORM_URLS.WorkerBundle],
      immutable: true,
      mutatesTarget: false,
    });
    expect(byPath.get("assets.bundle")).toMatchObject({
      allowedForms: [EDGE_FORM_URLS.StaticAssetBundle],
      immutable: true,
      mutatesTarget: false,
    });
    for (const [key, target] of Object.entries(bindings)) {
      expect(byPath.get(`${key}[0].resource`)?.allowedForms).toEqual([
        EDGE_FORM_URLS[
          (
            {
              kvBindings: "EdgeKVNamespace",
              bucketBindings: "ObjectBucket",
              sqliteBindings: "SQLiteDatabase",
              queueProducerBindings: "AtLeastOnceQueue",
              serviceBindings: "ModuleWorker",
              actorBindings: "ActorNamespace",
              workflowBindings: "DurableWorkflow",
              containerBindings: "Container",
            } as const
          )[key as keyof typeof bindings]
        ],
      ]);
      expect(byPath.get(`${key}[0].resource`)?.resourceUid).toBe(target);
      expect(byPath.get(`${key}[0].resource`)).toMatchObject({
        immutable: true,
        mutatesTarget: true,
      });
    }
  });

  test("extracts deployment, migration, consumer and domain references; Container owns no references", () => {
    const deployment = definition("WorkerDeployment").extractReferences({
      worker: uid("worker"),
      versions: [
        { workerVersion: uid("version-a"), weight: 7500 },
        { workerVersion: uid("version-b"), weight: 2500 },
      ],
    });
    expect(deployment.map((reference) => [reference.path, reference.resourceUid])).toEqual([
      ["worker", "worker"],
      ["versions[0].workerVersion", "version-a"],
      ["versions[1].workerVersion", "version-b"],
    ]);
    expect(deployment[0]).toMatchObject({
      allowedForms: [EDGE_FORM_URLS.ModuleWorker],
      immutable: true,
      mutatesTarget: true,
    });
    expect(deployment[1]).toMatchObject({
      allowedForms: [EDGE_FORM_URLS.WorkerVersion],
      immutable: false,
      mutatesTarget: false,
    });

    const migration = definition("SQLiteMigrationApplication").extractReferences(
      validSpecs.SQLiteMigrationApplication,
    );
    expect(migration.map((reference) => [reference.path, reference.mutatesTarget])).toEqual([
      ["database", true],
      ["migrationSet", false],
    ]);
    expect(migration.every((reference) => reference.immutable)).toBe(true);
    expect(migration[0]?.allowedForms).toEqual([EDGE_FORM_URLS.SQLiteDatabase]);
    expect(migration[1]?.allowedForms).toEqual([EDGE_FORM_URLS.SQLiteMigrationSet]);

    const consumerSpec = { ...validSpecs.QueueConsumer, deadLetterQueue: uid("dlq") };
    const consumer = definition("QueueConsumer").extractReferences(consumerSpec);
    expect(consumer.map((reference) => [reference.path, reference.resourceUid])).toEqual([
      ["queue", "queue"],
      ["worker", "worker"],
      ["deadLetterQueue", "dlq"],
    ]);
    expect(consumer.map((reference) => [reference.immutable, reference.mutatesTarget])).toEqual([
      [true, true],
      [true, true],
      [false, true],
    ]);

    const domain = definition("WorkerCustomDomain").extractReferences(
      validSpecs.WorkerCustomDomain,
    );
    expect(domain.map((reference) => reference.path)).toEqual(["worker"]);
    expect(domain[0]).toMatchObject({
      allowedForms: [EDGE_FORM_URLS.ModuleWorker],
      immutable: true,
      mutatesTarget: true,
    });
    expect(definition("Container").extractReferences(validSpecs.Container)).toEqual([]);
  });

  test("validates declared WorkerVersion and Container private inputs without exposing them", () => {
    const workerVersion = definition("WorkerVersion");
    const versionSpec = { ...validSpecs.WorkerVersion, requiredSensitiveVars: ["API_TOKEN"] };
    validatePrivateInputs(workerVersion, versionSpec, { API_TOKEN: "secret-value" });
    validateUpdatePrivateInputs(workerVersion, versionSpec, { API_TOKEN: "secret-value" });
    expectInvalidSpec(() =>
      validateUpdatePrivateInputs(
        workerVersion,
        versionSpec,
        { API_TOKEN: "old" },
        { API_TOKEN: "rotated" },
      ),
    );
    expectInvalidSpec(() => validatePrivateInputs(workerVersion, versionSpec, {}));
    expectInvalidSpec(() => validatePrivateInputs(workerVersion, versionSpec, { API_TOKEN: "" }));
    expectInvalidSpec(() =>
      validatePrivateInputs(workerVersion, versionSpec, { API_TOKEN: "secret\0value" }),
    );
    expectInvalidSpec(() =>
      validatePrivateInputs(workerVersion, versionSpec, { API_TOKEN: "x".repeat(16385) }),
    );

    const container = definition("Container");
    const containerSpec = { ...validSpecs.Container, requiredSensitiveVars: ["REGISTRY_TOKEN"] };
    validatePrivateInputs(container, containerSpec, { REGISTRY_TOKEN: "registry-secret" });
    expectInvalidSpec(() =>
      validatePrivateInputs(container, containerSpec, { OTHER: "registry-secret" }),
    );
    validateUpdatePrivateInputs(container, containerSpec, { REGISTRY_TOKEN: "registry-secret" });
    validateUpdatePrivateInputs(container, containerSpec, {
      REGISTRY_TOKEN: "registry-secret",
      OPTIONAL_TOKEN: "keep",
    });
    validateUpdatePrivateInputs(
      container,
      containerSpec,
      { REGISTRY_TOKEN: "old" },
      { REGISTRY_TOKEN: "rotated" },
    );
    expectInvalidSpec(() =>
      validateUpdatePrivateInputs(
        container,
        { ...containerSpec, requiredSensitiveVars: ["REGISTRY_TOKEN", "NEW_TOKEN"] },
        { REGISTRY_TOKEN: "old" },
      ),
    );
    expect(
      container.normalizeSpec({ ...validSpecs.Container, environment: { APP_MODE: "production" } })
        .environment,
    ).toEqual({ APP_MODE: "production" });
    expectInvalidSpec(() =>
      container.normalizeSpec({
        ...validSpecs.Container,
        environment: { CLOUDFLARE_API_TOKEN: "value" },
      }),
    );
  });

  test("validates Container image syntax including localhost while keeping artifact SSRF checks strict", () => {
    const container = definition("Container");
    expect(container.normalizeSpec(validSpecs.Container).image).toBe(validSpecs.Container.image);
    for (const validLocal of [
      `localhost/acme/app@sha256:${digest}`,
      `localhost:5000/acme/app@sha256:${digest}`,
    ]) {
      expect(container.normalizeSpec({ ...validSpecs.Container, image: validLocal }).image).toBe(
        validLocal,
      );
    }
    for (const image of [
      `127.0.0.1/acme/app@sha256:${digest}`,
      `10.0.0.1/acme/app@sha256:${digest}`,
      `myregistry/acme/app@sha256:${digest}`,
      `registry.0x7f/acme/app@sha256:${digest}`,
      `registry.123/acme/app@sha256:${digest}`,
      `localhost:0/acme/app@sha256:${digest}`,
      `localhost:05000/acme/app@sha256:${digest}`,
      `user@registry.example.invalid/acme/app@sha256:${digest}`,
    ]) {
      expectInvalidSpec(() => container.normalizeSpec({ ...validSpecs.Container, image }));
    }
    for (const badArtifactUrl of [
      "https://localhost/manifest.json",
      "https://registry.internal/manifest.json",
      "https://bad.0x7f/manifest.json",
      "https://bad.123/manifest.json",
    ]) {
      expectInvalidSpec(() =>
        definition("WorkerBundle").normalizeSpec({
          artifact: { url: badArtifactUrl, sha256: digest },
        }),
      );
    }
    expectInvalidSpec(() =>
      definition("WorkerCustomDomain").normalizeSpec({
        worker: uid("worker"),
        hostname: "café.example",
      }),
    );
  });
});

function bridgeContext(
  action: Operation["action"] = "create",
  confirmed = true,
): TakoformV1ExecutionContext {
  const resource = {
    uid: "resource-1",
    form: EDGE_FORM_URLS.WorkerVersion,
    name: "worker-version",
    clientReference: null,
    generation: 7,
    confirmed: confirmed ? { generation: 6, spec: { old: true } } : null,
    observedAt: "2026-12-04T00:00:00Z",
    phase: "pending",
    spec: { desired: true },
    observed: { ready: false },
    output: { endpoint: "https://example.invalid" },
    lastOperation: "op-7",
    lastError: null,
    createdAt: "2026-12-04T00:00:00Z",
  } satisfies Resource;
  const operation = {
    id: "op-7",
    resourceUid: resource.uid,
    action,
    generation: 7,
    createdAt: "2026-12-04T00:00:00Z",
    updatedAt: "2026-12-04T00:00:00Z",
    status: "pending",
    reconciling: false,
    effect: "none",
  } satisfies Operation;
  const principal: PrincipalInfo = { principal: "org:org-1", label: null };
  return {
    principal,
    resource,
    operation,
    sql: {} as TakoformV1ExecutionContext["sql"],
    objects: {} as TakoformV1ExecutionContext["objects"],
    clock: () => new Date("2026-12-04T00:00:00Z"),
    privateInputs: { API_TOKEN: "private-value" },
  };
}

describe("v2 backend bridge", () => {
  test("maps all five v2 results and preserves accepted execution context and secret scope", async () => {
    const results: V2BackendResult[] = [
      { kind: "complete", observed: { ready: true, resolvedBindings: true }, output: {} },
      { kind: "continue" },
      { kind: "no_effect", code: "rejected", message: "No effect" },
      {
        kind: "partial",
        code: "partial_effect",
        message: "Partial",
        observed: { ready: false, resolvedBindings: true },
        output: {},
      },
      { kind: "unknown", code: "uncertain", message: "Uncertain" },
    ];
    const executions: V2Execution[] = [];
    let reconcileInput: V2Execution | undefined;
    const backend: V2Backend = {
      id: "backend-id",
      targetKey: "target-key",
      async execute(input) {
        executions.push(input);
        return required(results.shift(), "v2 backend result");
      },
      async reconcile(input) {
        reconcileInput = input;
        return { kind: "unknown", code: "uncertain", message: "Still uncertain" };
      },
    };
    const bridge = adaptV2BackendToV1(backend, {
      principalToSpace: (principal) => `space:${principal}`,
      leaseToken: () => "lease-token",
      observe: async () => ({ observed: { ready: true, resolvedBindings: true }, output: {} }),
    });
    const ctx = bridgeContext();
    const invoke = (action: "create" | "update" | "delete") =>
      bridge[action]({ ...ctx, operation: { ...ctx.operation, action } });

    expect(await invoke("create")).toEqual({
      status: "succeeded",
      effect: "complete",
      observed: { ready: true, resolvedBindings: true },
      output: {},
    });
    expect(await invoke("update")).toEqual({ status: "pending", effect: "partial" });
    expect(await invoke("update")).toEqual({
      status: "failed",
      effect: "none",
      error: { code: "rejected", message: "No effect" },
    });
    expect(await invoke("update")).toEqual({
      status: "failed",
      effect: "partial",
      observed: { ready: false, resolvedBindings: true },
      output: {},
      error: { code: "partial_effect", message: "Partial" },
    });
    expect(await invoke("delete")).toEqual({
      status: "pending",
      effect: "unknown",
      error: { code: "uncertain", message: "Uncertain" },
    });

    expect(executions).toHaveLength(5);
    expect(executions[0]).toMatchObject({
      operationId: "op-7",
      backendKey: "op-7",
      leaseToken: "lease-token",
      backendId: "backend-id",
      targetKey: "target-key",
      resourceUid: "resource-1",
      principal: "org:org-1",
      space: "space:org:org-1",
      generation: 7,
      action: "create",
      form: EDGE_FORM_URLS.WorkerVersion,
      spec: { desired: true },
      privateInputs: { API_TOKEN: "private-value" },
    });
    expect(executions[4]).not.toHaveProperty("privateInputs");

    const reconcileCtx: TakoformV1ReconcileContext = {
      ...ctx,
      operation: { ...ctx.operation, status: "pending", reconciling: true, effect: "unknown" },
    };
    expect(await bridge.reconcile(reconcileCtx)).toEqual({
      status: "pending",
      effect: "unknown",
      error: { code: "uncertain", message: "Still uncertain" },
    });
    expect(reconcileInput).toMatchObject({
      operationId: "op-7",
      backendKey: "op-7",
      leaseToken: "lease-token",
      previousObserved: { ready: false },
      previousOutput: { endpoint: "https://example.invalid" },
    });
  });

  test("malformed native snapshots keep completion pending and fail live observation", async () => {
    const unsafe = {
      observed: { ready: true, resolvedBindings: true, privateDebug: "internal" },
      output: {},
    };
    const result = async () => ({ kind: "complete" as const, ...unsafe });
    const bridge = adaptV2BackendToV1(
      {
        id: "native-worker-version",
        targetKey: "target",
        execute: result,
        reconcile: result,
      },
      { observe: async () => unsafe },
    );
    const ctx = bridgeContext();
    expect(await bridge.create(ctx)).toEqual({ status: "pending", effect: "unknown" });
    expect(await bridge.reconcile(ctx)).toEqual({ status: "pending", effect: "unknown" });
    await expect(bridge.observe(ctx)).rejects.toMatchObject({ status: 503 });
  });

  test("uses the documented default space mapping and supplied observe callback", async () => {
    let execution: V2Execution | undefined;
    const backend: V2Backend = {
      id: "b",
      targetKey: "t",
      async execute(input) {
        execution = input;
        return { kind: "continue" };
      },
      async reconcile() {
        return { kind: "continue" };
      },
    };
    let observedContext: TakoformV1ObservationContext | undefined;
    const bridge = adaptV2BackendToV1(backend, {
      observe: async (context) => {
        observedContext = context;
        return { observed: { ready: true, resolvedBindings: true }, output: {} };
      },
    });
    const ctx = bridgeContext();
    await bridge.create(ctx);
    expect(execution?.space).toBe("org-1");
    expect(await bridge.observe(ctx)).toEqual({
      observed: { ready: true, resolvedBindings: true },
      output: {},
    });
    expect(observedContext?.resource.uid).toBe("resource-1");
  });
});

describe("Takoserver Edge Offerings", () => {
  test("builds all 18 offerings with exact Form and Meter URLs and safe free terms", () => {
    const acceptedMethods = ["https://takoserver.com/payment-methods/org-wallet/1.0.0"];
    const offerings = buildTakoserverEdgeOfferings(pricing, {
      termsUrl: "https://takoserver.com/legal/terms",
      acceptedMethods,
      exitGraceSeconds: 86400,
    });
    expect(offerings).toHaveLength(18);
    expect(offerings.map((offering) => offering.form).sort()).toEqual(
      Object.values(EDGE_FORM_URLS).sort(),
    );
    expect(
      offerings.every(
        (offering) =>
          offering.termsUrl === "https://takoserver.com/legal/terms" &&
          offering.exitGraceSeconds === 86400,
      ),
    ).toBe(true);

    for (const offering of offerings) {
      if (offering.pricing === "free") {
        expect(offering.components).toEqual([]);
        expect(offering.acceptedMethods).toEqual([]);
      } else {
        expect(offering.pricing).toBe("metered");
        expect(offering.components.length).toBeGreaterThan(0);
        expect(offering.acceptedMethods).toEqual(acceptedMethods);
        for (const component of offering.components) {
          if (component.kind === "metered") {
            expect(component.meter).toBe(
              EDGE_METER_URLS[component.id as keyof typeof EDGE_METER_URLS],
            );
            expect(component.unitPrice).toMatch(/^(0|[1-9]\d*)(\.\d{1,8})?$/);
            expect(component.unitQuantity).toMatch(/^[1-9]\d{0,17}$/);
          } else {
            throw new Error(`Unexpected action price in generated offering ${offering.id}.`);
          }
        }
      }
    }
  });

  test("preserves exact decimal rates and converts Container units to their Edge meters", () => {
    const offerings = buildTakoserverEdgeOfferings(pricing, {
      termsUrl: "https://takoserver.com/legal/terms",
      acceptedMethods: ["https://takoserver.com/payment-methods/org-wallet/1.0.0"],
    });
    const container = required(
      offerings.find((offering) => offering.form === EDGE_FORM_URLS.Container),
      "Container offering",
    );
    const byId = new Map(container.components.map((component) => [component.id, component]));
    expect(byId.get("container-vcpu-ms")).toMatchObject({
      meter: EDGE_METER_URLS["container-vcpu-ms"],
      unitQuantity: "1000",
      unitPrice: "0.00006",
    });
    expect(parseDecimalAmount("0.00006")).toBe(6000n);
    expect(byId.get("container-memory-mib-seconds")).toMatchObject({
      meter: EDGE_METER_URLS["container-memory-mib-seconds"],
      unitQuantity: "1024000",
      unitPrice: "0.0075",
    });
    expect(byId.get("container-egress-bytes")).toMatchObject({
      meter: EDGE_METER_URLS["container-egress-bytes"],
      unitQuantity: "1000000000",
      unitPrice: "0.075",
    });
    expect(byId.get("container-image-storage-byte-seconds")).toMatchObject({
      meter: EDGE_METER_URLS["container-image-storage-byte-seconds"],
      unitQuantity: (1_000_000_000n * 2_592_000n).toString(),
      unitPrice: "0.045",
    });

    const queue = required(
      offerings.find((offering) => offering.form === EDGE_FORM_URLS.AtLeastOnceQueue),
      "AtLeastOnceQueue offering",
    );
    expect(queue.pricing).toBe("metered");
    expect(queue.components).toEqual([
      {
        id: "queue-operations",
        kind: "metered",
        meter: EDGE_METER_URLS["queue-operations"],
        unitQuantity: "1000000",
        unitPrice: "1.2",
      },
    ]);

    const actor = required(
      offerings.find((offering) => offering.form === EDGE_FORM_URLS.ActorNamespace),
      "ActorNamespace offering",
    );
    expect(actor.pricing).toBe("metered");
    const actorById = new Map(actor.components.map((component) => [component.id, component]));
    expect(actorById.get("actor-requests")).toMatchObject({
      meter: EDGE_METER_URLS["actor-requests"],
      unitQuantity: "1000000",
      unitPrice: "0.45",
    });
    expect(actorById.get("actor-duration-ms")).toMatchObject({
      meter: EDGE_METER_URLS["actor-duration-ms"],
      unitQuantity: "10000000",
      unitPrice: "0.046875",
    });
    expect(actorById.get("actor-storage-byte-seconds")).toMatchObject({
      meter: EDGE_METER_URLS["actor-storage-byte-seconds"],
      unitQuantity: (1_000_000_000n * 2_592_000n).toString(),
      unitPrice: "0.6",
    });

    const workflow = required(
      offerings.find((offering) => offering.form === EDGE_FORM_URLS.DurableWorkflow),
      "DurableWorkflow offering",
    );
    expect(workflow.pricing).toBe("metered");
    expect(workflow.components).toEqual([
      {
        id: "workflow-steps",
        kind: "metered",
        meter: EDGE_METER_URLS["workflow-steps"],
        unitQuantity: "100000",
        unitPrice: "2.4",
      },
    ]);

    // Every canonical Edge Meter 1.0.0 is published in at least one metered Offering.
    const publishedMeters = new Set(
      offerings.flatMap((offering) =>
        offering.components.flatMap((component) =>
          component.kind === "metered" ? [component.meter] : [],
        ),
      ),
    );
    expect([...publishedMeters].sort()).toEqual(Object.values(EDGE_METER_URLS).sort());

    expect(() =>
      buildTakoserverEdgeOfferings(pricing, {
        termsUrl: "javascript:alert(1)",
        acceptedMethods: ["https://takoserver.com/payment-methods/org-wallet/1.0.0"],
      }),
    ).toThrow();
    expect(() =>
      buildTakoserverEdgeOfferings(pricing, {
        termsUrl: "https://takoserver.com/legal/terms",
        acceptedMethods: [
          "https://takoserver.com/payment-methods/org-wallet/1.0.0",
          "https://takoserver.com/payment-methods/org-wallet/1.0.0",
        ],
      }),
    ).toThrow();
  });

  test("uses exact bigint arithmetic for provider rates larger than Number.MAX_SAFE_INTEGER", () => {
    const largePricing = structuredClone(pricing);
    largePricing.meters["wfp.requests"].cloudflareCostMicros = "9007199254740993";
    const offering = required(
      buildTakoserverEdgeOfferings(largePricing, {
        termsUrl: "https://takoserver.com/legal/terms",
        acceptedMethods: ["https://takoserver.com/payment-methods/org-wallet/1.0.0"],
      }).find((candidate) => candidate.form === EDGE_FORM_URLS.ModuleWorker),
      "ModuleWorker offering",
    );
    const component = offering.components.find((item) => item.id === "worker-requests");
    expect(component?.kind).toBe("metered");
    if (component?.kind !== "metered") throw new Error("Expected metered request price");
    expect(parseDecimalAmount(component.unitPrice)).toBe(9007199254740993n * 3n * 100n);
  });
});

function paymentContext(allowanceId: string, attemptId: string): TakoformV1PaymentAttemptContext {
  return {
    principal: { principal: "org:org-1", label: "Org" },
    allowanceId,
    attemptId,
    idempotencyKey: `idem-${attemptId}-00000001`,
  };
}

function paymentAllowance(
  id: string,
  method: string,
  chargedAmount: string,
  billedAmount: string,
): Allowance {
  return {
    id,
    asset: "USD",
    method,
    billingModel: "prepaid",
    clientReference: null,
    status: "active",
    maxAmount: "20.00",
    chargedAmount,
    heldAmount: "0",
    availableAmount: "0",
    billedAmount,
    windowSeconds: 3600,
    windowStartedAt: null,
    windowExpiresAt: null,
    stoppedAt: null,
    nextAction: null,
    receiptUrl: null,
    failureMessage: null,
    settlement: null,
    createdAt: "2026-12-04T00:00:00Z",
  };
}

describe("Takoserver payment rails", () => {
  test("advertises the Host payment methods and supports wallet open, fund, reconcile and billed close", async () => {
    const rails = createInMemoryPaymentRailAdapters({ balances: { "org:org-1": "10.00" } });
    expect(rails.wallet.support.refundPolicy).toBe("full");
    expect(rails.checkout.support.refundPolicy).toBe("full");
    expect(rails.orgWallet.support.refundPolicy).toBe("credit_only");
    expect(rails.stripeCheckout.support.refundPolicy).toBe("credit_only");
    expect(rails.orgWallet.support).toMatchObject({
      method: TAKOFORM_V1_PAYMENT_METHODS.orgWallet,
      billingModel: "prepaid",
      supportsTopUp: true,
      supportsStanding: true,
      autonomous: true,
    });
    expect(rails.stripeCheckout.support).toMatchObject({
      method: TAKOFORM_V1_PAYMENT_METHODS.stripeCheckout,
      billingModel: "prepaid",
      autonomous: false,
      challengeRequired: false,
    });
    expect(rails.invoice.support).toMatchObject({
      billingModel: "postpaid",
      supportsStanding: true,
      supportsTopUp: false,
      refundPolicy: "none",
    });
    const invoiceContext = paymentContext("invoice-allowance", "invoice-open");
    expect(
      await rails.invoice.open(invoiceContext, {
        method: rails.invoice.support.method,
        asset: "USD",
        maxAmount: "10.00",
      }),
    ).toEqual({ status: "confirmed", receiptUrl: null });
    expect(
      await rails.invoice.fund(
        paymentContext("invoice-allowance", "invoice-fund"),
        paymentAllowance("invoice-allowance", rails.invoice.support.method, "0", "0"),
        { addAmount: "1.00" },
      ),
    ).toMatchObject({ status: "failed" });
    expect(
      await rails.invoice.close(
        paymentContext("invoice-allowance", "invoice-close"),
        paymentAllowance("invoice-allowance", rails.invoice.support.method, "0", "0"),
      ),
    ).toEqual({ status: "confirmed", receiptUrl: null });

    const openContext = paymentContext("wallet-allowance", "wallet-open");
    const openRequest = {
      method: TAKOFORM_V1_PAYMENT_METHODS.orgWallet,
      asset: "USD",
      maxAmount: "4.00",
    };
    expect(await rails.wallet.open(openContext, openRequest)).toEqual({
      status: "confirmed",
      receiptUrl: null,
    });
    expect(rails.getWalletBalance("org:org-1")).toBe("6");
    const allowance = paymentAllowance(
      "wallet-allowance",
      TAKOFORM_V1_PAYMENT_METHODS.orgWallet,
      "1.00",
      "4.50",
    );
    expect(await rails.wallet.reconcile(openContext, allowance)).toEqual({
      status: "confirmed",
      receiptUrl: null,
    });

    const fundContext = paymentContext(allowance.id, "wallet-fund");
    expect(await rails.wallet.fund(fundContext, allowance, { addAmount: "2.00" })).toEqual({
      status: "confirmed",
      receiptUrl: null,
    });
    expect(rails.getWalletBalance("org:org-1")).toBe("4");

    const rejectedTopUp = paymentContext(allowance.id, "wallet-overfund");
    expect(await rails.wallet.fund(rejectedTopUp, allowance, { addAmount: "10.00" })).toMatchObject(
      { status: "failed" },
    );
    expect(await rails.wallet.reconcile(rejectedTopUp, allowance)).toMatchObject({
      status: "failed",
    });

    rails.faults.walletRelease = "release acknowledgement lost";
    const closeContext = paymentContext(allowance.id, "wallet-close");
    expect(await rails.wallet.close(closeContext, allowance)).toEqual({
      status: "pending",
      nextAction: null,
    });
    delete rails.faults.walletRelease;
    expect(await rails.wallet.reconcile(closeContext, allowance)).toEqual({
      status: "confirmed",
      receiptUrl: null,
    });
    // Close uses the actually charged amount and returns the unspent held balance.
    expect(rails.getWalletBalance("org:org-1")).toBe("9");

    const failed = createInMemoryPaymentRailAdapters({
      balances: { "org:org-1": "5.00" },
      faults: { walletHold: "temporary wallet outage" },
    });
    const retryContext = paymentContext("retry-wallet", "retry-open");
    const retryAllowance = paymentAllowance(
      "retry-wallet",
      TAKOFORM_V1_PAYMENT_METHODS.orgWallet,
      "0.00",
      "0.00",
    );
    expect(
      await failed.wallet.open(retryContext, {
        method: TAKOFORM_V1_PAYMENT_METHODS.orgWallet,
        asset: "USD",
        maxAmount: "1.00",
      }),
    ).toEqual({ status: "pending", nextAction: null });
    expect(await failed.wallet.reconcile(retryContext, retryAllowance)).toEqual({
      status: "pending",
      nextAction: null,
    });
    delete failed.faults.walletHold;
    expect(await failed.wallet.reconcile(retryContext, retryAllowance)).toEqual({
      status: "confirmed",
      receiptUrl: null,
    });
    expect(await failed.wallet.reconcile(retryContext, retryAllowance)).toMatchObject({
      status: "confirmed",
    });
    expect(failed.getWalletBalance("org:org-1")).toBe("4");
  });

  test("escrows standing wallet funding before a short-lived hold expires and credits unused deposits", async () => {
    const records = new Map<string, JsonObject>();
    const journal = {
      async read(key: string) {
        return records.get(key) ?? null;
      },
      async write(key: string, value: JsonObject) {
        records.set(key, value);
      },
      async list(prefix: string) {
        return [...records]
          .filter(([key]) => key.startsWith(prefix))
          .map(([key, value]) => ({ key, value }));
      },
    };
    const reservations = new Map<
      string,
      { org: string; amount: number; captured: number; status: "live" | "captured" | "released" }
    >();
    const creditCalls: { organizationId: string; amountMicros: number; idempotencyKey: string }[] =
      [];
    const receipt = (
      organizationId: string,
      reference: string,
      hold: { amount: number; captured: number; status: "live" | "captured" | "released" },
    ): HoldReceipt => ({
      organizationId,
      reference,
      workspaceRef: null,
      attributionPeriodStart: null,
      attributionPeriodEnd: null,
      moneyPolicy: "usd-micros-v2",
      amountMicros: hold.amount,
      pricingRevision: "short-ttl",
      status: hold.status,
      capturedMicros: hold.captured,
      releasedMicros: hold.status === "live" ? 0 : hold.amount - hold.captured,
      actualMicros: hold.status === "captured" ? String(hold.captured) : null,
      createdAt: "2026-12-04T00:00:00Z",
      expiresAt: new Date(Date.now() + 1000).toISOString(),
      closedAt: null,
    });
    const billing = {
      async hold(input: { organizationId: string; reference: string; amountMicros: number }) {
        if (!reservations.has(input.reference)) {
          reservations.set(input.reference, {
            org: input.organizationId,
            amount: input.amountMicros,
            captured: 0,
            status: "live",
          });
        }
        const hold = required(reservations.get(input.reference), "short-lived wallet hold");
        return receipt(input.organizationId, input.reference, hold);
      },
      async readHold(organizationId: string, reference: string) {
        const hold = required(reservations.get(reference), "short-lived wallet hold");
        return receipt(organizationId, reference, hold);
      },
      async capture(input: { organizationId: string; reference: string; amountMicros: number }) {
        const hold = required(reservations.get(input.reference), "short-lived wallet hold");
        hold.captured = input.amountMicros;
        hold.status = "captured";
        return receipt(input.organizationId, input.reference, hold);
      },
      async release(organizationId: string, reference: string) {
        const hold = required(reservations.get(reference), "short-lived wallet hold");
        hold.status = "released";
        return receipt(organizationId, reference, hold);
      },
    };
    const wallet = createOrgWalletPaymentRailAdapter({
      billing: billing as unknown as OrgWalletRailDependencies["billing"],
      organizationId: (principal) => principal.principal,
      journal,
      pricingRevision: "short-ttl",
      async credit(input) {
        creditCalls.push(input);
      },
    });
    const method = TAKOFORM_V1_PAYMENT_METHODS.orgWallet;
    const openContext = paymentContext("standing-wallet", "standing-open");
    expect(
      await wallet.open(openContext, {
        method,
        asset: "USD",
        maxAmount: "4.00",
      }),
    ).toEqual({ status: "confirmed", receiptUrl: null });
    const allowance = {
      ...paymentAllowance("standing-wallet", method, "1.00", "1.00"),
      windowSeconds: null,
    };
    expect(await wallet.reconcile(openContext, allowance)).toEqual({
      status: "confirmed",
      receiptUrl: null,
    });
    expect(
      [...reservations.values()].map((hold) => [hold.amount, hold.captured, hold.status]),
    ).toEqual([[4_000_000, 4_000_000, "captured"]]);

    const fundContext = paymentContext(allowance.id, "standing-fund");
    expect(await wallet.fund(fundContext, allowance, { addAmount: "2.00" })).toEqual({
      status: "confirmed",
      receiptUrl: null,
    });
    expect(
      [...reservations.values()].map((hold) => [hold.amount, hold.captured, hold.status]),
    ).toEqual([
      [4_000_000, 4_000_000, "captured"],
      [2_000_000, 2_000_000, "captured"],
    ]);
    expect(await wallet.close(paymentContext(allowance.id, "standing-close"), allowance)).toEqual({
      status: "confirmed",
      receiptUrl: null,
    });
    expect(creditCalls).toHaveLength(1);
    expect(creditCalls[0]).toMatchObject({
      organizationId: "org:org-1",
      amountMicros: 5_000_000,
    });
    expect(creditCalls[0]?.idempotencyKey).toMatch(/^tf1-[0-9a-f]{64}$/);
  });

  test("uses real hold readbacks for wallet funding and safely retries a partially completed close", async () => {
    const records = new Map<string, JsonObject>();
    const journal = {
      async read(key: string) {
        return records.get(key) ?? null;
      },
      async write(key: string, value: JsonObject) {
        records.set(key, value);
      },
      async list(prefix: string) {
        return [...records]
          .filter(([key]) => key.startsWith(prefix))
          .map(([key, value]) => ({ key, value }));
      },
    };
    const holds = new Map<
      string,
      { org: string; amount: number; captured: number; status: "live" | "captured" | "released" }
    >();
    let balance = parseDecimalAmount("10");
    let failRelease = false;
    const makeReceipt = (
      org: string,
      reference: string,
      hold: { amount: number; captured: number; status: "live" | "captured" | "released" },
    ): HoldReceipt => ({
      organizationId: org,
      reference,
      workspaceRef: null,
      attributionPeriodStart: null,
      attributionPeriodEnd: null,
      moneyPolicy: "usd-micros-v2",
      amountMicros: hold.amount,
      pricingRevision: "test-pricing",
      status: hold.status,
      capturedMicros: hold.captured,
      releasedMicros: hold.status === "live" ? 0 : hold.amount - hold.captured,
      actualMicros: hold.status === "captured" ? String(hold.captured) : null,
      createdAt: "2026-12-04T00:00:00Z",
      expiresAt: new Date(Date.now() + 7200_000).toISOString(),
      closedAt: null,
    });
    const billing = {
      async hold(input: { organizationId: string; reference: string; amountMicros: number }) {
        const existing = holds.get(input.reference);
        if (!existing) {
          const reserved = BigInt(input.amountMicros) * 100n;
          if (reserved > balance) throw new Error("insufficient wallet balance");
          balance -= reserved;
          holds.set(input.reference, {
            org: input.organizationId,
            amount: input.amountMicros,
            captured: 0,
            status: "live",
          });
        }
        const hold = required(holds.get(input.reference), "wallet hold");
        return makeReceipt(input.organizationId, input.reference, hold);
      },
      async readHold(org: string, reference: string) {
        const hold = holds.get(reference);
        if (!hold || hold.org !== org) throw new Error("missing hold");
        return makeReceipt(org, reference, hold);
      },
      async capture(input: { organizationId: string; reference: string; amountMicros: number }) {
        const hold = holds.get(input.reference);
        if (!hold || hold.org !== input.organizationId || hold.status !== "live")
          throw new Error("hold is not live");
        if (input.amountMicros > hold.amount) throw new Error("capture exceeds hold");
        hold.captured = input.amountMicros;
        hold.status = "captured";
        balance += BigInt(hold.amount - hold.captured) * 100n;
        return makeReceipt(input.organizationId, input.reference, hold);
      },
      async release(org: string, reference: string) {
        if (failRelease) throw new Error("release temporarily unavailable");
        const hold = holds.get(reference);
        if (!hold || hold.org !== org) throw new Error("missing hold");
        if (hold.status === "live") {
          hold.status = "released";
          balance += BigInt(hold.amount) * 100n;
        }
        return makeReceipt(org, reference, hold);
      },
    };
    const wallet = createOrgWalletPaymentRailAdapter({
      billing: billing as unknown as OrgWalletRailDependencies["billing"],
      organizationId: (principal) => principal.principal,
      journal,
      pricingRevision: "test-pricing",
      settlementBufferSeconds: 60,
    });
    const method = TAKOFORM_V1_PAYMENT_METHODS.orgWallet;
    const open = paymentContext("direct-wallet", "direct-wallet-open");
    expect(
      await wallet.open(open, { method, asset: "USD", maxAmount: "4.00", windowSeconds: 3600 }),
    ).toMatchObject({ status: "confirmed", receiptUrl: null });
    const startedAt = Date.now();
    const allowance = {
      ...paymentAllowance("direct-wallet", method, "1.00", "4.50"),
      windowStartedAt: new Date(startedAt).toISOString(),
      windowExpiresAt: new Date(startedAt + 3_600_000).toISOString(),
    };
    expect(await wallet.reconcile(open, allowance)).toMatchObject({
      status: "confirmed",
      receiptUrl: null,
    });
    const fund = paymentContext(allowance.id, "direct-wallet-fund");
    expect(await wallet.fund(fund, allowance, { addAmount: "2.00" })).toEqual({
      status: "confirmed",
      receiptUrl: null,
    });

    failRelease = true;
    const close = paymentContext(allowance.id, "direct-wallet-close");
    expect(await wallet.close(close, allowance)).toEqual({ status: "pending", nextAction: null });
    const afterPartialClose = [...holds.values()];
    expect(afterPartialClose.map((hold) => hold.status).sort()).toEqual(["captured", "live"]);
    failRelease = false;
    expect(await wallet.reconcile(close, allowance)).toEqual({
      status: "confirmed",
      receiptUrl: null,
    });
    expect([...holds.values()].map((hold) => hold.status).sort()).toEqual(["captured", "released"]);
    expect(formatDecimalAmount(balance)).toBe("9");
    await wallet.close(close, allowance);
    expect(formatDecimalAmount(balance)).toBe("9");
  });

  test("supports asynchronous Stripe completion, funding failure and close credit", async () => {
    const rails = createInMemoryPaymentRailAdapters();
    const method = TAKOFORM_V1_PAYMENT_METHODS.stripeCheckout;
    const allowance = paymentAllowance("stripe-allowance", method, "2.50", "3.00");
    const openContext = paymentContext(allowance.id, "stripe-open");
    const openRequest = { method, asset: "USD", maxAmount: "10.00" };
    const pending = await rails.checkout.open(openContext, openRequest);
    expect(pending.status).toBe("pending");
    if (pending.status === "pending") {
      expect(pending.nextAction?.kind).toBe("redirect");
      expect(pending.nextAction?.url).toMatch(/^https:\/\//);
    }
    expect(await rails.checkout.reconcile(openContext, allowance)).toMatchObject({
      status: "pending",
    });
    rails.completeAttempt(openContext.attemptId);
    expect(await rails.checkout.reconcile(openContext, allowance)).toMatchObject({
      status: "confirmed",
    });

    const fundContext = paymentContext(allowance.id, "stripe-fund");
    const funding = await rails.checkout.fund(fundContext, allowance, { addAmount: "2.00" });
    expect(funding.status).toBe("pending");
    rails.completeAttempt(fundContext.attemptId);
    expect(await rails.checkout.reconcile(fundContext, allowance)).toMatchObject({
      status: "confirmed",
    });

    const failedContext = paymentContext(allowance.id, "stripe-failed-fund");
    await rails.checkout.fund(failedContext, allowance, { addAmount: "1.00" });
    rails.failAttempt(failedContext.attemptId, "Card was declined");
    expect(await rails.checkout.reconcile(failedContext, allowance)).toEqual({
      status: "failed",
      detail: "Payment authorization declined",
    });

    const close = paymentContext(allowance.id, "stripe-close");
    expect(await rails.checkout.close(close, allowance)).toEqual({
      status: "confirmed",
      receiptUrl: null,
    });
    // The paid $12.00 minus chargedAmount $2.50 is credited; billedAmount is not used as the settlement cap.
    expect(rails.getWalletBalance("org:org-1")).toBe("9.5");
  });

  test("rejects unsafe checkout URLs and classifies a cancelled external checkout as failed", async () => {
    expect(() =>
      createInMemoryPaymentRailAdapters({ checkoutBaseUrl: "javascript:alert(1)" }),
    ).toThrow();

    const records = new Map<string, JsonObject>();
    const journal = {
      async read(key: string) {
        return records.get(key) ?? null;
      },
      async write(key: string, value: JsonObject) {
        records.set(key, value);
      },
      async list(prefix: string) {
        return [...records]
          .filter(([key]) => key.startsWith(prefix))
          .map(([key, value]) => ({ key, value }));
      },
    };
    const cancelled = createStripeCheckoutPaymentRailAdapter({
      stripe: {
        async createCheckoutSession() {
          return { id: "cancelled-session", url: "https://checkout.example.invalid/session" };
        },
        async getCheckoutSessionStatus() {
          return { status: "cancelled", detail: "Checkout cancelled by customer" };
        },
      },
      journal,
      organizationId: (principal) => principal.principal,
      async credit() {},
      successUrl: "https://takoserver.com/return/success",
      cancelUrl: "https://takoserver.com/return/cancel",
    });
    const cancelledContext = paymentContext("cancelled-allowance", "cancelled-attempt");
    expect(
      await cancelled.open(cancelledContext, {
        method: TAKOFORM_V1_PAYMENT_METHODS.stripeCheckout,
        asset: "USD",
        maxAmount: "1.00",
      }),
    ).toMatchObject({ status: "pending" });
    expect(
      await cancelled.reconcile(
        cancelledContext,
        paymentAllowance(
          "cancelled-allowance",
          TAKOFORM_V1_PAYMENT_METHODS.stripeCheckout,
          "0",
          "0",
        ),
      ),
    ).toEqual({ status: "failed", detail: "Payment checkout cancelled" });

    const unsafe = createStripeCheckoutPaymentRailAdapter({
      stripe: {
        async createCheckoutSession() {
          return { id: "unsafe-session", url: "http://127.0.0.1/private" };
        },
        async getCheckoutSessionStatus() {
          return { status: "pending" };
        },
      },
      journal: {
        ...journal,
        async read(key: string) {
          return records.get(key) ?? null;
        },
        async write(key: string, value: JsonObject) {
          records.set(key, value);
        },
      },
      organizationId: (principal) => principal.principal,
      async credit() {},
      successUrl: "https://takoserver.com/return/success",
      cancelUrl: "https://takoserver.com/return/cancel",
    });
    const unsafeResult = await unsafe.open(paymentContext("unsafe-allowance", "unsafe-attempt"), {
      method: TAKOFORM_V1_PAYMENT_METHODS.stripeCheckout,
      asset: "USD",
      maxAmount: "1.00",
    });
    expect(unsafeResult).toEqual({ status: "pending", nextAction: null });
  });
});

function simulationContext(
  form: string,
  spec: JsonObject,
  action: Operation["action"],
  overrides: {
    uid?: string;
    generation?: number;
    operationId?: string;
    previousOutput?: JsonObject;
  } = {},
): TakoformV1ExecutionContext {
  const resource = {
    uid: overrides.uid ?? "sim-resource",
    form,
    name: "sim-resource",
    clientReference: null,
    generation: overrides.generation ?? 1,
    confirmed: null,
    observedAt: null,
    phase: "pending",
    spec,
    observed: {},
    output: overrides.previousOutput ?? {},
    lastOperation: overrides.operationId ?? "sim-op-1",
    lastError: null,
    createdAt: "2026-12-04T00:00:00Z",
  } satisfies Resource;
  const operation = {
    id: overrides.operationId ?? "sim-op-1",
    resourceUid: resource.uid,
    action,
    generation: overrides.generation ?? 1,
    createdAt: "2026-12-04T00:00:00Z",
    updatedAt: "2026-12-04T00:00:00Z",
    status: "pending",
    reconciling: false,
    effect: "none",
  } satisfies Operation;
  return {
    principal: { principal: "p-sim", label: null },
    resource,
    operation,
    sql: {} as TakoformV1ExecutionContext["sql"],
    objects: {} as TakoformV1ExecutionContext["objects"],
    clock: () => new Date("2026-12-04T00:00:00Z"),
    privateInputs: {},
  };
}

describe("simulated Edge backend", () => {
  test("creates, observes, updates, reconciles and deletes resources deterministically", async () => {
    const state = new Map<string, SimulatedEdgeTarget>();
    let observedReads = 0;
    const backend = createSimulatedEdgeBackend({
      state,
      onObserve: async (_context, read) => {
        observedReads += 1;
        return read();
      },
    });
    const create = simulationContext(EDGE_FORM_URLS.Container, validSpecs.Container, "create");
    const created = await backend.create(create);
    expect(created).toMatchObject({
      status: "succeeded",
      effect: "complete",
      observed: { ready: true, servingGeneration: 1 },
    });
    if (created.status !== "succeeded") throw new Error("Expected simulated create to succeed");
    expect(state.get("sim-resource")).toMatchObject({
      principal: "p-sim",
      form: EDGE_FORM_URLS.Container,
      operationId: "sim-op-1",
    });

    const readContext: TakoformV1ObservationContext = create;
    expect(await backend.observe(readContext)).toEqual({
      observed: created.observed,
      output: created.output,
    });
    expect(observedReads).toBe(1);

    const update = simulationContext(
      EDGE_FORM_URLS.Container,
      { ...validSpecs.Container, workloadRevision: "rev-2" },
      "update",
      { generation: 2, operationId: "sim-op-2" },
    );
    expect(await backend.update(update)).toMatchObject({
      status: "succeeded",
      effect: "complete",
      observed: { ready: true, servingGeneration: 2 },
    });
    expect(state.get("sim-resource")?.spec.workloadRevision).toBe("rev-2");

    const reconcile = {
      ...update,
      operation: { ...update.operation, status: "pending", reconciling: true, effect: "unknown" },
    } satisfies TakoformV1ReconcileContext;
    expect(await backend.reconcile(reconcile)).toMatchObject({
      status: "succeeded",
      effect: "complete",
      observed: { servingGeneration: 2 },
    });
    const unknown = { ...reconcile, operation: { ...reconcile.operation, id: "unknown-op" } };
    expect(await backend.reconcile(unknown)).toEqual({ status: "pending", effect: "unknown" });

    const deletion = simulationContext(EDGE_FORM_URLS.Container, update.resource.spec, "delete", {
      generation: 3,
      operationId: "sim-op-3",
      previousOutput: update.resource.output,
    });
    expect(await backend.delete(deletion)).toEqual({
      status: "succeeded",
      effect: "complete",
      observed: {},
      output: {},
    });
    expect(state.has("sim-resource")).toBe(false);
    expect(await backend.observe(deletion)).toEqual({
      observed: { ready: false },
      output: update.resource.output,
    });
  });

  test("preserves private input rules across simulated restarts without exposing values in target state", async () => {
    const state = new Map<string, SimulatedEdgeTarget>();
    const backend = createSimulatedEdgeBackend({ state });
    await backend.create(
      simulationContext(EDGE_FORM_URLS.ModuleWorker, {}, "create", { uid: "worker" }),
    );
    await backend.create(
      simulationContext(EDGE_FORM_URLS.WorkerBundle, artifact, "create", { uid: "bundle" }),
    );
    const spec = { ...validSpecs.WorkerVersion, requiredSensitiveVars: ["TOKEN"] };
    const version = simulationContext(EDGE_FORM_URLS.WorkerVersion, spec, "create");
    expect(
      await backend.create({ ...version, privateInputs: { TOKEN: "fixture-secret" } }),
    ).toMatchObject({ status: "succeeded" });
    const restarted = createSimulatedEdgeBackend({ state });
    const next = simulationContext(EDGE_FORM_URLS.WorkerVersion, spec, "update", {
      generation: 2,
      operationId: "repeat",
    });
    let error: unknown;
    try {
      await restarted.update({ ...next, privateInputs: { TOKEN: "changed-value" } });
    } catch (cause) {
      error = cause;
    }
    expect(error).toMatchObject({ status: 422, problemName: "invalid-spec" });
    expect(await restarted.update(next)).toMatchObject({ status: "succeeded" });
    expect(JSON.stringify([...state.values()])).not.toContain("fixture-secret");
  });

  test("supports adopted state and reports storage absence without turning it into not-found", async () => {
    const state = new Map<string, SimulatedEdgeTarget>();
    const backend = createSimulatedEdgeBackend({ state });
    const queueContext = simulationContext(
      EDGE_FORM_URLS.AtLeastOnceQueue,
      validSpecs.AtLeastOnceQueue,
      "create",
      { uid: "queue-uid" },
    );
    const absent = await backend.observe(queueContext);
    expect(absent.observed).toMatchObject({ queueExists: false });
    expect(await backend.create(queueContext)).toMatchObject({
      status: "succeeded",
      observed: { queueExists: true },
    });
    expect(await backend.observe(queueContext)).toMatchObject({ observed: { queueExists: true } });

    const restarted = createSimulatedEdgeBackend({ state });
    expect(await restarted.observe(queueContext)).toMatchObject({
      observed: { queueExists: true },
    });
    const queue = required(state.get("queue-uid"), "simulated queue");
    state.set("queue-uid", { ...queue, observed: { queueExists: false } });
    expect(await restarted.observe(queueContext)).toMatchObject({
      observed: { queueExists: false },
    });
    state.set("queue-uid", queue);

    const updated = simulationContext(
      EDGE_FORM_URLS.AtLeastOnceQueue,
      { ...validSpecs.AtLeastOnceQueue, messageRetentionSeconds: 3600 },
      "update",
      { uid: "queue-uid", generation: 2, operationId: "queue-update" },
    );
    expect(await backend.update(updated)).toMatchObject({
      status: "succeeded",
      effect: "complete",
    });
  });

  test("returns only the closed observed and output fields declared by each of the 18 Forms", async () => {
    const backend = createSimulatedEdgeBackend();
    await backend.create(
      simulationContext(EDGE_FORM_URLS.ModuleWorker, {}, "create", { uid: "service-worker" }),
    );
    const expectedObservedKeys: Readonly<Record<keyof typeof EDGE_FORM_URLS, readonly string[]>> = {
      ActorNamespace: ["ready", "activeActorCount", "pendingAlarmCount", "openSocketCount"],
      AtLeastOnceQueue: ["queueExists"],
      Container: ["ready", "servingGeneration", "imageDigest"],
      DurableWorkflow: ["ready", "instanceCounts"],
      EdgeKVNamespace: [
        "namespaceExists",
        "maxKeyBytes",
        "maxValueBytes",
        "maxMetadataBytes",
        "consistency",
      ],
      ModuleWorker: ["activeDeploymentUid", "ready"],
      ObjectBucket: [
        "bucketExists",
        "maxKeyBytes",
        "maxObjectBytes",
        "maxSinglePutBytes",
        "maxMultipartParts",
        "consistency",
      ],
      QueueConsumer: ["queueExists", "workerExists", "consumerAttached"],
      SQLiteDatabase: ["databaseExists"],
      SQLiteMigrationApplication: [
        "databaseUid",
        "migrationSetUid",
        "targetEntries",
        "appliedEntries",
        "ready",
      ],
      SQLiteMigrationSet: ["manifestSha256", "fileCount", "totalBytes", "files"],
      StaticAssetBundle: ["manifestSha256", "fileCount", "totalBytes", "files"],
      WorkerBundle: ["manifestSha256", "fileCount", "totalBytes", "files", "entrypoint"],
      WorkerCronTrigger: ["cron", "timezone", "scheduleReady"],
      WorkerCustomDomain: ["dnsControlVerified", "tlsReady", "activeDeploymentRouteReady"],
      WorkerDeployment: ["ready", "active", "selectedVersions"],
      WorkerEndpoint: ["tlsReady", "activeDeploymentRouteReady"],
      WorkerVersion: ["ready", "resolvedBindings", "bundleVerified"],
    };
    const specs: Readonly<Record<keyof typeof EDGE_FORM_URLS, JsonObject>> = {
      ...validSpecs,
      WorkerVersion: {
        worker: uid("worker"),
        bundle: uid("observed-WorkerBundle"),
        handlers: ["fetch", "scheduled", "queue"],
        assets: {
          bundle: uid("observed-StaticAssetBundle"),
          runWorkerFirst: true,
          notFoundHandling: "none",
        },
        kvBindings: [{ name: "KV", resource: uid("observed-EdgeKVNamespace") }],
        bucketBindings: [{ name: "BUCKET", resource: uid("observed-ObjectBucket") }],
        sqliteBindings: [{ name: "DB", resource: uid("observed-SQLiteDatabase") }],
        queueProducerBindings: [{ name: "QUEUE", resource: uid("observed-AtLeastOnceQueue") }],
        serviceBindings: [{ name: "SERVICE", resource: uid("service-worker") }],
        actorBindings: [{ name: "ACTORS", resource: uid("observed-ActorNamespace") }],
        workflowBindings: [{ name: "WORKFLOW", resource: uid("observed-DurableWorkflow") }],
        containerBindings: [{ name: "CONTAINER", resource: uid("observed-Container") }],
      },
      WorkerDeployment: {
        worker: uid("worker"),
        versions: [{ workerVersion: uid("observed-WorkerVersion"), weight: 10000 }],
      },
      QueueConsumer: {
        ...validSpecs.QueueConsumer,
        queue: uid("observed-AtLeastOnceQueue"),
        worker: uid("worker"),
      },
      SQLiteMigrationApplication: {
        database: uid("observed-SQLiteDatabase"),
        migrationSet: uid("observed-SQLiteMigrationSet"),
      },
      ActorNamespace: { worker: uid("worker"), className: "Counter" },
      DurableWorkflow: { worker: uid("worker"), className: "Workflow" },
      WorkerEndpoint: { worker: uid("worker") },
      WorkerCronTrigger: { worker: uid("worker"), cron: "*/5 * * * *" },
      WorkerCustomDomain: { worker: uid("worker"), hostname: "api.example.com" },
    };
    const order: readonly (keyof typeof EDGE_FORM_URLS)[] = [
      "ModuleWorker",
      "EdgeKVNamespace",
      "ObjectBucket",
      "SQLiteDatabase",
      "AtLeastOnceQueue",
      "Container",
      "WorkerBundle",
      "StaticAssetBundle",
      "SQLiteMigrationSet",
      "ActorNamespace",
      "DurableWorkflow",
      "WorkerVersion",
      "WorkerDeployment",
      "QueueConsumer",
      "WorkerEndpoint",
      "WorkerCronTrigger",
      "WorkerCustomDomain",
      "SQLiteMigrationApplication",
    ];
    for (const kind of order) {
      const spec = specs[kind];
      const resourceUid = kind === "ModuleWorker" ? "worker" : `observed-${kind}`;
      const context = simulationContext(EDGE_FORM_URLS[kind], spec, "create", { uid: resourceUid });
      const result = await backend.create(context);
      expect(result.status, kind).toBe("succeeded");
      if (result.status !== "succeeded") continue;
      expect(Object.keys(result.observed).sort(), kind).toEqual(
        [...expectedObservedKeys[kind]].sort(),
      );
      expect(Object.keys(result.output).sort(), kind).toEqual(
        kind === "WorkerEndpoint" || kind === "WorkerCustomDomain" ? ["hostname", "url"] : [],
      );
    }
  });
});
