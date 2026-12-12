import { canonical, identifier, object, type Document } from "../core/json.ts";
import type { Form, Reference, Resource } from "../core/model.ts";
import { invalidSpec } from "../core/problem.ts";
import { MODULE_WORKER_FORM } from "./static-forms.ts";

export const ACTOR_NAMESPACE_FORM = "https://edge.forms.takoform.com/forms/ActorNamespace/1.0.0/";

const classNamePattern = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;
const forbiddenClassNames = new Set([
  "default",
  "__proto__",
  "eval",
  "arguments",
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "import",
  "in",
  "instanceof",
  "new",
  "null",
  "return",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "var",
  "void",
  "while",
  "with",
  "yield",
  "implements",
  "interface",
  "let",
  "package",
  "private",
  "protected",
  "public",
  "static",
]);

function exact(value: unknown, keys: readonly string[]): value is Document {
  return (
    object(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
    Reflect.ownKeys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

export function validActorClassName(value: unknown): value is string {
  return (
    typeof value === "string" && classNamePattern.test(value) && !forbiddenClassNames.has(value)
  );
}

export function validateActorNamespaceSpec(
  spec: Document,
  privateNames: readonly string[],
  prior: Document | null,
): { spec: Document; references: Reference[] } {
  if (
    privateNames.length ||
    !exact(spec, ["worker", "className"]) ||
    !exact(spec.worker, ["resourceUid"]) ||
    !identifier(spec.worker.resourceUid) ||
    !validActorClassName(spec.className)
  )
    return invalidSpec();
  const normalized: Document = {
    worker: { resourceUid: spec.worker.resourceUid },
    className: spec.className,
  };
  if (prior !== null && canonical(normalized) !== canonical(prior)) return invalidSpec();
  return {
    spec: normalized,
    references: [
      {
        uid: spec.worker.resourceUid,
        forms: [MODULE_WORKER_FORM],
        ready: (resource: Resource) => resource.confirmed !== null && resource.phase !== "deleting",
        busyWhenPending: true,
      },
    ],
  };
}

export function actorBindingReference(resourceUid: string): Reference {
  if (!identifier(resourceUid)) return invalidSpec();
  return { uid: resourceUid, forms: [ACTOR_NAMESPACE_FORM] };
}

export function actorNamespaceObservation(
  ready: boolean,
  activeActorCount: number,
  pendingAlarmCount: number,
  openSocketCount: number,
): { observed: Document; output: Document } {
  for (const count of [activeActorCount, pendingAlarmCount, openSocketCount]) {
    if (!Number.isSafeInteger(count) || count < 0) throw new TypeError("invalid actor count");
  }
  return { observed: { ready, activeActorCount, pendingAlarmCount, openSocketCount }, output: {} };
}

export function validActorNamespaceObservation(observed: unknown, output: unknown): boolean {
  return (
    exact(observed, ["ready", "activeActorCount", "pendingAlarmCount", "openSocketCount"]) &&
    typeof observed.ready === "boolean" &&
    [observed.activeActorCount, observed.pendingAlarmCount, observed.openSocketCount].every(
      (count) => Number.isSafeInteger(count) && (count as number) >= 0,
    ) &&
    exact(output, [])
  );
}

// Hidden until every data-plane and retirement requirement has conformance evidence.
export const actorNamespaceForm: Form = {
  form: ACTOR_NAMESPACE_FORM,
  update: true,
  privateInputs: false,
  interfaces: [],
  listed: false,
  failureCodes: [
    "dependency_conflict",
    "class_abi_mismatch",
    "retirement_failed",
    "cleanup_failed",
    "backend_unavailable",
  ],
  validate: validateActorNamespaceSpec,
};
