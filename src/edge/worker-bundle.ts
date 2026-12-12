import { canonical, object, type Document } from "../core/json.ts";
import type { Form } from "../core/model.ts";
import { invalidSpec } from "../core/problem.ts";
import {
  AssetBundleError,
  stageBundle,
  validateSpec,
  type AssetBundleStorage,
  type AssetSource,
  type DeclaredFile,
  type VerifiedAssetManifest,
} from "./assets.ts";
import { parseStrictManifestJson, validPath } from "./static-forms.ts";

export const WORKER_BUNDLE_FORM = "https://edge.forms.takoform.com/forms/WorkerBundle/1.0.0/";
export const WORKER_MEDIA_TYPES = [
  "application/javascript+module",
  "text/plain",
  "application/octet-stream",
  "application/wasm",
] as const;
export type WorkerMediaType = (typeof WORKER_MEDIA_TYPES)[number];
export type WorkerBundleManifest = { entrypoint: string; files: DeclaredFile[] };
export type VerifiedWorkerBundleManifest = VerifiedAssetManifest & { entrypoint: string };
const DIGEST_RE = /^[a-f0-9]{64}$/;

function exact(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return (
    object(value) &&
    Object.keys(value).length === keys.length &&
    Object.keys(value).every((key) => keys.includes(key))
  );
}

export function validateWorkerBundleSpec(
  spec: Document,
  _privateNames: readonly string[],
  prior: Document | null,
): { spec: Document; references: [] } {
  try {
    validateSpec(spec);
  } catch {
    return invalidSpec();
  }
  const normalized: Document = {
    artifact: { url: (spec.artifact as Document).url, sha256: (spec.artifact as Document).sha256 },
  };
  if (prior && canonical(normalized) !== canonical(prior)) return invalidSpec();
  return { spec: normalized, references: [] };
}

/** Parse the WorkerBundle schema independently from StaticAssetBundle. */
export function parseWorkerBundleManifest(bytes: Uint8Array): WorkerBundleManifest {
  let parsed: unknown;
  try {
    parsed = parseStrictManifestJson(bytes);
  } catch {
    throw new AssetBundleError("artifact_invalid");
  }
  if (
    !exact(parsed, ["entrypoint", "files"]) ||
    typeof parsed.entrypoint !== "string" ||
    !validPath(parsed.entrypoint) ||
    !Array.isArray(parsed.files) ||
    parsed.files.length < 1 ||
    parsed.files.length > 512
  )
    throw new AssetBundleError("artifact_invalid");
  const seen = new Set<string>();
  const files: DeclaredFile[] = [];
  let entrypointFound = false;
  for (const raw of parsed.files) {
    if (
      !exact(raw, ["path", "url", "sha256", "mediaType"]) ||
      typeof raw.path !== "string" ||
      !validPath(raw.path) ||
      seen.has(raw.path) ||
      typeof raw.url !== "string" ||
      typeof raw.sha256 !== "string" ||
      !DIGEST_RE.test(raw.sha256) ||
      !WORKER_MEDIA_TYPES.includes(raw.mediaType as WorkerMediaType)
    )
      throw new AssetBundleError("artifact_invalid");
    try {
      validateSpec({ artifact: { url: raw.url, sha256: raw.sha256 } });
    } catch {
      throw new AssetBundleError("artifact_invalid");
    }
    if (raw.path === parsed.entrypoint) {
      if (raw.mediaType !== "application/javascript+module")
        throw new AssetBundleError("artifact_invalid");
      entrypointFound = true;
    }
    seen.add(raw.path);
    files.push({
      path: raw.path,
      url: raw.url,
      sha256: raw.sha256,
      mediaType: raw.mediaType as string,
    });
  }
  if (!entrypointFound) throw new AssetBundleError("artifact_invalid");
  return { entrypoint: parsed.entrypoint, files };
}

export const workerBundleForm: Form = {
  form: WORKER_BUNDLE_FORM,
  update: true,
  privateInputs: false,
  interfaces: [],
  listed: false,
  validate: validateWorkerBundleSpec,
};

export async function stageWorkerBundle(
  spec: Document,
  deps: { source: AssetSource; storage: AssetBundleStorage },
): Promise<VerifiedWorkerBundleManifest> {
  return (await stageBundle(spec, deps, parseWorkerBundleManifest)) as VerifiedWorkerBundleManifest;
}

/** Fail-closed check used by both persistent storage implementations. */
export function validStoredWorkerManifest(value: unknown): value is VerifiedWorkerBundleManifest {
  if (
    !exact(value, ["manifestSha256", "fileCount", "totalBytes", "entrypoint", "files"]) ||
    typeof value.entrypoint !== "string" ||
    !validPath(value.entrypoint) ||
    !Array.isArray(value.files)
  )
    return false;
  let entrypointFound = false;
  for (const raw of value.files) {
    if (
      !exact(raw, ["path", "sha256", "mediaType", "byteSize"]) ||
      typeof raw.path !== "string" ||
      typeof raw.mediaType !== "string" ||
      !WORKER_MEDIA_TYPES.includes(raw.mediaType as WorkerMediaType)
    )
      return false;
    if (raw.path === value.entrypoint) {
      if (raw.mediaType !== "application/javascript+module") return false;
      entrypointFound = true;
    }
  }
  return entrypointFound;
}

export function matchesWorkerManifestBytes(
  bytes: Uint8Array,
  observed: VerifiedWorkerBundleManifest,
): boolean {
  try {
    const declaration = parseWorkerBundleManifest(bytes);
    return (
      declaration.entrypoint === observed.entrypoint &&
      declaration.files.length === observed.files.length &&
      declaration.files.every((file, index) => {
        const stored = observed.files[index];
        return (
          stored?.path === file.path &&
          stored.sha256 === file.sha256 &&
          stored.mediaType === file.mediaType
        );
      })
    );
  } catch {
    return false;
  }
}

/** Read only Host storage; null means authoritative absence. */
export async function verifyWorkerBundle(
  manifest: VerifiedWorkerBundleManifest,
  storage: AssetBundleStorage,
): Promise<VerifiedWorkerBundleManifest | null> {
  if (!storage.openManifest) throw new AssetBundleError("backend_unavailable");
  let actual: VerifiedAssetManifest | null;
  try {
    actual = await storage.openManifest(manifest.manifestSha256);
  } catch {
    throw new AssetBundleError("backend_unavailable");
  }
  if (actual === null) return null;
  if (canonical(actual as Document) !== canonical(manifest as Document))
    throw new AssetBundleError("backend_unavailable");
  return actual as VerifiedWorkerBundleManifest;
}
