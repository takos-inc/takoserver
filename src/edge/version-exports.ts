import { canonical, object, type Document } from "../core/json.ts";
import type { Form } from "../core/model.ts";
import { resource } from "../core/records.ts";
import { get, put, remove } from "../storage/transaction.ts";
import { validActorClassName } from "./actor-form.ts";
import { validWorkflowClassName } from "./workflow-forms.ts";
import type { ProveClass } from "./attachments.ts";
import { fetchIdentity, type FetchIdentity } from "./fetch-plan.ts";
import { WORKER_VERSION_FORM } from "./static-forms.ts";

// A trusted compiler certifies callable own handlers and prototype methods
// against one exact executable. The public WorkerVersion cannot assert this.
export type VersionExports = Readonly<{
  fingerprint: string;
  implementationSha256: string;
  closureSha256: string;
  handlers: readonly string[];
  actorClasses: readonly string[];
  workflowClasses: readonly string[];
}>;
export type Preparation = boolean | VersionExports;
export type Approval = { identity: FetchIdentity; exports?: VersionExports };
const digest = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const PROOFS = "worker-version-exports";
function names(value: unknown, accept: (item: unknown) => boolean): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= 512 &&
    new Set(value).size === value.length &&
    Array.from(value).every(accept)
  );
}

export function approval(identity: FetchIdentity, spec: Document, input: unknown): Approval | null {
  if (input === true) {
    // The previous fetch-only port attests exactly that profile and cannot
    // authorize new exports or new binding kinds.
    if (
      !Array.isArray(spec.handlers) ||
      spec.handlers.length !== 1 ||
      spec.handlers[0] !== "fetch" ||
      spec.assets ||
      (Array.isArray(spec.requiredSensitiveVars) && spec.requiredSensitiveVars.length !== 0) ||
      [
        "queueProducerBindings",
        "actorBindings",
        "serviceBindings",
        "workflowBindings",
        "containerBindings",
      ].some((key) => Array.isArray(spec[key]) && spec[key].length)
    )
      return null;
    return { identity };
  }
  if (
    !object(input) ||
    Object.keys(input).length !== 6 ||
    ![
      "fingerprint",
      "implementationSha256",
      "closureSha256",
      "handlers",
      "actorClasses",
      "workflowClasses",
    ].every((key) => Object.hasOwn(input, key)) ||
    input.fingerprint !== identity.fingerprint ||
    !digest(input.implementationSha256) ||
    !digest(input.closureSha256) ||
    !names(
      input.handlers,
      (x) => typeof x === "string" && ["fetch", "scheduled", "queue"].includes(x),
    ) ||
    canonical([...input.handlers].sort()) !== canonical(spec.handlers) ||
    !names(input.actorClasses, validActorClassName) ||
    !names(input.workflowClasses, validWorkflowClassName)
  )
    return null;
  return {
    identity,
    exports: {
      fingerprint: identity.fingerprint,
      implementationSha256: input.implementationSha256 as string,
      closureSha256: input.closureSha256 as string,
      handlers: [...input.handlers].sort(),
      actorClasses: [...input.actorClasses].sort(),
      workflowClasses: [...input.workflowClasses].sort(),
    },
  };
}

export const proveVersionClass: ProveClass = function* (version, kind, className) {
  const proof = yield* get<VersionExports>(PROOFS, version.uid);
  if (!proof) return false;
  return (kind === "actor" ? proof.actorClasses : proof.workflowClasses).includes(className);
};

export function withVersionProof(form: Form): Form {
  if (form.form !== WORKER_VERSION_FORM) throw new TypeError("Expected WorkerVersion");
  return {
    ...form,
    *finish(r, op, delivery) {
      if (form.finish) yield* form.finish(r, op, delivery);
      if (op.status !== "succeeded") return;
      if (op.action === "delete") {
        yield* remove(PROOFS, r.uid);
        return;
      }
      if (!object(r.spec.bundle)) return;
      const prior = yield* get<VersionExports>(PROOFS, r.uid);
      if (!delivery || delivery.result.status !== "succeeded")
        throw new Error("Missing Version delivery");
      const { job, result } = delivery;
      const bundle = (yield* resource(r.spec.bundle.resourceUid as string)).resource;
      const artifact = bundle.spec.artifact;
      if (!object(artifact) || typeof artifact.sha256 !== "string")
        throw new Error("Missing immutable bundle");
      const identity = fetchIdentity(job.organization, r.uid, r.spec, artifact.sha256);
      const sealed = approval(identity, r.spec, result.receipt ?? true);
      if (!sealed || (prior && (!sealed.exports || canonical(prior) !== canonical(sealed.exports))))
        throw new Error("Unverified Version exports");
      if (sealed.exports) yield* put(PROOFS, r.uid, sealed.exports);
    },
  };
}
