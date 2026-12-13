import { describe, expect, test } from "bun:test";
import { staticEndpointHostname } from "../src/edge/static-runtime.ts";
import type { Document } from "../src/core/json.ts";
import type { Form, Resource } from "../src/core/model.ts";
import { Problem } from "../src/core/problem.ts";
import {
  MODULE_WORKER_FORM,
  STATIC_ASSET_BUNDLE_FORM,
  WORKER_DEPLOYMENT_FORM,
  WORKER_ENDPOINT_FORM,
  WORKER_VERSION_FORM,
  parseStaticAssetManifest,
  staticForms,
} from "../src/edge/static-forms.ts";

const form = (url: string): Form => {
  const found = staticForms.find((candidate) => candidate.form === url);
  if (!found) throw new Error(`Missing Form ${url}`);
  return found;
};
const validate = (url: string, spec: Document, prior: Document | null = null) =>
  form(url).validate(spec, [], prior);
const bundleSpec = {
  artifact: { url: "https://assets.example.test/site/manifest.json", sha256: "a".repeat(64) },
};
const workerVersionSpec = {
  worker: { resourceUid: "worker-1" },
  handlers: [],
  assets: {
    bundle: { resourceUid: "assets-1" },
    runWorkerFirst: false,
    notFoundHandling: "single_page_application",
  },
};

function resource(
  overrides: Partial<Resource> & Pick<Resource, "uid" | "form" | "spec">,
): Resource {
  const { uid, form, spec, ...rest } = overrides;
  return {
    uid,
    form,
    name: "test",
    clientReference: null,
    generation: 1,
    confirmed: { generation: 1, spec },
    observedAt: "2026-12-12T00:00:00.000Z",
    phase: "idle",
    spec,
    observed: {},
    output: {},
    lastOperation: "op_1",
    lastError: null,
    createdAt: "2026-12-12T00:00:00.000Z",
    ...rest,
  };
}

const readyBundle = resource({
  uid: "assets-1",
  form: STATIC_ASSET_BUNDLE_FORM,
  spec: bundleSpec,
  observed: {
    manifestSha256: "a".repeat(64),
    fileCount: 2,
    totalBytes: 5,
    files: [
      { path: "index.html", sha256: "c".repeat(64), mediaType: "text/html", byteSize: 3 },
      { path: "style/site.css", sha256: "d".repeat(64), mediaType: "text/css", byteSize: 2 },
    ],
  },
});

