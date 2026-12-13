import { sha256 } from "@noble/hashes/sha2.js";
import { canonical, identifier, object, type Document } from "../core/json.ts";
import type { Form } from "../core/model.ts";
import { count, type RecordState } from "../core/records.ts";
import { get, put, remove, scan, type Store } from "../storage/transaction.ts";
import { STATIC_ASSET_BUNDLE_FORM, validBundleMetadata } from "./static-forms.ts";
import { WORKER_BUNDLE_FORM, validStoredWorkerManifest } from "./worker-bundle.ts";
import type { VerifiedAssetManifest } from "./assets.ts";
import type { R2AssetStorage } from "./r2.ts";

const OWNERS = "edge-bundle-owner-v1";
const RELEASES = "edge-bundle-release-v1";
const DIGEST = /^[a-f0-9]{64}$/;
const PAGE = 8;
type Owner = {
  organization: string;
  prefix: string;
  uid: string;
  form: string;
  generation: number;
  manifestSha256: string;
  fileSha256: string[];
};
type Release = Owner & { operationId: string; deleteGeneration: number };
export type BundleScope = Readonly<{ organization: string; prefix: string }>;

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Inconsistent bundle custody");
}
// Checksum is for storage damage, not a substitute for stopping the
// namespace or authenticating the authority that owns this Store.
type Saved<T> = { record: T; checksum: string };
function save<T>(record: T): Saved<T> {
  const bytes = sha256(new TextEncoder().encode(canonical(record)));
  return { record, checksum: Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("") };
}
function checked<T>(saved: Saved<T>): T {
  check(saved?.record && saved.checksum === save(saved.record).checksum);
  return saved.record;
}

function bundle(form: string) {
  return form === STATIC_ASSET_BUNDLE_FORM || form === WORKER_BUNDLE_FORM;
}
function digest(spec: Document): string {
  const artifact = spec.artifact;
  check(object(artifact) && typeof artifact.sha256 === "string" && DIGEST.test(artifact.sha256));
  return artifact.sha256;
}
function validateOwner(scope: BundleScope, uid: string, record: Owner) {
  check(
    identifier(uid) &&
      record.uid === uid &&
      record.organization === scope.organization &&
      record.prefix === scope.prefix &&
      bundle(record.form) &&
      Number.isSafeInteger(record.generation) &&
      record.generation > 0 &&
      typeof record.manifestSha256 === "string" &&
      DIGEST.test(record.manifestSha256) &&
      Array.isArray(record.fileSha256) &&
      record.fileSha256.length > 0 &&
      record.fileSha256.length <= 512 &&
      record.fileSha256.every(
        (value, i, files) =>
          typeof value === "string" &&
          DIGEST.test(value) &&
          (i === 0 || (files[i - 1] ?? "") < value),
      ),
  );
}

/** Opt-in for a dedicated organization namespace. Keep file identities even
 * if a later failed refresh clears observed. No storage RPC in this hook. */
export function withBundleReleases(form: Form, prefix: string): Form {
  if (!bundle(form.form)) return form;
  check(typeof prefix === "string" && prefix.length > 0);
  return {
    ...form,
    *finish(resource, operation, delivery) {
      if (form.finish) yield* form.finish(resource, operation, delivery);
      if (operation.status !== "succeeded") return;
      check(delivery?.result.status === "succeeded" && operation.effect === "complete");
      const { job } = delivery;
      const { uid } = resource;
      const scope = { organization: job.organization, prefix };
      check(
        identifier(job.organization) &&
          operation.id === job.operationId &&
          job.action === operation.action &&
          operation.resourceUid === uid &&
          job.resourceUid === uid &&
          job.form === form.form &&
          resource.form === job.form &&
          job.generation === resource.generation &&
          operation.generation === job.generation,
      );
      const saved = yield* get<Saved<Owner>>(OWNERS, uid);
      const previous = saved && checked(saved);
      if (previous) {
        validateOwner(scope, uid, previous);
        check(
          previous.form === form.form &&
            previous.generation < job.generation &&
            previous.manifestSha256 === digest(resource.spec),
        );
      }
      check(!(yield* get(RELEASES, uid)));
      if (job.action === "delete") {
        // A legacy or never-confirmed resource has no positive ownership
        // evidence. Its deletion does not authorize physical reclamation.
        if (!previous) return;
        check(
          resource.confirmed?.generation === previous.generation &&
            digest(resource.confirmed.spec) === previous.manifestSha256,
        );
        yield* put(
          RELEASES,
          uid,
          save({
            ...previous,
            operationId: operation.id,
            deleteGeneration: job.generation,
          } satisfies Release),
        );
        yield* remove(OWNERS, uid);
        return;
      }
      const observed = delivery.result.observation.observed;
      if (form.form === WORKER_BUNDLE_FORM) {
        check(validStoredWorkerManifest(observed));
        const { entrypoint: _entrypoint, ...fields } = observed;
        check(validBundleMetadata(resource.spec, fields, false));
      } else check(validBundleMetadata(resource.spec, observed, false));
      const manifest = observed as VerifiedAssetManifest;
      const record: Owner = {
        ...scope,
        uid,
        form: form.form,
        generation: job.generation,
        manifestSha256: manifest.manifestSha256,
        fileSha256: [...new Set(manifest.files.map((file) => file.sha256))].sort(),
      };
      validateOwner(scope, uid, record);
      if (previous)
        check(canonical({ ...previous, generation: job.generation }) === canonical(record));
      yield* put(OWNERS, uid, save(record));
    },
  };
}

