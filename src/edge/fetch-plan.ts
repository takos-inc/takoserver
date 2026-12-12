import { sha256 } from "@noble/hashes/sha2.js";
import { canonical, type Document } from "../core/json.ts";
import { validateFetchWorkerVersion } from "./version-spec.ts";

export type FetchIdentity = Readonly<{
  organization: string;
  workerUid: string;
  versionUid: string;
  bundleUid: string;
  manifestSha256: string;
  fingerprint: string;
}>;
export type FetchPlan = FetchIdentity & { readonly spec: Document };
export function fetchIdentity(
  organization: string,
  versionUid: string,
  spec: Document,
  manifestSha256: string,
): FetchIdentity {
  const validated = validateFetchWorkerVersion(
    spec,
    (spec.requiredSensitiveVars ?? []) as string[],
    null,
    {
      sensitive: true,
      kv: true,
      bucket: true,
      application: true,
      container: true,
    },
  );
  if (canonical(validated.spec) !== canonical(spec)) throw new Error("Unnormalized fetch version");
  const workerUid = (spec.worker as Document).resourceUid as string;
  const bundleUid = (spec.bundle as Document).resourceUid as string;
  const descriptor = { organization, workerUid, versionUid, bundleUid, manifestSha256 };
  const bytes = new TextEncoder().encode(canonical(["takoserver.fetch.v1", descriptor, spec]));
  const fingerprint = Array.from(sha256(bytes), (v) => v.toString(16).padStart(2, "0")).join("");
  return { ...descriptor, fingerprint };
}
