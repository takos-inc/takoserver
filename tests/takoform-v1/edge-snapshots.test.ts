import { expect, test } from "bun:test";
import type { JsonObject } from "../../src/ports.ts";
import { type EdgeFormKind, EDGE_FORM_URLS as forms } from "../../src/takoform-v1/edge-catalog.ts";
import { validateEdgeSnapshot } from "../../src/takoform-v1/edge-snapshots.ts";

const hash = "a".repeat(64);
const endpoint = { hostname: "edge.example", url: "https://edge.example/" };
const entry = { path: "init.sql", sha256: hash };
const file = { ...entry, mediaType: "application/sql", byteSize: 12 };
const artifactSpec = { artifact: { url: "https://origin.example/manifest", sha256: hash } };
const manifest = { manifestSha256: hash, totalBytes: 12, files: [file], fileCount: 1 };
const sets = { database: { resourceUid: "db" }, migrationSet: { resourceUid: "set" } };
const applied = {
  databaseUid: "db",
  migrationSetUid: "set",
  appliedEntries: [entry],
  targetEntries: [entry],
  ready: true,
};
const counts = {
  queued: 0,
  running: 1,
  sleeping: 0,
  waiting: 0,
  complete: 0,
  errored: 0,
  terminated: 0,
};
const record = { name: "_check.edge.example", type: "TXT", value: "public verification" };
type Example = { observed: JsonObject; output?: JsonObject; spec?: JsonObject };
const examples = {
  ActorNamespace: {
    observed: { ready: true, activeActorCount: 1, pendingAlarmCount: 2, openSocketCount: 3 },
  },
  AtLeastOnceQueue: { observed: { queueExists: true, messageCount: 0 } },
  Container: { observed: { ready: true, servingGeneration: 1, imageDigest: `sha256:${hash}` } },
  DurableWorkflow: { observed: { ready: false, instanceCounts: counts } },
  EdgeKVNamespace: {
    observed: {
      namespaceExists: true,
      maxKeyBytes: 467,
      maxValueBytes: 26214400,
      maxMetadataBytes: 1024,
      consistency: "eventual",
    },
  },
  ModuleWorker: { observed: { ready: false, activeDeploymentUid: null } },
  ObjectBucket: {
    observed: {
      bucketExists: true,
      maxKeyBytes: 979,
      maxObjectBytes: 5368709120,
      maxSinglePutBytes: 314572800,
      maxMultipartParts: 10000,
      consistency: "strong-read-after-write",
    },
  },
  QueueConsumer: { observed: { consumerAttached: true } },
  SQLiteDatabase: { observed: { databaseExists: true } },
  SQLiteMigrationApplication: { observed: applied, spec: sets },
  SQLiteMigrationSet: { observed: manifest, spec: artifactSpec },
  StaticAssetBundle: {
    observed: { ...manifest, files: [{ ...file, path: "index.html", mediaType: "text/html" }] },
    spec: artifactSpec,
  },
  WorkerBundle: {
    observed: {
      ...manifest,
      entrypoint: "main.js",
      files: [{ ...file, path: "main.js", mediaType: "application/javascript+module" }],
    },
    spec: artifactSpec,
  },
  WorkerCronTrigger: {
    observed: {
      scheduleReady: true,
      timezone: "UTC",
      cron: "0 12 * * *",
      nextMatchAt: "2026-12-04T12:00:00Z",
    },
  },
  WorkerCustomDomain: {
    observed: { requiredDnsRecords: [record] },
    output: endpoint,
    spec: { hostname: endpoint.hostname },
  },
  WorkerDeployment: {
    observed: {
      active: true,
      ready: true,
      selectedVersions: [{ resourceUid: "version-1", weight: 10000 }],
    },
  },
  WorkerEndpoint: { observed: { tlsReady: true }, output: endpoint },
  WorkerVersion: {
    observed: { ready: true, resolvedBindings: true, bundleVerified: true },
    spec: { bundle: { resourceUid: "bundle-1" } },
  },
} satisfies Record<EdgeFormKind, Example>;

function resource(kind: EdgeFormKind, spec: JsonObject = {}) {
  return { form: forms[kind], spec, confirmed: { generation: 1, spec }, output: {} };
}

for (const kind of Object.keys(examples) as EdgeFormKind[]) {
  const { observed, spec, output = {} }: Example = examples[kind];
  test(`${kind} keeps only declared public observation and output fields`, () => {
    const res = resource(kind, spec);
    for (const action of ["create", "observe"] as const) {
      expect(validateEdgeSnapshot(res, { observed, output }, action)).toEqual({ observed, output });
      expect(() =>
        validateEdgeSnapshot(
          res,
          { observed: { ...observed, providerId: "internal" }, output },
          action,
        ),
      ).toThrow();
      expect(() =>
        validateEdgeSnapshot(res, { observed, output: { ...output, privateInputs: {} } }, action),
      ).toThrow();
    }
  });
}

