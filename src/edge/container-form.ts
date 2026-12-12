import { identifier, object, type Document } from "../core/json.ts";
import type { Form, Reference } from "../core/model.ts";
import { invalidSpec } from "../core/problem.ts";

export const CONTAINER_FORM = "https://edge.forms.takoform.com/forms/Container/1.0.0/";
const digest = /^sha256:[0-9a-f]{64}$/;
const revision = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const envName = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const secretName = /^[A-Z][A-Z0-9_]{0,63}$/;
const reserved = /^(?:CLOUDFLARE_|TAKOFORM_)/;
const repoSegment = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/;
const tag = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const rawPathSegment = /^(?:[A-Za-z0-9._~!$&'()*+,;=:@-]|%[0-9A-Fa-f]{2})+$/;
const decoder = new TextDecoder("utf-8", { fatal: true });

export type ContainerSpec = {
  image: string;
  httpPort: number;
  healthPath: string;
  workloadRevision: string;
  environment: Record<string, string>;
  requiredSensitiveVars: string[];
  outboundInternet: boolean;
};

function plain(value: unknown): value is Document {
  return object(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
}
function closed(
  value: unknown,
  keys: readonly string[],
  required: readonly string[] = [],
): value is Document {
  return (
    plain(value) &&
    Reflect.ownKeys(value).every((key) => typeof key === "string" && keys.includes(key)) &&
    required.every((key) => Object.hasOwn(value, key))
  );
}
function scalar(value: unknown, min: number, max: number): value is string {
  return (
    typeof value === "string" &&
    value.isWellFormed() &&
    [...value].length >= min &&
    [...value].length <= max
  );
}
function validRegistry(value: string): boolean {
  const [host, port, ...extra] = value.split(":");
  if (extra.length || !host) return false;
  if (port !== undefined && (!/^[1-9][0-9]*$/.test(port) || Number(port) > 65535)) return false;
  if (host === "localhost") return true;
  const labels = host.split(".");
  return (
    labels.length >= 2 &&
    labels.every((label) => label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label))
  );
}
export function validContainerImage(value: unknown): value is string {
  if (!scalar(value, 1, 512)) return false;
  const split = value.lastIndexOf("@sha256:");
  if (split < 0 || !digest.test(value.slice(split + 1))) return false;
  const prefix = value.slice(0, split);
  const slash = prefix.indexOf("/");
  if (slash < 1 || !validRegistry(prefix.slice(0, slash))) return false;
  const path = prefix.slice(slash + 1);
  const colon = path.lastIndexOf(":");
  const repository = colon >= 0 ? path.slice(0, colon) : path;
  if (colon >= 0 && !tag.test(path.slice(colon + 1))) return false;
  return repository.split("/").every((segment) => repoSegment.test(segment));
}

export function validContainerHealthPath(value: unknown): value is string {
  if (!scalar(value, 1, 2048) || !value.startsWith("/")) return false;
  if (value === "/") return true;
  return value
    .slice(1)
    .split("/")
    .every((part) => {
      if (!rawPathSegment.test(part)) return false;
      try {
        const bytes: number[] = [];
        for (let i = 0; i < part.length; i++) {
          if (part[i] === "%") {
            bytes.push(Number.parseInt(part.slice(i + 1, i + 3), 16));
            i += 2;
          } else bytes.push(part.charCodeAt(i));
        }
        const decoded = decoder.decode(Uint8Array.from(bytes));
        return (
          decoded !== "." &&
          decoded !== ".." &&
          [...decoded].every((char) => {
            const code = char.charCodeAt(0);
            return char !== "/" && char !== "\\" && code > 31 && code !== 127;
          })
        );
      } catch {
        return false;
      }
    });
}

export function normalizeContainerSpec(value: unknown): ContainerSpec {
  const fields = [
    "image",
    "httpPort",
    "healthPath",
    "workloadRevision",
    "environment",
    "requiredSensitiveVars",
    "outboundInternet",
  ];
  if (
    !closed(value, fields, fields.slice(0, 4)) ||
    !validContainerImage(value.image) ||
    !Number.isInteger(value.httpPort) ||
    (value.httpPort as number) < 1 ||
    (value.httpPort as number) > 65535 ||
    !validContainerHealthPath(value.healthPath) ||
    !scalar(value.workloadRevision, 1, 128) ||
    !revision.test(value.workloadRevision) ||
    (value.outboundInternet !== undefined && typeof value.outboundInternet !== "boolean")
  )
    return invalidSpec();
  const environment = value.environment ?? {};
  if (!plain(environment) || Object.keys(environment).length > 64) return invalidSpec();
  for (const [name, entry] of Object.entries(environment)) {
    if (
      !envName.test(name) ||
      reserved.test(name) ||
      !scalar(entry, 0, 4096) ||
      entry.includes("\0")
    )
      return invalidSpec();
  }
  const names = value.requiredSensitiveVars ?? [];
  if (!Array.isArray(names) || names.length > 64) return invalidSpec();
  const seen = new Set<string>();
  for (const name of names) {
    if (
      typeof name !== "string" ||
      !secretName.test(name) ||
      reserved.test(name) ||
      Object.hasOwn(environment, name) ||
      seen.has(name)
    )
      return invalidSpec();
    seen.add(name);
  }
  return {
    image: value.image,
    httpPort: value.httpPort as number,
    healthPath: value.healthPath,
    workloadRevision: value.workloadRevision,
    environment: Object.fromEntries(
      Object.entries(environment).sort(([a], [b]) => a.localeCompare(b)),
    ) as Record<string, string>,
    requiredSensitiveVars: [...seen].sort(),
    outboundInternet: value.outboundInternet ?? false,
  };
}

export function validContainerPrivateNames(
  spec: ContainerSpec,
  names: readonly string[],
  prior: ContainerSpec | null,
  supplied: boolean,
): boolean {
  const provided = new Set(names);
  if (provided.size !== names.length || names.some((name) => !secretName.test(name))) return false;
  if (supplied || prior === null)
    return (
      provided.size === spec.requiredSensitiveVars.length &&
      spec.requiredSensitiveVars.every((name) => provided.has(name))
    );
  const old = new Set(prior.requiredSensitiveVars);
  return (
    provided.size === old.size &&
    [...old].every((name) => provided.has(name)) &&
    spec.requiredSensitiveVars.every((name) => old.has(name))
  );
}
export function validateContainerPrivateValues(
  _spec: Document,
  values: Readonly<Record<string, string>>,
): void {
  let bytes = 0;
  for (const value of Object.values(values)) {
    if (!scalar(value, 1, 16_384) || value.includes("\0")) invalidSpec();
    bytes += new TextEncoder().encode(value).length;
    if (bytes > 65_536) invalidSpec();
  }
}

export function validateContainerSpec(
  spec: Document,
  privateNames: readonly string[],
  prior: Document | null,
  privateInputsPresent = false,
): { spec: Document; references: Reference[]; retainedPrivateNames?: readonly string[] } {
  const normalized = normalizeContainerSpec(spec);
  const old = prior === null ? null : normalizeContainerSpec(prior);
  if (!validContainerPrivateNames(normalized, privateNames, old, privateInputsPresent))
    return invalidSpec();
  return {
    spec: normalized,
    references: [],
    ...(old !== null && !privateInputsPresent
      ? { retainedPrivateNames: normalized.requiredSensitiveVars }
      : {}),
  };
}

export function validContainerObservation(observed: unknown, output: unknown): boolean {
  if (
    !closed(output, []) ||
    !closed(observed, ["ready", "servingGeneration", "imageDigest"], ["ready"]) ||
    typeof observed.ready !== "boolean"
  )
    return false;
  const serving = Object.hasOwn(observed, "servingGeneration");
  if (serving !== Object.hasOwn(observed, "imageDigest")) return false;
  return (
    !serving ||
    (Number.isSafeInteger(observed.servingGeneration) &&
      (observed.servingGeneration as number) >= 1 &&
      typeof observed.imageDigest === "string" &&
      digest.test(observed.imageDigest))
  );
}

export function containerBindingReference(resourceUid: string): Reference {
  if (!identifier(resourceUid)) return invalidSpec();
  return {
    uid: resourceUid,
    forms: [CONTAINER_FORM],
    ready: (resource) => resource.confirmed !== null && resource.phase !== "deleting",
  };
}

// Listing requires real OCI, network, streaming, metering, and retirement proof.
export const containerForm: Form = {
  form: CONTAINER_FORM,
  update: true,
  privateInputs: true,
  interfaces: [],
  listed: false,
  failureCodes: [
    "dependency_conflict",
    "image_unavailable",
    "image_invalid",
    "image_too_large",
    "secret_unavailable",
    "startup_failed",
    "health_failed",
    "cleanup_failed",
  ],
  retainFailedReferences: true,
  acceptsFailureObservation: (_job, _failure, observation) =>
    validContainerObservation(observation.observed, observation.output),
  validatePrivateInputs: validateContainerPrivateValues,
  validate: validateContainerSpec,
};
