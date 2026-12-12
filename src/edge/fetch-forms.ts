import { canonical, object, type Document } from "../core/json.ts";
import type { Form, Resource } from "../core/model.ts";
import { sqliteForms } from "../sqlite/forms.ts";
import { EDGE_KV_NAMESPACE_FORM, storageForms } from "./storage-forms.ts";
import { withServiceRequirements, withWorkerRequirement } from "./attachments.ts";
import { actorNamespaceForm } from "./actor-form.ts";
import { containerForm } from "./container-form.ts";
import { QUEUE_CONSUMER_FORM, queueForms } from "./queue-forms.ts";
import { durableWorkflowForm } from "./workflow-forms.ts";
import { workerCronTriggerForm } from "./cron-runtime.ts";
import { withVersionProof, proveVersionClass } from "./version-exports.ts";
import { workerCustomDomainForm } from "./custom-domain.ts";
import { staticCatalog } from "./slots.ts";
import { WORKER_DEPLOYMENT_FORM, WORKER_VERSION_FORM } from "./static-forms.ts";
import { workerBundleForm } from "./worker-bundle.ts";
import { validateFetchWorkerVersion, type BindingProfile } from "./version-spec.ts";
export { validateFetchWorkerVersion } from "./version-spec.ts";
function closed(value: unknown, fields: readonly string[]): boolean {
  return (
    object(value) &&
    Object.keys(value).length === fields.length &&
    fields.every((key) => Object.hasOwn(value, key))
  );
}
function requiredStaticForm(url: string): Form {
  const found = staticCatalog.find((form) => form.form === url);
  if (!found) throw new Error("Static edge catalog incomplete");
  return found;
}
const staticVersion = requiredStaticForm(WORKER_VERSION_FORM);
const staticDeployment = requiredStaticForm(WORKER_DEPLOYMENT_FORM);

function validateVersion(
  spec: Document,
  names: readonly string[],
  prior: Document | null,
  profile: BindingProfile = {},
) {
  return Object.hasOwn(spec, "bundle")
    ? validateFetchWorkerVersion(spec, names, prior, profile)
    : staticVersion.validate(spec, names, prior);
}

function readyFetchVersion(
  resource: Resource,
  workerUid: string,
  profile: BindingProfile,
): boolean {
  if (
    resource.form !== WORKER_VERSION_FORM ||
    resource.phase !== "idle" ||
    resource.confirmed?.generation !== resource.generation ||
    resource.observedAt === null ||
    !closed(resource.output, []) ||
    !closed(resource.observed, ["ready", "resolvedBindings", "bundleVerified"]) ||
    resource.observed.ready !== true ||
    resource.observed.resolvedBindings !== true ||
    resource.observed.bundleVerified !== true
  )
    return false;
  try {
    const normalized = validateFetchWorkerVersion(resource.spec, [], null, profile).spec;
    return (
      (normalized.worker as { resourceUid: string }).resourceUid === workerUid &&
      canonical(normalized) === canonical(resource.spec) &&
      canonical(normalized) === canonical(resource.confirmed.spec)
    );
  } catch {
    return false;
  }
}

function validateDeployment(
  spec: Document,
  names: readonly string[],
  prior: Document | null,
  profile: BindingProfile = {},
) {
  const result = staticDeployment.validate(spec, names, prior);
  const worker = (result.spec.worker as { resourceUid: string }).resourceUid;
  return {
    spec: result.spec,
    references: result.references.map((reference) => {
      if (reference.forms?.[0] !== WORKER_VERSION_FORM) return reference;
      const staticReady = reference.ready;
      return {
        ...reference,
        ready: (resource: Resource) =>
          (staticReady?.(resource) ?? false) || readyFetchVersion(resource, worker, profile),
      };
    }),
  };
}

// Enrollment in a local test Host is explicit. The release catalog stays
// hidden until all handlers, exports, and placement guarantees are available.
function catalog(profile: BindingProfile): Form[] {
  return [
    ...staticCatalog.map((form): Form => {
      if (form.form === WORKER_VERSION_FORM)
        return withServiceRequirements(
          withVersionProof({
            ...form,
            listed: false,
            validate: (spec, names, prior) => validateVersion(spec, names, prior, profile),
          }),
        );
      if (form.form === WORKER_DEPLOYMENT_FORM)
        return {
          ...form,
          listed: false,
          validate: (spec, names, prior) => validateDeployment(spec, names, prior, profile),
        };
      return { ...form, listed: false };
    }),
    { ...workerBundleForm, listed: false },
    ...sqliteForms.map((form) => ({ ...form, listed: false })),
    ...storageForms.filter((form) =>
      form.form === EDGE_KV_NAMESPACE_FORM ? profile.kv : profile.bucket,
    ),
  ];
}

export const fetchCatalog = catalog({});
export const fetchKvCatalog = catalog({ kv: true });
export const fetchStorageCatalog = catalog({ kv: true, bucket: true });
export const fetchDomainCatalog = [
  ...fetchStorageCatalog,
  withWorkerRequirement(workerCustomDomainForm, "http"),
];

const applicationForms: Form[] = [
  withWorkerRequirement(workerCustomDomainForm, "http"),
  ...queueForms.map((form) =>
    form.form === QUEUE_CONSUMER_FORM ? withWorkerRequirement(form, "queue") : form,
  ),
  withWorkerRequirement(workerCronTriggerForm, "scheduled"),
  withWorkerRequirement(actorNamespaceForm, "actor", proveVersionClass),
  withWorkerRequirement(durableWorkflowForm, "workflow", proveVersionClass),
];

export const applicationCatalog: Form[] = [
  ...catalog({ kv: true, bucket: true, application: true }),
  ...applicationForms,
];
export const edgeCatalog: Form[] = [
  ...catalog({ kv: true, bucket: true, application: true, container: true }),
  ...applicationForms,
  containerForm,
];
