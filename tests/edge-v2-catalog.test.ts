import { describe, expect, test } from "bun:test";
import { Host } from "../src/core/host.ts";
import { HostKeys } from "../src/core/keys.ts";
import { Problem } from "../src/core/problem.ts";
import {
  canonicalEgressAllowlistEntry,
  createArtifactFetcher,
  EDGE_V2_ACTOR_NAMESPACE_FORM,
  EDGE_V2_CONTAINER_FORM,
  EDGE_V2_CRON_TRIGGER_FORM,
  EDGE_V2_CUSTOM_DOMAIN_FORM,
  EDGE_V2_FORM_URLS,
  EDGE_V2_INTERFACE_URLS,
  EDGE_V2_KV_NAMESPACE_FORM,
  EDGE_V2_OBJECT_BUCKET_FORM,
  EDGE_V2_QUEUE_CONSUMER_FORM,
  EDGE_V2_QUEUE_FORM,
  EDGE_V2_SQLITE_DATABASE_FORM,
  EDGE_V2_SQLITE_MIGRATION_FORM,
  EDGE_V2_WORKER_FORM,
  edgeV2Forms,
  isPublicUnicastIp,
  isValidEdgeCron,
  matchesEdgeCron,
  parseEdgeCron,
  normalizeContainerSpec,
  normalizeWorkerSpec,
} from "../src/edge-v2/index.ts";
import { get } from "../src/storage/transaction.ts";
import { memoryStore } from "./memory.ts";

const SHA = "a".repeat(64);
const MANIFEST = { url: "https://artifacts.cloudflare.net/app/manifest.json", sha256: SHA };
const IMAGE = `ghcr.io/takos/example:v1@sha256:${SHA}`;

async function createHostFixture() {
  const store = memoryStore();
  const domainReservations = memoryStore();
  const keys = await HostKeys.fromBytes(new Uint8Array(32).fill(1), new Uint8Array(32).fill(2));
  const host = new Host({
    store,
    domainReservations,
    keys,
    forms: edgeV2Forms(),
    capacity: 100,
    authorize: function* () {
      yield* get("test", "noop");
      return { write: true, billing: false };
    },
  });
  return { host, principal: { organization: "org-cat", actor: "owner", sessionId: null } };
}

