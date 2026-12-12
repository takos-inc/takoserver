import { describe, expect, test } from "bun:test";
import type { Document } from "../src/core/json.ts";
import type { Form, Resource } from "../src/core/model.ts";
import { Problem } from "../src/core/problem.ts";
import { fetchCatalog, validateFetchWorkerVersion } from "../src/edge/fetch-forms.ts";
import { staticCatalog } from "../src/edge/slots.ts";
import {
  MODULE_WORKER_FORM,
  STATIC_ASSET_BUNDLE_FORM,
  WORKER_DEPLOYMENT_FORM,
  WORKER_ENDPOINT_FORM,
  WORKER_VERSION_FORM,
} from "../src/edge/static-forms.ts";
import { WORKER_BUNDLE_FORM } from "../src/edge/worker-bundle.ts";
import { SQLITE_DATABASE_FORM, sqliteForms } from "../src/sqlite/forms.ts";

const digest = "a".repeat(64);
const bundleSpec = {
  artifact: { url: "https://bundles.example.test/code/manifest.json", sha256: digest },
};
const input = {
  worker: { resourceUid: "worker-1" },
  bundle: { resourceUid: "bundle-1" },
  handlers: ["fetch"],
  vars: { GREETING: { locale: "ja", choices: ["hello", null, 1] } },
  sqliteBindings: [{ name: "DB", resource: { resourceUid: "db-1" } }],
};

function form(url: string): Form {
  const found = fetchCatalog.find((entry) => entry.form === url);
  if (!found) throw new Error(`Missing ${url}`);
  return found;
}

function invalid(fn: () => unknown) {
  try {
    fn();
  } catch (error) {
    expect(error).toMatchObject({ status: 422, code: "invalid-spec" });
    return;
  }
  throw new Error("Expected invalid-spec");
}

function resource(url: string, spec: Document, observed: Document): Resource {
  return {
    uid: "fixture",
    form: url,
    name: "fixture",
    clientReference: null,
    generation: 1,
    confirmed: { generation: 1, spec },
    observedAt: "2026-12-12T00:00:00.000Z",
    phase: "idle",
    spec,
    observed,
    output: {},
    lastOperation: "op-1",
    lastError: null,
    createdAt: "2026-12-12T00:00:00.000Z",
  };
}