function* inventory(scope: BundleScope) {
  check(!(yield* scan("outbox", "", null, 1)).length);
  const page = yield* scan<Saved<Release>>(RELEASES, "", null, PAGE);
  const released: Release[] = [];
  for (const { key, value: saved } of page) {
    const value = checked(saved);
    validateOwner(scope, key, value);
    check(
      identifier(value.operationId) &&
        Number.isSafeInteger(value.deleteGeneration) &&
        value.deleteGeneration > value.generation &&
        !(yield* get(OWNERS, key)) &&
        !(yield* get("resource", key)) &&
        !(yield* scan("reference", `${key}:`, null, 1)).length,
    );
    released.push(value);
  }
  const retained = new Set<string>();
  const active = new Map<string, { form: string; digest: string }>();
  let seen = 0;
  let after: string | null = null;
  for (;;) {
    const resources: { key: string; value: RecordState }[] = yield* scan<RecordState>(
      "resource",
      "",
      after,
      32,
    );
    for (const { key, value } of resources) {
      const r = value.resource;
      check(identifier(key) && r.uid === key && !["pending", "deleting"].includes(r.phase));
      seen++;
      if (!bundle(r.form)) continue;
      // Include unconfirmed and failed declarations as well as final state.
      retained.add(digest(r.spec));
      if (r.confirmed) retained.add(digest(r.confirmed.spec));
      active.set(key, { form: r.form, digest: digest(r.spec) });
    }
    if (resources.length < 32) break;
    after = resources.at(-1)?.key ?? null;
  }
  check((yield* count()) === seen);
  // Legacy resources without a journal still retain their declared digests.
  // The opposite mismatch signals an incomplete restore: refuse reclamation.
  after = null;
  for (;;) {
    const owners: { key: string; value: Saved<Owner> }[] = yield* scan<Saved<Owner>>(
      OWNERS,
      "",
      after,
      32,
    );
    for (const { key, value } of owners) {
      const record = checked(value);
      validateOwner(scope, key, record);
      const current = active.get(key);
      check(current && record.form === current.form && record.manifestSha256 === current.digest);
    }
    if (owners.length < 32) break;
    after = owners.at(-1)?.key ?? null;
  }
  return { released, retained: [...retained].sort() };
}

type Recovery = Awaited<ReturnType<R2AssetStorage["reclaimReleased"]>>;
export type OfflineReclamation = Recovery & { acknowledged: number };
export interface OfflineBundleOwner {
  management: Store;
  storage: Pick<R2AssetStorage, "reclaimReleased">;
  /** Trusted operator must exclude every reader, writer and other collector
   * for this dedicated prefix, including in-flight placements, until return. */
  withStoppedNamespace(
    scope: BundleScope,
    run: () => Promise<OfflineReclamation>,
  ): Promise<OfflineReclamation>;
}

/** One bounded page per pass. A lost acknowledgement leaves the exact
 * positive release and file set available for replay after restart. */
export async function reclaimStoppedBundles(
  scope: BundleScope,
  owner: OfflineBundleOwner,
): Promise<OfflineReclamation> {
  check(
    identifier(scope.organization) && typeof scope.prefix === "string" && scope.prefix.length > 0,
  );
  const frozen = Object.freeze({ organization: scope.organization, prefix: scope.prefix });
  const { management, storage } = owner;
  return owner.withStoppedNamespace(frozen, async () => {
    const snapshot = await management.transact(frozen.organization, () => inventory(frozen));
    if (!snapshot.released.length)
      return { acknowledged: 0, deletedManifests: 0, deletedBlobs: 0, sharedBlobs: 0 };
    const result = await storage.reclaimReleased({
      prefix: frozen.prefix,
      retained: snapshot.retained.slice(),
      released: snapshot.released.map(({ manifestSha256, fileSha256 }) => ({
        manifestSha256,
        fileSha256: fileSha256.slice(),
      })),
    });
    await management.transact(frozen.organization, function* () {
      check(canonical(yield* inventory(frozen)) === canonical(snapshot));
      for (const entry of snapshot.released) yield* remove(RELEASES, entry.uid);
    });
    return { ...result, acknowledged: snapshot.released.length };
  });
}