describe("Edge Forms 2.0.0 catalog and URLs", () => {
  test("exports all 11 Form URLs (trailing slash) and 7 Interface URLs (no trailing slash)", () => {
    const forms = edgeV2Forms();
    expect(forms).toHaveLength(11);
    expect(EDGE_V2_FORM_URLS).toHaveLength(11);
    for (const url of EDGE_V2_FORM_URLS) {
      expect(url.startsWith("https://edge.forms.takoform.com/forms/")).toBe(true);
      expect(url.endsWith("/2.0.0/")).toBe(true);
    }
    expect(EDGE_V2_INTERFACE_URLS).toHaveLength(7);
    for (const url of EDGE_V2_INTERFACE_URLS) {
      expect(url.startsWith("https://edge.forms.takoform.com/interfaces/")).toBe(true);
      expect(url.endsWith("/2.0.0")).toBe(true);
    }
  });

  test("normalizes Worker fields, defaults, allowlisted compatibilityFlags, empty bindings, and rejects invalid inputs", () => {
    const res = normalizeWorkerSpec({
      compatibilityDate: "2026-12-22",
      compatibilityFlags: ["nodejs_compat", "enable_request_signal"],
      code: { manifest: MANIFEST },
      assets: {
        manifest: MANIFEST,
        binding: "ASSETS",
        runWorkerFirst: true,
        htmlHandling: "drop-trailing-slash",
        notFoundHandling: "single-page-application",
      },
      vars: { MODE: "staging" },
      requiredSecrets: ["Z_KEY", "A_KEY"],
      bindings: {
        services: { API: { resourceUid: "res_api" } },
        actors: { ROOM: { resourceUid: "res_room" } },
      },
    });
    expect(res.spec.compatibilityFlags).toEqual(["enable_request_signal", "nodejs_compat"]);
    expect(res.spec.requiredSecrets).toEqual(["A_KEY", "Z_KEY"]);
    expect((res.spec.assets as Record<string, unknown>).htmlHandling).toBe("drop-trailing-slash");
    expect((res.spec.assets as Record<string, unknown>).notFoundHandling).toBe(
      "single-page-application",
    );
    expect(res.references).toEqual([
      { uid: "res_room", forms: [EDGE_V2_ACTOR_NAMESPACE_FORM] },
      { uid: "res_api", forms: [EDGE_V2_WORKER_FORM, EDGE_V2_CONTAINER_FORM] },
    ]);

    // Defaults materialize cleanly; empty bindings categories are omitted
    const defaults = normalizeWorkerSpec({
      compatibilityDate: "2026-12-22",
      assets: { manifest: MANIFEST },
      bindings: { kv: {} },
    });
    expect(defaults.spec.compatibilityFlags).toEqual([]);
    expect(defaults.spec.vars).toEqual({});
    expect(defaults.spec.requiredSecrets).toEqual([]);
    expect(defaults.spec.bindings).toBeUndefined();
    expect((defaults.spec.assets as Record<string, unknown>).htmlHandling).toBe(
      "auto-trailing-slash",
    );
    expect((defaults.spec.assets as Record<string, unknown>).notFoundHandling).toBe("none");

    // Unsupported compatibilityFlags fail synchronously with 422 invalid-spec
    expect(() =>
      normalizeWorkerSpec({
        compatibilityDate: "2026-12-22",
        compatibilityFlags: ["unsupported_bogus_flag"],
        code: { manifest: MANIFEST },
      }),
    ).toThrow(Problem);
    // Extra allowlisted flags succeed when opted in
    const withExtra = normalizeWorkerSpec(
      {
        compatibilityDate: "2026-12-22",
        compatibilityFlags: ["nodejs_compat", "custom_flag"],
        code: { manifest: MANIFEST },
      },
      new Set(["nodejs_compat", "custom_flag"]),
    );
    expect(withExtra.spec.compatibilityFlags).toEqual(["custom_flag", "nodejs_compat"]);

    // Rejects unknown fields, null values, reserved secret prefixes, binding collisions, underscore notFoundHandling
    const badSpecs: Record<string, unknown>[] = [
      { compatibilityDate: "2026-12-22", code: { manifest: MANIFEST }, extra: true },
      { compatibilityDate: "2026-12-22", code: null, assets: { manifest: MANIFEST } },
      { compatibilityDate: "2026-12-22" }, // neither code nor assets
      {
        compatibilityDate: "2026-12-22",
        assets: { manifest: MANIFEST, notFoundHandling: "single_page_application" },
      },
      {
        compatibilityDate: "2026-12-22",
        assets: { manifest: MANIFEST, runWorkerFirst: true },
      },
      {
        compatibilityDate: "2026-12-22",
        code: { manifest: MANIFEST },
        requiredSecrets: ["CLOUDFLARE_TOKEN"],
      },
      {
        compatibilityDate: "2026-12-22",
        code: { manifest: MANIFEST },
        requiredSecrets: ["TAKOFORM_INTERNAL"],
      },
      {
        compatibilityDate: "2026-12-22",
        code: { manifest: MANIFEST },
        vars: { DUP: "1" },
        requiredSecrets: ["DUP"],
      },
      {
        compatibilityDate: "2026-12-22",
        code: { manifest: { url: "https://127.0.0.1/m.json", sha256: SHA } },
      },
    ];
    for (const bad of badSpecs) {
      expect(() => normalizeWorkerSpec(bad)).toThrow(Problem);
    }
  });

  test("normalizes Container fields, enforces secret collision and egress allowlist safety", () => {
    const res = normalizeContainerSpec({
      image: IMAGE,
      exposure: "private",
      port: 8080,
      cpu: 0.5,
      memoryMb: 512,
      healthCheck: { path: "/healthz" },
      egress: "allowlist",
      egressAllowlist: ["1.1.1.1", "API.GitHub.com", "8.8.8.0/24"],
      env: { LOG_LEVEL: "info", CLOUDFLARE_ACCOUNT_HINT: "allowed", TAKOFORM_ENV: "ok" },
      requiredSecrets: ["API_KEY"],
      registryAuthSecret: "REG_AUTH",
    });
    expect(res.spec.diskMb).toBe(1024);
    expect(res.spec.shutdownGraceSeconds).toBe(30);
    expect(res.spec.ephemeralInstance).toBe(false);
    expect(res.spec.egressAllowlist).toEqual(["1.1.1.1", "8.8.8.0/24", "api.github.com"]);
    expect(res.spec.env).toEqual({
      LOG_LEVEL: "info",
      CLOUDFLARE_ACCOUNT_HINT: "allowed",
      TAKOFORM_ENV: "ok",
    });
    expect(res.requiredKeys).toEqual(["API_KEY", "REG_AUTH"]);

    // Rejects registryAuthSecret collision, private IP egress, bad shutdownGraceSeconds, non-digest image
    const badContainers: Record<string, unknown>[] = [
      {
        image: IMAGE,
        exposure: "private",
        port: 8080,
        cpu: 1,
        memoryMb: 512,
        healthCheck: { path: "/healthz" },
        egress: "none",
        requiredSecrets: ["REG_AUTH"],
        registryAuthSecret: "REG_AUTH",
      },
      {
        image: IMAGE,
        exposure: "private",
        port: 8080,
        cpu: 1,
        memoryMb: 512,
        healthCheck: { path: "/healthz" },
        egress: "none",
        env: { REG_AUTH: "1" },
        registryAuthSecret: "REG_AUTH",
      },
      {
        image: IMAGE,
        exposure: "private",
        port: 8080,
        cpu: 1,
        memoryMb: 512,
        healthCheck: { path: "/healthz" },
        egress: "allowlist",
        egressAllowlist: ["169.254.169.254"],
      },
      {
        image: IMAGE,
        exposure: "private",
        port: 8080,
        cpu: 1,
        memoryMb: 512,
        healthCheck: { path: "/healthz" },
        egress: "allowlist",
        egressAllowlist: ["10.0.0.0/8"],
      },
      {
        image: "ghcr.io/takos/example:latest", // not digest-pinned
        exposure: "private",
        port: 8080,
        cpu: 1,
        memoryMb: 512,
        healthCheck: { path: "/healthz" },
        egress: "none",
      },
      {
        image: IMAGE,
        exposure: "private",
        port: 8080,
        cpu: 1,
        memoryMb: 512,
        healthCheck: { path: "/healthz" },
        egress: "none",
        shutdownGraceSeconds: 4,
      },
      {
        image: IMAGE,
        exposure: "private",
        port: 8080,
        cpu: 1,
        memoryMb: 512,
        healthCheck: { path: "/healthz" },
        egress: "none",
        ephemeralInstance: true,
        scaling: { minInstances: 1, maxInstances: 2 },
      },
    ];
    for (const bad of badContainers) {
      expect(() => normalizeContainerSpec(bad)).toThrow(Problem);
    }
    // ephemeralInstance: true with minInstances: 0 is valid at schema level
    const validEphemeral = normalizeContainerSpec({
      image: IMAGE,
      exposure: "private",
      port: 8080,
      cpu: 1,
      memoryMb: 512,
      healthCheck: { path: "/healthz" },
      egress: "none",
      ephemeralInstance: true,
      scaling: { minInstances: 0, maxInstances: 2 },
    });
    expect(validEphemeral.spec.ephemeralInstance).toBe(true);
    expect((validEphemeral.spec.scaling as { minInstances: number }).minInstances).toBe(0);

    // SQLiteDatabase & ObjectBucket locationHint rejects dots and enforces ^[A-Za-z0-9_-]{1,32}$
    const formsByUrl = new Map(edgeV2Forms().map((f) => [f.form, f]));
    const dbForm = formsByUrl.get(EDGE_V2_SQLITE_DATABASE_FORM)!;
    const bktForm = formsByUrl.get(EDGE_V2_OBJECT_BUCKET_FORM)!;
    expect(dbForm.validate({ locationHint: "us_east-1" }, [], null).spec).toEqual({
      locationHint: "us_east-1",
    });
    expect(bktForm.validate({ locationHint: "eu-west_2" }, [], null).spec).toEqual({
      locationHint: "eu-west_2",
    });
    for (const badHint of ["us.east", "a.b", "", "a".repeat(33), "us/east"]) {
      expect(() => dbForm.validate({ locationHint: badHint }, [], null)).toThrow(Problem);
      expect(() => bktForm.validate({ locationHint: badHint }, [], null)).toThrow(Problem);
    }
  });

  test("enforces http.md Section 8 full-replacement privateInputs and immutable Container exposure", async () => {
    const { host, principal } = await createHostFixture();

    // Missing required privateInput fails 422 invalid-spec
    await expect(
      host.mutate(principal, "edge-v2-cat-key-0001", {
        action: "create",
        body: {
          form: EDGE_V2_CONTAINER_FORM,
          name: "c1",
          spec: {
            image: IMAGE,
            exposure: "private",
            port: 8080,
            cpu: 0.5,
            memoryMb: 256,
            healthCheck: { path: "/health" },
            egress: "none",
            requiredSecrets: ["SECRET_A", "SECRET_B"],
          },
          privateInputs: { SECRET_A: "val-a" },
        },
      }),
    ).rejects.toMatchObject({ status: 422, code: "invalid-spec" });

    // Valid create succeeds admission
    const created = await host.mutate(principal, "edge-v2-cat-key-0002", {
      action: "create",
      body: {
        form: EDGE_V2_CONTAINER_FORM,
        name: "c1",
        spec: {
          image: IMAGE,
          exposure: "private",
          port: 8080,
          cpu: 0.5,
          memoryMb: 256,
          healthCheck: { path: "/health" },
          egress: "none",
          requiredSecrets: ["SECRET_A", "SECRET_B"],
        },
        privateInputs: { SECRET_A: "val-a", SECRET_B: "val-b" },
      },
    });
    expect(created.status).toBe(202);
    if (created.status === 204) throw new Error("unreachable");
    const uid = created.body.resourceUid;
    await host.dispatch(principal.organization, created.body.id, {
      async execute() {
        return {
          status: "succeeded",
          observation: {
            observed: { exists: true, ready: true },
            output: {},
            observedAt: new Date().toISOString(),
          },
        };
      },
      async reconcile() {
        return { status: "unknown" };
      },
      async observe() {
        return {
          observed: { exists: true, ready: true },
          output: {},
          observedAt: new Date().toISOString(),
        };
      },
    });

    // Changing immutable exposure fails 422 invalid-spec
    await expect(
      host.mutate(principal, "edge-v2-cat-key-0003", {
        action: "update",
        uid,
        generation: 1,
        body: {
          spec: {
            image: IMAGE,
            exposure: "public",
            port: 8080,
            cpu: 0.5,
            memoryMb: 256,
            healthCheck: { path: "/health" },
            egress: "none",
            requiredSecrets: ["SECRET_A", "SECRET_B"],
          },
        },
      }),
    ).rejects.toMatchObject({ status: 422, code: "invalid-spec" });

    // Partial privateInputs on PUT fails 422 (full replacement semantics per http.md §8)
    await expect(
      host.mutate(principal, "edge-v2-cat-key-0004", {
        action: "update",
        uid,
        generation: 1,
        body: {
          spec: {
            image: IMAGE,
            exposure: "private",
            port: 8080,
            cpu: 0.5,
            memoryMb: 512,
            healthCheck: { path: "/health" },
            egress: "none",
            requiredSecrets: ["SECRET_A", "SECRET_B"],
          },
          privateInputs: { SECRET_A: "rotated-a" },
        },
      }),
    ).rejects.toMatchObject({ status: 422, code: "invalid-spec" });

    // Omitting privateInputs on PUT retains existing secrets and can prune dropped secrets!
    const pruned = await host.mutate(principal, "edge-v2-cat-key-0005", {
      action: "update",
      uid,
      generation: 1,
      body: {
        spec: {
          image: IMAGE,
          exposure: "private",
          port: 8080,
          cpu: 0.5,
          memoryMb: 512,
          healthCheck: { path: "/health" },
          egress: "none",
          requiredSecrets: ["SECRET_A"],
        },
      },
    });
    expect(pruned.status).toBe(202);
  });

  test("rejects unknown reference UIDs with 422 reference-not-found and validates cron grammar", async () => {
    const { host, principal } = await createHostFixture();
    await expect(
      host.mutate(principal, "edge-v2-cat-key-0006", {
        action: "create",
        body: {
          form: EDGE_V2_CRON_TRIGGER_FORM,
          name: "bad-cron",
          spec: { worker: { resourceUid: "res_missing_worker" }, cron: "*/5 * * * *" },
        },
      }),
    ).rejects.toMatchObject({ status: 422, code: "reference-not-found" });

    expect(isValidEdgeCron("*/15 0-12 1,15 JAN-DEC MON-FRI")).toBe(true);
    expect(isValidEdgeCron("@hourly")).toBe(false);
    expect(isValidEdgeCron("0 0 * * 7")).toBe(false);
    expect(isValidEdgeCron("0 0 L * *")).toBe(false);
    expect(isValidEdgeCron("0 0 ? * MON")).toBe(false);
    // Vixie union semantics: DOM=15 OR DOW=MON
    expect(matchesEdgeCron("0 0 15 * MON", Date.UTC(2026, 11, 15, 0, 0))).toBe(true); // Tuesday 15th
    expect(matchesEdgeCron("0 0 15 * MON", Date.UTC(2026, 11, 14, 0, 0))).toBe(true); // Monday 14th
    expect(matchesEdgeCron("0 0 15 * MON", Date.UTC(2026, 11, 16, 0, 0))).toBe(false); // Wednesday 16th

    // Rejects explicit null on optional spec fields and invalid registryAuthSecret JSON shapes
    await expect(
      host.mutate(principal, "edge-v2-cat-key-0007", {
        action: "create",
        body: {
          form: EDGE_V2_SQLITE_DATABASE_FORM,
          name: "null-hint-db",
          spec: { locationHint: null },
        },
      }),
    ).rejects.toMatchObject({ status: 422, code: "invalid-spec" });

    for (const [idx, badAuth] of [
      "robot:pw",
      '{"username":"robot","password":"pw","extra":true}',
      '{"username":"robot"}',
      '{"bearer":""}',
      '{"bearer":"tok","username":"u"}',
    ].entries()) {
      await expect(
        host.mutate(principal, `edge-v2-cat-reg-bad-${idx}00000`, {
          action: "create",
          body: {
            form: EDGE_V2_CONTAINER_FORM,
            name: `bad-reg-${idx}`,
            spec: {
              image: IMAGE,
              exposure: "private",
              port: 8080,
              cpu: 0.5,
              memoryMb: 256,
              healthCheck: { path: "/health" },
              egress: "none",
              registryAuthSecret: "REG_AUTH",
            },
            privateInputs: { REG_AUTH: badAuth },
          },
        }),
      ).rejects.toMatchObject({ status: 422, code: "invalid-spec" });
    }

    // Valid basic & bearer JSON registryAuthSecret values pass admission
    const validBasic = await host.mutate(principal, "edge-v2-cat-reg-ok-basic1", {
      action: "create",
      body: {
        form: EDGE_V2_CONTAINER_FORM,
        name: "good-reg-basic",
        spec: {
          image: IMAGE,
          exposure: "private",
          port: 8080,
          cpu: 0.5,
          memoryMb: 256,
          healthCheck: { path: "/health" },
          egress: "none",
          registryAuthSecret: "REG_AUTH",
        },
        privateInputs: { REG_AUTH: '{"username":"robot","password":"pw"}' },
      },
    });
    expect(validBasic.status).toBe(202);

    const validBearer = await host.mutate(principal, "edge-v2-cat-reg-ok-bearer", {
      action: "create",
      body: {
        form: EDGE_V2_CONTAINER_FORM,
        name: "good-reg-bearer",
        spec: {
          image: IMAGE,
          exposure: "private",
          port: 8080,
          cpu: 0.5,
          memoryMb: 256,
          healthCheck: { path: "/health" },
          egress: "none",
          registryAuthSecret: "REG_AUTH",
        },
        privateInputs: { REG_AUTH: '{"bearer":"tok_123"}' },
      },
    });
    expect(validBearer.status).toBe(202);

    // Verify all remaining Form URLs are listed and reject privateInputs
    const statelessForms = [
      EDGE_V2_KV_NAMESPACE_FORM,
      EDGE_V2_SQLITE_DATABASE_FORM,
      EDGE_V2_SQLITE_MIGRATION_FORM,
      EDGE_V2_OBJECT_BUCKET_FORM,
      EDGE_V2_QUEUE_FORM,
      EDGE_V2_QUEUE_CONSUMER_FORM,
      EDGE_V2_CUSTOM_DOMAIN_FORM,
      EDGE_V2_ACTOR_NAMESPACE_FORM,
    ];
    const byUrl = new Map(edgeV2Forms().map((f) => [f.form, f]));
    for (const url of statelessForms) {
      expect(byUrl.get(url)?.privateInputs).toBe(false);
    }
    expect(byUrl.get(EDGE_V2_CRON_TRIGGER_FORM)?.failureCodes).toContain(
      "unsupported_cron_schedule",
    );
    expect(byUrl.get(EDGE_V2_CONTAINER_FORM)?.failureCodes).toContain(
      "unsupported_ephemeral_instance",
    );
  });

  test("rejects CustomDomain targeting private Container with 422 target_not_public and enforces single-owner Worker bindings.actors exclusivity", async () => {
    const { host, principal } = await createHostFixture();
    const succeedTarget = {
      async execute() {
        return {
          status: "succeeded" as const,
          observation: {
            observed: { exists: true, ready: true },
            output: {},
            observedAt: new Date().toISOString(),
          },
        };
      },
      async reconcile() {
        return { status: "unknown" as const };
      },
      async observe() {
        return {
          observed: { exists: true, ready: true },
          output: {},
          observedAt: new Date().toISOString(),
        };
      },
    };

    const createConfirmed = async (
      key: string,
      form: string,
      name: string,
      spec: Record<string, unknown>,
    ): Promise<string> => {
      const res = await host.mutate(principal, key, {
        action: "create",
        body: { form, name, spec },
      });
      expect(res.status).toBe(202);
      if (res.status === 204) throw new Error("unreachable");
      await host.dispatch(principal.organization, res.body.id, succeedTarget);
      return res.body.resourceUid;
    };

    const privCtrUid = await createConfirmed(
      "edge-v2-cat-priv-ctr-01",
      EDGE_V2_CONTAINER_FORM,
      "priv-ctr",
      {
        image: IMAGE,
        exposure: "private",
        port: 8080,
        cpu: 0.5,
        memoryMb: 256,
        healthCheck: { path: "/health" },
        egress: "none",
      },
    );

    // CustomDomain targeting private Container must fail synchronously with 422 target_not_public
    await expect(
      host.mutate(principal, "edge-v2-cat-dom-priv-01", {
        action: "create",
        body: {
          form: EDGE_V2_CUSTOM_DOMAIN_FORM,
          name: "bad-priv-dom",
          spec: { hostname: "priv.example.net", target: { resourceUid: privCtrUid } },
        },
      }),
    ).rejects.toMatchObject({ status: 422, code: "target_not_public" });

    // Single-owner Worker bindings.actors exclusivity (409 dependency-conflict), while actorClients is allowed
    const actorUid = await createConfirmed(
      "edge-v2-cat-actor-0001",
      EDGE_V2_ACTOR_NAMESPACE_FORM,
      "room-actor",
      { className: "Room" },
    );
    await createConfirmed("edge-v2-cat-wrk-owner-1", EDGE_V2_WORKER_FORM, "owner-worker", {
      compatibilityDate: "2026-12-22",
      code: { manifest: MANIFEST },
      bindings: { actors: { ROOM: { resourceUid: actorUid } } },
    });
    await expect(
      host.mutate(principal, "edge-v2-cat-wrk-owner-2", {
        action: "create",
        body: {
          form: EDGE_V2_WORKER_FORM,
          name: "second-owner",
          spec: {
            compatibilityDate: "2026-12-22",
            code: { manifest: MANIFEST },
            bindings: { actors: { ROOM: { resourceUid: actorUid } } },
          },
        },
      }),
    ).rejects.toMatchObject({ status: 409, code: "dependency-conflict" });

    const clientUid = await createConfirmed(
      "edge-v2-cat-wrk-client-1",
      EDGE_V2_WORKER_FORM,
      "client-worker",
      {
        compatibilityDate: "2026-12-22",
        code: { manifest: MANIFEST },
        bindings: { actorClients: { ROOM: { resourceUid: actorUid } } },
      },
    );
    expect(clientUid).toBeTruthy();

    // A Queue has one consumer, and a Worker needs code to receive events.
    const queueUid = await createConfirmed(
      "edge-v2-cat-queue-0001",
      EDGE_V2_QUEUE_FORM,
      "jobs",
      {},
    );
    const spareUid = await createConfirmed("edge-v2-cat-queue-0002", EDGE_V2_QUEUE_FORM, "dlq", {});
    const emptyUid = await createConfirmed(
      "edge-v2-cat-wrk-empty-1",
      EDGE_V2_WORKER_FORM,
      "empty",
      {
        compatibilityDate: "2026-12-22",
        assets: { manifest: MANIFEST },
      },
    );
    let attempts = 0;
    const create = (form: string, spec: Record<string, unknown>) => {
      attempts += 1;
      return host.mutate(principal, `edge-v2-cat-attempt-${attempts}`, {
        action: "create",
        body: { form, name: `attempt-${attempts}`, spec },
      });
    };
    const queue = { resourceUid: queueUid };
    const noCode = { status: 422, code: "invalid-spec" };
    await expect(
      create(EDGE_V2_QUEUE_CONSUMER_FORM, { queue, worker: { resourceUid: emptyUid } }),
    ).rejects.toMatchObject(noCode);
    await expect(
      create(EDGE_V2_CRON_TRIGGER_FORM, { worker: { resourceUid: emptyUid }, cron: "* * * * *" }),
    ).rejects.toMatchObject(noCode);

    const worker = { resourceUid: clientUid };
    const consumerUid = await createConfirmed(
      "edge-v2-cat-consumer-1",
      EDGE_V2_QUEUE_CONSUMER_FORM,
      "consumer",
      { queue, worker, deadLetterQueue: { resourceUid: spareUid } },
    );
    await expect(create(EDGE_V2_QUEUE_CONSUMER_FORM, { queue, worker })).rejects.toMatchObject({
      status: 409,
      code: "dependency-conflict",
    });
    // A dead letter queue is not consumed by the consumer that names it.
    await create(EDGE_V2_QUEUE_CONSUMER_FORM, { queue: { resourceUid: spareUid }, worker });
    // The consumer itself can change.
    const { generation } = await host.read(principal, consumerUid);
    await host.mutate(principal, "edge-v2-cat-consumer-2", {
      action: "update",
      uid: consumerUid,
      generation,
      body: { spec: { queue, worker, maxRetries: 9 } },
    });
  });

  test("accepts every Cron expression of the specification table and nothing beyond it", () => {
    const minutes = (field: string) => {
      const parsed = parseEdgeCron(`${field} * * * *`);
      return parsed?.fields[0].flatMap((on, minute) => (on ? [minute] : [])) ?? null;
    };
    expect(minutes("1,1,0-2")).toEqual([0, 1, 2]);
    expect(minutes("05,007")).toEqual([5, 7]);
    expect(minutes("*/05")).toEqual(minutes("*/5"));
    expect(minutes("5/10")).toEqual([5, 15, 25, 35, 45, 55]);
    const every = Array.from({ length: 60 }, (_, minute) => minute);
    expect(minutes(every.join(","))).toEqual(every);
    expect(parseEdgeCron("0 0 * jan-Mar mon,FRI")?.fields).toEqual(
      parseEdgeCron("0 0 * 1-3 1,5")!.fields,
    );
    // The Worker reads the expression as it was written.
    expect(parseEdgeCron("05 0 * jan *")?.expression).toBe("05 0 * jan *");
    for (const refused of [
      "60 * * * *",
      "* 24 * * *",
      "* * 0 * *",
      "* * * 13 *",
      "* * * * 7",
      "* * * * 07",
      "*/0 * * * *",
      "*/61 * * * *",
      "5-1 * * * *",
      "1, * * * *",
      "1-2-3 * * * *",
      "1/2/3 * * * *",
      "-5 * * * *",
      "JAN * * * *",
      "* * * MON *",
      "* * LW * *",
      "* * * * 1#2",
      "* *  * * *",
      "* * * *",
      "0 * * * * *",
      "@daily",
    ])
      expect(parseEdgeCron(refused), refused).toBeNull();
  });

  test("SSRF default IP blocklist rejects 0.0.0.0/8, ::/128, and ::ffff:0:0/96 across network & artifact fetcher", async () => {
    for (const blocked of [
      "0.0.0.0",
      "0.12.34.56",
      "::",
      "::ffff:127.0.0.1",
      "::ffff:93.184.216.34",
      "::ffff:0:0",
    ]) {
      expect(isPublicUnicastIp(blocked)).toBe(false);
      expect(canonicalEgressAllowlistEntry(blocked)).toBeNull();
    }
    expect(canonicalEgressAllowlistEntry("0.0.0.0/8")).toBeNull();
    expect(canonicalEgressAllowlistEntry("::/128")).toBeNull();
    expect(canonicalEgressAllowlistEntry("::ffff:0:0/96")).toBeNull();

    for (const address of ["0.0.0.0", "0.1.2.3", "::", "::ffff:93.184.216.34"]) {
      let fetched = false;
      const fetcher = createArtifactFetcher({
        lookup: async () => [{ address }],
        fetch: (async () => {
          fetched = true;
          return new Response("{}", { status: 200 });
        }) as unknown as typeof fetch,
      });
      await expect(fetcher.fetchManifest(MANIFEST)).rejects.toMatchObject({
        code: "artifact_fetch_failed",
      });
      expect(fetched).toBe(false);
    }
  });
});