describe("static-only Forms", () => {
  test("exports exact versioned Form URLs without advertising incomplete lifecycle support", () => {
    expect(staticForms.map((item) => item.form)).toEqual([
      MODULE_WORKER_FORM,
      STATIC_ASSET_BUNDLE_FORM,
      WORKER_VERSION_FORM,
      WORKER_DEPLOYMENT_FORM,
      WORKER_ENDPOINT_FORM,
    ]);
    expect(
      staticForms.every(
        (item) => !item.listed && !item.privateInputs && item.interfaces.length === 0,
      ),
    ).toBe(true);
  });

  test("accepts only empty ModuleWorker identity spec", () => {
    expect(validate(MODULE_WORKER_FORM, {}).spec).toEqual({});
    expect(() => validate(MODULE_WORKER_FORM, { runtime: "worker" })).toThrow(Problem);
  });

  test("validates StaticAssetBundle artifact shape and immutable identity", () => {
    expect(validate(STATIC_ASSET_BUNDLE_FORM, bundleSpec).spec).toEqual(bundleSpec);
    expect(validate(STATIC_ASSET_BUNDLE_FORM, bundleSpec, bundleSpec).spec).toEqual(bundleSpec);
    expect(() => validate(STATIC_ASSET_BUNDLE_FORM, { ...bundleSpec, extra: true })).toThrow(
      Problem,
    );
    expect(() =>
      validate(STATIC_ASSET_BUNDLE_FORM, {
        artifact: { ...bundleSpec.artifact, sha256: "A".repeat(64) },
      }),
    ).toThrow(Problem);
    expect(() =>
      validate(STATIC_ASSET_BUNDLE_FORM, {
        artifact: { ...bundleSpec.artifact, url: "https://user@assets.example.test/file" },
      }),
    ).toThrow(Problem);
    expect(() =>
      validate(STATIC_ASSET_BUNDLE_FORM, {
        artifact: { ...bundleSpec.artifact, url: "https://assets.example.test/file?token=x" },
      }),
    ).toThrow(Problem);
    expect(() =>
      validate(STATIC_ASSET_BUNDLE_FORM, {
        artifact: { ...bundleSpec.artifact, url: "https://assets.example.test/file#part" },
      }),
    ).toThrow(Problem);
    expect(() =>
      validate(
        STATIC_ASSET_BUNDLE_FORM,
        { artifact: { url: bundleSpec.artifact.url, sha256: bundleSpec.artifact.sha256 } },
        { artifact: { ...bundleSpec.artifact, url: "https://other.example.test/file" } },
      ),
    ).toThrow(Problem);
  });

  test("clean-room parses manifests and rejects duplicate keys and invalid assets", () => {
    const valid = JSON.stringify({
      files: [
        {
          path: "index.html",
          url: "https://assets.example.test/index.html",
          sha256: "e".repeat(64),
          mediaType: "text/html",
        },
      ],
    });
    expect(parseStaticAssetManifest(valid).files[0]?.path).toBe("index.html");
    expect(parseStaticAssetManifest(new TextEncoder().encode(valid)).files).toHaveLength(1);
    for (const source of [
      `\uFEFF${valid}`,
      '{"files":[],"files":[]}',
      `{"files":[{"path":"a","path":"b","url":"https://assets.example.test/a","sha256":"${"e".repeat(64)}","mediaType":"text/plain"}]}`,
      JSON.stringify({
        files: [
          {
            path: "../index.html",
            url: "https://assets.example.test/a",
            sha256: "e".repeat(64),
            mediaType: "text/plain",
          },
        ],
      }),
      JSON.stringify({
        files: [
          {
            path: "a\\b",
            url: "https://assets.example.test/a",
            sha256: "e".repeat(64),
            mediaType: "text/plain",
          },
        ],
      }),
      JSON.stringify({
        files: [
          {
            path: "a",
            url: "https://assets.example.test/a?x=1",
            sha256: "e".repeat(64),
            mediaType: "text/plain",
          },
        ],
      }),
      JSON.stringify({
        files: [
          {
            path: "a",
            url: "https://assets.example.test/a",
            sha256: "E".repeat(64),
            mediaType: "text/plain",
          },
        ],
      }),
      JSON.stringify({
        files: [
          {
            path: "a",
            url: "https://assets.example.test/a",
            sha256: "e".repeat(64),
            mediaType: "text/plain; charset=utf-8",
          },
        ],
      }),
      JSON.stringify({
        files: [
          {
            path: "a",
            url: "https://assets.example.test/a",
            sha256: "e".repeat(64),
            mediaType: "text/plain",
            extra: true,
          },
        ],
      }),
    ])
      expect(() => parseStaticAssetManifest(source)).toThrow(Problem);
    expect(() => parseStaticAssetManifest(new Uint8Array([0xff, 0xfe]))).toThrow(Problem);
  });

  test("normalizes static-only WorkerVersion defaults and declares exact ready references", () => {
    const result = validate(WORKER_VERSION_FORM, workerVersionSpec);
    expect(result.spec).toMatchObject({
      vars: {},
      requiredSensitiveVars: [],
      kvBindings: [],
      containerBindings: [],
    });
    expect(result.references.map((reference) => [reference.uid, reference.forms])).toEqual([
      ["worker-1", [MODULE_WORKER_FORM]],
      ["assets-1", [STATIC_ASSET_BUNDLE_FORM]],
    ]);
    expect(result.references[1]?.ready?.(readyBundle)).toBe(true);
    const bundleFiles = readyBundle.observed.files as Document[];
    const withoutIndex = resource({
      ...readyBundle,
      observed: { ...readyBundle.observed, fileCount: 1, files: [bundleFiles[1]], totalBytes: 2 },
    });
    expect(result.references[1]?.ready?.(withoutIndex)).toBe(false);
    expect(
      validate(WORKER_VERSION_FORM, { ...workerVersionSpec, vars: {} }, workerVersionSpec).spec
        .vars,
    ).toEqual({});
    expect(() => validate(WORKER_VERSION_FORM, { ...workerVersionSpec, unexpected: true })).toThrow(
      Problem,
    );
    expect(() =>
      validate(WORKER_VERSION_FORM, { ...workerVersionSpec, bundle: { resourceUid: "code-1" } }),
    ).toThrow(Problem);
    expect(() =>
      validate(WORKER_VERSION_FORM, { ...workerVersionSpec, handlers: ["fetch"] }),
    ).toThrow(Problem);
    expect(() =>
      validate(WORKER_VERSION_FORM, { ...workerVersionSpec, vars: { APP: "no code config" } }),
    ).toThrow(Problem);
    expect(() =>
      validate(WORKER_VERSION_FORM, {
        ...workerVersionSpec,
        assets: { ...workerVersionSpec.assets, runWorkerFirst: true },
      }),
    ).toThrow(Problem);
    expect(() =>
      validate(
        WORKER_VERSION_FORM,
        { ...workerVersionSpec, worker: { resourceUid: "other" } },
        workerVersionSpec,
      ),
    ).toThrow(Problem);
  });

  test("validates weighted static deployments, version readiness, and immutable worker ownership", () => {
    const spec = {
      worker: { resourceUid: "worker-1" },
      versions: [
        { workerVersion: { resourceUid: "version-b" }, weight: 2500 },
        { workerVersion: { resourceUid: "version-a" }, weight: 7500 },
      ],
    };
    const result = validate(WORKER_DEPLOYMENT_FORM, spec);
    expect(
      (result.spec.versions as Array<{ workerVersion: { resourceUid: string } }>).map(
        (item) => item.workerVersion.resourceUid,
      ),
    ).toEqual(["version-a", "version-b"]);
    const normalizedVersion = validate(WORKER_VERSION_FORM, {
      ...workerVersionSpec,
      worker: { resourceUid: "worker-1" },
    }).spec;
    const versionResource = resource({
      uid: "version-a",
      form: WORKER_VERSION_FORM,
      spec: normalizedVersion,
      observed: { ready: true, resolvedBindings: true },
    });
    expect(result.references[1]?.ready?.(versionResource)).toBe(true);
    expect(
      result.references[1]?.ready?.(
        resource({
          ...versionResource,
          spec: { ...versionResource.spec, worker: { resourceUid: "different" } },
        }),
      ),
    ).toBe(false);
    expect(() =>
      validate(WORKER_DEPLOYMENT_FORM, {
        ...spec,
        versions: [{ workerVersion: { resourceUid: "version-a" }, weight: 9999 }],
      }),
    ).toThrow(Problem);
    expect(() =>
      validate(WORKER_DEPLOYMENT_FORM, { ...spec, versions: [spec.versions[0], spec.versions[0]] }),
    ).toThrow(Problem);
    expect(() => validate(WORKER_DEPLOYMENT_FORM, { ...spec, extra: true })).toThrow(Problem);
    expect(() =>
      validate(WORKER_DEPLOYMENT_FORM, { ...spec, worker: { resourceUid: "other" } }, spec),
    ).toThrow(Problem);
  });

  test("WorkerEndpoint requires a ready ModuleWorker with an active Deployment", () => {
    const result = validate(WORKER_ENDPOINT_FORM, { worker: { resourceUid: "worker-1" } });
    expect(result.references[0]?.forms).toEqual([MODULE_WORKER_FORM]);
    expect(
      result.references[0]?.ready?.(
        resource({
          uid: "worker-1",
          form: MODULE_WORKER_FORM,
          spec: {},
          observed: { activeDeploymentUid: "deployment-1", ready: true },
        }),
      ),
    ).toBe(true);
    expect(
      result.references[0]?.ready?.(
        resource({
          uid: "worker-1",
          form: MODULE_WORKER_FORM,
          spec: {},
          observed: { activeDeploymentUid: null, ready: false },
        }),
      ),
    ).toBe(false);
    expect(
      result.references[0]?.ready?.(
        resource({
          uid: "worker-1",
          form: MODULE_WORKER_FORM,
          spec: {},
          observed: { activeDeploymentUid: null, ready: true },
        }),
      ),
    ).toBe(false);
    expect(() =>
      validate(WORKER_ENDPOINT_FORM, {
        worker: { resourceUid: "worker-1", form: MODULE_WORKER_FORM },
      }),
    ).toThrow(Problem);
    expect(() =>
      validate(
        WORKER_ENDPOINT_FORM,
        { worker: { resourceUid: "worker-1" } },
        { worker: { resourceUid: "worker-old" } },
      ),
    ).toThrow(Problem);
  });

  test("validates a ready static asset to WorkerVersion to Deployment to Endpoint chain", () => {
    const version = validate(WORKER_VERSION_FORM, workerVersionSpec);
    expect(version.references[1]?.ready?.(readyBundle)).toBe(true);
    const deployment = validate(WORKER_DEPLOYMENT_FORM, {
      worker: { resourceUid: "worker-1" },
      versions: [{ workerVersion: { resourceUid: "version-1" }, weight: 10000 }],
    });
    const readyVersion = resource({
      uid: "version-1",
      form: WORKER_VERSION_FORM,
      spec: version.spec,
      observed: { ready: true, resolvedBindings: true },
    });
    expect(deployment.references[1]?.ready?.(readyVersion)).toBe(true);
    const readyWorker = resource({
      uid: "worker-1",
      form: MODULE_WORKER_FORM,
      spec: {},
      observed: { activeDeploymentUid: "deployment-1", ready: true },
    });
    const endpoint = validate(WORKER_ENDPOINT_FORM, { worker: { resourceUid: "worker-1" } });
    expect(endpoint.references[0]?.ready?.(readyWorker)).toBe(true);
  });
});

test("endpoint publication and withdrawal use the same host address even when the output is gone", () => {
  const host = staticEndpointHostname("org-alpha", "res_endpoint_1", "Apps.Example.TEST.");
  expect(host).toBe("app-7a3376a85386010ba9561f4fe462d44a6d687558.apps.example.test");
  expect(staticEndpointHostname("org-alpha", "res_endpoint_1", "apps.example.test")).toBe(host);
  expect(staticEndpointHostname("org-beta", "res_endpoint_1", "apps.example.test")).not.toBe(host);
  expect(staticEndpointHostname("org-alpha", "res_endpoint_2", "apps.example.test")).not.toBe(host);
  for (const invalid of [
    "localhost",
    "user@apps.example.test",
    "bad..example.test",
    "apps.example.test:443",
  ])
    expect(() => staticEndpointHostname("org-alpha", "res_endpoint_1", invalid)).toThrow();
});
