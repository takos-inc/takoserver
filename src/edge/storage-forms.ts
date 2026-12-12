import { canonical, identifier, object, type Document } from "../core/json.ts";
import type { Form, Reference } from "../core/model.ts";
import { invalidSpec } from "../core/problem.ts";

export const EDGE_KV_NAMESPACE_FORM =
  "https://edge.forms.takoform.com/forms/EdgeKVNamespace/1.0.0/";
export const OBJECT_BUCKET_FORM = "https://edge.forms.takoform.com/forms/ObjectBucket/1.0.0/";

const edgeKvObservedKeys = [
  "namespaceExists",
  "maxKeyBytes",
  "maxValueBytes",
  "maxMetadataBytes",
  "consistency",
] as const;
const objectBucketObservedKeys = [
  "bucketExists",
  "maxKeyBytes",
  "maxObjectBytes",
  "maxSinglePutBytes",
  "maxMultipartParts",
  "consistency",
] as const;

function closed(value: unknown, keys: readonly string[]): value is Document {
  return (
    object(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

function validateEmptySpec(
  spec: Document,
  privateNames: readonly string[],
  prior: Document | null,
): { spec: Document; references: Reference[] } {
  if (privateNames.length || !closed(spec, [])) return invalidSpec();
  const normalized = {};
  if (prior !== null && (!closed(prior, []) || canonical(normalized) !== canonical(prior)))
    return invalidSpec();
  return { spec: normalized, references: [] };
}

/** Exact EdgeKVNamespace 1.0.0 observed state and empty output shape. */
export function edgeKvNamespaceObservation(namespaceExists: boolean): {
  observed: Document;
  output: Document;
} {
  return {
    observed: {
      namespaceExists,
      maxKeyBytes: 467,
      maxValueBytes: 26_214_400,
      maxMetadataBytes: 1024,
      consistency: "eventual",
    },
    output: {},
  };
}

/** Exact ObjectBucket 1.0.0 observed state and empty output shape. */
export function objectBucketObservation(bucketExists: boolean): {
  observed: Document;
  output: Document;
} {
  return {
    observed: {
      bucketExists,
      maxKeyBytes: 979,
      maxObjectBytes: 5_368_709_120,
      maxSinglePutBytes: 314_572_800,
      maxMultipartParts: 10_000,
      consistency: "strong-read-after-write",
    },
    output: {},
  };
}

/** Validate a complete EdgeKVNamespace observation without accepting extensions. */
export function validEdgeKvNamespaceObservation(observed: unknown, output: unknown): boolean {
  return (
    closed(observed, edgeKvObservedKeys) &&
    typeof observed.namespaceExists === "boolean" &&
    observed.maxKeyBytes === 467 &&
    observed.maxValueBytes === 26_214_400 &&
    observed.maxMetadataBytes === 1024 &&
    observed.consistency === "eventual" &&
    closed(output, [])
  );
}

/** Validate a complete ObjectBucket observation without accepting extensions. */
export function validObjectBucketObservation(observed: unknown, output: unknown): boolean {
  return (
    closed(observed, objectBucketObservedKeys) &&
    typeof observed.bucketExists === "boolean" &&
    observed.maxKeyBytes === 979 &&
    observed.maxObjectBytes === 5_368_709_120 &&
    observed.maxSinglePutBytes === 314_572_800 &&
    observed.maxMultipartParts === 10_000 &&
    observed.consistency === "strong-read-after-write" &&
    closed(output, [])
  );
}

/** Binding references are exact-Form references; this grants no runtime authority itself. */
export function edgeKvBindingReference(resourceUid: string): Reference {
  if (!identifier(resourceUid)) return invalidSpec();
  return { uid: resourceUid, forms: [EDGE_KV_NAMESPACE_FORM] };
}

/** Binding references are exact-Form references; this grants no runtime authority itself. */
export function objectBucketBindingReference(resourceUid: string): Reference {
  if (!identifier(resourceUid)) return invalidSpec();
  return { uid: resourceUid, forms: [OBJECT_BUCKET_FORM] };
}

/** These v1 Forms remain hidden until their complete resource and binding lifecycles conform. */
export const storageForms: Form[] = [
  {
    form: EDGE_KV_NAMESPACE_FORM,
    failureCodes: ["backend_unavailable"],
    acceptsFailureObservation: (job, failure, o) =>
      job.action === "update" &&
      failure.effect === "none" &&
      failure.code === "backend_unavailable" &&
      validEdgeKvNamespaceObservation(o.observed, o.output) &&
      o.observed.namespaceExists === false,
    update: true,
    privateInputs: false,
    interfaces: [],
    listed: false,
    validate: validateEmptySpec,
  },
  {
    form: OBJECT_BUCKET_FORM,
    failureCodes: [
      "dependency_conflict",
      "retirement_failed",
      "backend_unavailable",
      "cleanup_failed",
    ],
    acceptsFailureObservation: (job, failure, o) =>
      job.action === "update" &&
      failure.effect === "none" &&
      failure.code === "backend_unavailable" &&
      validObjectBucketObservation(o.observed, o.output) &&
      o.observed.bucketExists === false,
    update: true,
    privateInputs: false,
    interfaces: [],
    listed: false,
    validate: validateEmptySpec,
  },
];