test("missing targets retain each Form's absence shape and Endpoint allocation", () => {
  const bundle = resource("WorkerBundle", artifactSpec);
  expect(validateEdgeSnapshot(bundle, { observed: {}, output: {} }, "observe").observed).toEqual(
    {},
  );
  expect(() => validateEdgeSnapshot(bundle, { observed: {}, output: {} }, "update")).toThrow();
  const res = resource("WorkerVersion");
  const cold = { observed: { ready: false, resolvedBindings: true }, output: {} };
  expect(validateEdgeSnapshot(res, cold, "observe")).toEqual(cold);
  expect(() =>
    validateEdgeSnapshot(
      res,
      { ...cold, observed: { ...cold.observed, bundleVerified: false } },
      "observe",
    ),
  ).toThrow();
  expect(
    validateEdgeSnapshot({ ...res, confirmed: null }, { observed: {}, output: {} }, "observe"),
  ).toEqual({ observed: {}, output: {} });
  expect(() => validateEdgeSnapshot(res, { observed: {}, output: {} }, "observe")).toThrow();
  const allocated = { ...resource("WorkerEndpoint"), output: endpoint };
  expect(
    validateEdgeSnapshot(allocated, { observed: {}, output: endpoint }, "observe").output,
  ).toEqual(endpoint);
  expect(() => validateEdgeSnapshot(allocated, { observed: {}, output: {} }, "observe")).toThrow();
  expect(() =>
    validateEdgeSnapshot(
      allocated,
      { observed: {}, output: { hostname: "other.example", url: "https://other.example/" } },
      "observe",
    ),
  ).toThrow();
});

test("rejects invalid field types, bounds, retained entries, and conditional fields", () => {
  const invalid: readonly [EdgeFormKind, JsonObject][] = [
    ["AtLeastOnceQueue", { queueExists: false, messageCount: 0 }],
    ["AtLeastOnceQueue", { queueExists: true, messageCount: -1 }],
    ["Container", { ready: true, imageDigest: `sha256:${hash}` }],
    ["Container", { ready: true, servingGeneration: 1, imageDigest: hash }],
    ["DurableWorkflow", { ready: false, instanceCounts: { ...counts, running: 0.5 } }],
    ["EdgeKVNamespace", { ...examples.EdgeKVNamespace.observed, maxKeyBytes: 468 }],
    ["ModuleWorker", { ready: true, activeDeploymentUid: null }],
    ["WorkerVersion", { ready: true, resolvedBindings: true }],
    ["WorkerVersion", { ready: false, resolvedBindings: false, bundleVerified: true }],
    [
      "WorkerDeployment",
      {
        ready: false,
        active: false,
        selectedVersions: [{ resourceUid: "version", weight: 10000 }],
      },
    ],
    ["WorkerBundle", { ...examples.WorkerBundle.observed, entrypoint: "missing.js" }],
    [
      "StaticAssetBundle",
      { ...manifest, files: [{ ...file, mediaType: "text/html; charset=utf-8" }] },
    ],
    [
      "SQLiteMigrationSet",
      { ...manifest, files: [{ ...file, url: "https://example.org/secret" }] },
    ],
    ["SQLiteMigrationSet", { ...manifest, totalBytes: 13 }],
    [
      "SQLiteMigrationApplication",
      { ...applied, appliedEntries: [{ ...entry, sha256: "b".repeat(64) }] },
    ],
    ["WorkerCustomDomain", { requiredDnsRecords: [record, record] }],
    ["WorkerCustomDomain", { requiredDnsRecords: [{ ...record, value: "TXT\nline" }] }],
    ["WorkerCronTrigger", { scheduleReady: false, nextMatchAt: "2026-12-04T12:00:00Z" }],
    [
      "WorkerCronTrigger",
      { ...examples.WorkerCronTrigger.observed, nextMatchAt: "2026-12-04T09:00:00Z" },
    ],
  ];
  for (const [kind, observed] of invalid) {
    const { spec, output = {} }: Example = examples[kind];
    expect(() =>
      validateEdgeSnapshot(resource(kind, spec), { observed, output }, "update"),
    ).toThrow();
  }
});

test("a separate Form retains its own public snapshot schema", () => {
  const custom = { ...resource("ModuleWorker"), form: "https://example.org/forms/Custom/1/" };
  const result = { observed: { revision: 2 }, output: { name: "custom" } };
  expect(validateEdgeSnapshot(custom, result, "create")).toEqual(result);
});
