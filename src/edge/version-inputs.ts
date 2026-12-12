import { canonical, identifier, type Document } from "../core/json.ts";
import type { HostKeys, Sealed } from "../core/keys.ts";
import { invalidSpec } from "../core/problem.ts";
import { get, put, type Store } from "../storage/transaction.ts";
import { fetchIdentity, type FetchPlan } from "./fetch-plan.ts";

type Inputs = Readonly<Record<string, string>>;
const utf8 = new TextEncoder();
const bucket = "worker-version-private-v1";
const unavailable = () => new Error("Version input snapshot unavailable");

export function validateVersionInputs(spec: Document, inputs: Inputs): void {
  if (canonical(Object.keys(inputs).sort()) !== canonical(spec.requiredSensitiveVars ?? []))
    invalidSpec();
  let total = 0;
  for (const value of Object.values(inputs)) {
    if (
      typeof value !== "string" ||
      !value.isWellFormed() ||
      !value ||
      value.includes("\0") ||
      Array.from(value).length > 16_384
    )
      invalidSpec();
    total += utf8.encode(value).length;
    if (total > 65_536) invalidSpec();
  }
}

type Snapshot =
  | { state: "live"; fingerprint: string; comparison: string; sealed: Sealed }
  | { state: "retired" };
export interface VersionInputVault {
  seal(plan: FetchPlan, inputs: Inputs): Promise<void>;
  ready(plan: FetchPlan): Promise<boolean>;
  open(plan: FetchPlan, authorized: () => Promise<boolean>): Promise<Inputs>;
  retire(organization: string, versionUid: string): Promise<void>;
}

// Separate execution storage and keys. A snapshot is never part of the
// selector, the compiler input, the external script name or its metadata.
export function versionInputVault(store: Store, keys: HostKeys): VersionInputVault {
  const exact = (plan: FetchPlan) => {
    const copy = structuredClone(plan);
    if (!identifier(copy.organization) || !identifier(copy.versionUid)) throw unavailable();
    const identity = fetchIdentity(
      copy.organization,
      copy.versionUid,
      copy.spec,
      copy.manifestSha256,
    );
    if (
      identity.fingerprint !== copy.fingerprint ||
      identity.workerUid !== copy.workerUid ||
      identity.bundleUid !== copy.bundleUid
    )
      throw unavailable();
    return copy;
  };
  const compare = (plan: FetchPlan, values: Inputs) =>
    keys.digest("worker-input-snapshot.v1", [
      plan.organization,
      plan.versionUid,
      plan.fingerprint,
      values,
    ]);
  async function read(plan: FetchPlan): Promise<Inputs> {
    const { organization, versionUid, fingerprint } = plan;
    const row = await store.transact(organization, () => get<Snapshot>(bucket, versionUid));
    if (row?.state !== "live" || row.fingerprint !== fingerprint) throw unavailable();
    const values = await keys.open(organization, versionUid, row.sealed);
    validateVersionInputs(plan.spec, values);
    if ((await compare(plan, values)) !== row.comparison) throw unavailable();
    return Object.freeze(values);
  }
  return {
    async seal(input, values) {
      const plan = exact(input);
      const { organization, versionUid, fingerprint } = plan;
      const copy = structuredClone(values);
      validateVersionInputs(plan.spec, copy);
      const [sealed, comparison] = await Promise.all([
        keys.seal(organization, versionUid, copy),
        compare(plan, copy),
      ]);
      await store.transact(organization, function* () {
        const old = yield* get<Snapshot>(bucket, versionUid);
        if (
          old &&
          (old.state !== "live" || old.fingerprint !== fingerprint || old.comparison !== comparison)
        )
          throw unavailable();
        yield* put(bucket, versionUid, {
          state: "live",
          fingerprint,
          comparison,
          sealed,
        } satisfies Snapshot);
      });
    },
    async ready(plan) {
      try {
        await read(exact(plan));
        return true;
      } catch {
        return false;
      }
    },
    async open(plan, authorized) {
      try {
        const copy = exact(plan);
        if ((await authorized()) !== true) throw unavailable();
        const values = await read(copy);
        if ((await authorized()) !== true) throw unavailable();
        return values;
      } catch {
        throw unavailable();
      }
    },
    async retire(organization, versionUid) {
      if (!identifier(organization) || !identifier(versionUid)) throw unavailable();
      await store.transact(organization, () =>
        put(bucket, versionUid, { state: "retired" } satisfies Snapshot),
      );
    },
  };
}