describe("fetch-only Form catalog", () => {
  test("is hidden, unique, and preserves static slot hooks and validators", () => {
    expect(new Set(fetchCatalog.map((entry) => entry.form)).size).toBe(fetchCatalog.length);
    expect(fetchCatalog.every((entry) => !entry.listed)).toBe(true);
    expect(fetchCatalog.map((entry) => entry.form)).toEqual([
      ...staticCatalog.map((entry) => entry.form),
      WORKER_BUNDLE_FORM,
      ...sqliteForms.map((entry) => entry.form),
    ]);
    for (const url of [MODULE_WORKER_FORM, STATIC_ASSET_BUNDLE_FORM, WORKER_ENDPOINT_FORM]) {
      const original = staticCatalog.find((entry) => entry.form === url);
      if (!original) throw new Error(`Missing static ${url}`);
      expect(form(url).validate).toBe(original.validate);
    }
    for (const url of [WORKER_DEPLOYMENT_FORM, WORKER_ENDPOINT_FORM]) {
      const original = staticCatalog.find((entry) => entry.form === url);
      expect(form(url).admit).toBe(original?.admit);
      expect(form(url).finish).toBe(original?.finish);
    }
    const staticVersion = {
      worker: { resourceUid: "worker-1" },
      handlers: [],
      assets: {
        bundle: { resourceUid: "assets-1" },
        runWorkerFirst: false,
        notFoundHandling: "none",
      },
    };
    const originalVersion = staticCatalog.find((entry) => entry.form === WORKER_VERSION_FORM);
    if (!originalVersion) throw new Error("Missing static Version");
    const actual = form(WORKER_VERSION_FORM).validate(staticVersion, [], null);
    const expected = originalVersion.validate(staticVersion, [], null);
    expect(actual.spec).toEqual(expected.spec);
    expect(actual.references.map(({ uid, forms }) => ({ uid, forms }))).toEqual(
      expected.references.map(({ uid, forms }) => ({ uid, forms })),
    );
  });

  test("normalizes a closed dynamic Version and declares exact ready references", () => {
    const normalized = validateFetchWorkerVersion(input, [], null);
    expect(normalized.spec).toMatchObject({
      ...input,
      requiredSensitiveVars: [],
      kvBindings: [],
      bucketBindings: [],
      queueProducerBindings: [],
      serviceBindings: [],
      actorBindings: [],
      workflowBindings: [],
      containerBindings: [],
    });
    expect(normalized.references.map(({ uid, forms }) => ({ uid, forms }))).toEqual([
      { uid: "worker-1", forms: [MODULE_WORKER_FORM] },
      { uid: "bundle-1", forms: [WORKER_BUNDLE_FORM] },
      { uid: "db-1", forms: [SQLITE_DATABASE_FORM] },
    ]);
    expect(form(WORKER_VERSION_FORM).validate(input, [], null).spec).toEqual(normalized.spec);
    expect(
      validateFetchWorkerVersion(
        {
          ...input,
          sqliteBindings: [
            { name: "Z", resource: { resourceUid: "db-z" } },
            { name: "DB", resource: { resourceUid: "db-1" } },
          ],
        },
        [],
        null,
      ).spec.sqliteBindings,
    ).toEqual([
      { name: "DB", resource: { resourceUid: "db-1" } },
      { name: "Z", resource: { resourceUid: "db-z" } },
    ]);
    expect(validateFetchWorkerVersion(normalized.spec, [], input).spec).toEqual(normalized.spec);
  });

  test("rejects invalid handler, env names, conflicts, assets, secrets, and changes", () => {
    const cases: Document[] = [
      { ...input, handlers: [] },
      { ...input, handlers: ["fetch", "queue"] },
      { ...input, vars: null },
      { ...input, vars: { "9INVALID": true } },
      { ...input, vars: { GREETING: { "bad key": "x" } } },
      { ...input, vars: { DB: true } },
      { ...input, sqliteBindings: [{ name: "bad-name", resource: { resourceUid: "db-1" } }] },
      {
        ...input,
        sqliteBindings: [{ name: "DB", resource: { resourceUid: "db-1", extra: true } }],
      },
      {
        ...input,
        sqliteBindings: [
          { name: "DB", resource: { resourceUid: "db-1" } },
          { name: "DB", resource: { resourceUid: "db-2" } },
        ],
      },
      { ...input, requiredSensitiveVars: ["TOKEN"] },
      { ...input, kvBindings: [{ name: "KV", resource: { resourceUid: "kv-1" } }] },
      { ...input, assets: {} },
      { ...input, extra: true },
    ];
    for (const spec of cases) invalid(() => validateFetchWorkerVersion(spec, [], null));
    invalid(() => validateFetchWorkerVersion(input, ["TOKEN"], null));
    invalid(() =>
      validateFetchWorkerVersion(input, [], { ...input, bundle: { resourceUid: "other" } }),
    );
    invalid(() => form(WORKER_VERSION_FORM).validate({ ...input, bundle: undefined }, [], null));
    expect(() => validateFetchWorkerVersion(input, [], null)).not.toThrow(Problem);
  });

  test("requires confirmed WorkerBundle and SQLite and exact dynamic Version observations", () => {
    const normalized = validateFetchWorkerVersion(input, [], null);
    const bundle = resource(WORKER_BUNDLE_FORM, bundleSpec, {
      manifestSha256: digest,
      fileCount: 1,
      totalBytes: 3,
      entrypoint: "index.js",
      files: [
        {
          path: "index.js",
          sha256: digest,
          mediaType: "application/javascript+module",
          byteSize: 3,
        },
      ],
    });
    const db = resource(SQLITE_DATABASE_FORM, {}, { databaseExists: true });
    expect(normalized.references[1]?.ready?.(bundle)).toBe(true);
    expect(normalized.references[2]?.ready?.(db)).toBe(true);
    expect(
      normalized.references[1]?.ready?.({
        ...bundle,
        observed: { ...bundle.observed, extra: true },
      }),
    ).toBe(false);
    expect(normalized.references[2]?.ready?.({ ...db, observed: { databaseExists: false } })).toBe(
      false,
    );

    const deployment = form(WORKER_DEPLOYMENT_FORM).validate(
      {
        worker: { resourceUid: "worker-1" },
        versions: [{ workerVersion: { resourceUid: "version-1" }, weight: 10000 }],
      },
      [],
      null,
    );
    const version = resource(WORKER_VERSION_FORM, normalized.spec, {
      ready: true,
      resolvedBindings: true,
      bundleVerified: true,
    });
    expect(deployment.references[1]?.ready?.(version)).toBe(true);
    expect(
      deployment.references[1]?.ready?.({
        ...version,
        observed: { ready: true, resolvedBindings: true },
      }),
    ).toBe(false);
    expect(
      deployment.references[1]?.ready?.({
        ...version,
        spec: { ...version.spec, worker: { resourceUid: "other" } },
      }),
    ).toBe(false);
  });
});
