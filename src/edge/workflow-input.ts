export type DataDocument = Record<string, unknown>;
export const MAX_DOCUMENT_BYTES = 1_048_576;

export function workflowError(name: string, message = name): Error {
  const error = new Error(message);
  Object.defineProperty(error, "name", {
    value: name,
    writable: false,
    enumerable: false,
    configurable: false,
  });
  return error;
}
export function scalarString(value: unknown): value is string {
  if (typeof value !== "string") return false;
  let count = 0;
  for (let i = 0; i < value.length; i++, count++) {
    const unit = value.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) return false;
  }
  return count >= 1 && count <= 256;
}
export function unicodeString(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const unit = value.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) return false;
  }
  return true;
}
export function exactInput(
  value: unknown,
  keys: readonly string[],
  required: readonly string[] = [],
): value is DataDocument {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  const own = Reflect.ownKeys(value);
  if (own.some((k) => typeof k !== "string" || !keys.includes(k))) return false;
  if (
    own.some((k) => {
      const descriptor = Object.getOwnPropertyDescriptor(value, k);
      return !descriptor || !("value" in descriptor) || !descriptor.enumerable;
    })
  )
    return false;
  return required.every((k) => Object.hasOwn(value, k));
}
export function positional(actual: number, expected: number): void {
  if (actual > expected) throw new TypeError("Too many arguments");
}

// Descriptor traversal avoids invoking getters or toJSON. JSON serialization is
// applied only to the detached tree; its sorted keys follow RFC 8785's UTF-16
// ordering and JSON.stringify supplies the required ECMAScript number encoding.
export function dataDocument(value: unknown, allowUndefined = false): DataDocument | undefined {
  if (value === undefined && allowUndefined) return undefined;
  const active = new Set<object>();
  function copy(node: unknown, root = false): unknown {
    if (typeof node === "string") {
      if (!unicodeString(node)) throw new TypeError("Unpaired surrogate");
      return node;
    }
    if (node === null || typeof node === "boolean") return node;
    if (typeof node === "number") {
      if (!Number.isFinite(node)) throw workflowError("invalid_params");
      return Object.is(node, -0) ? 0 : node;
    }
    if (typeof node !== "object") throw workflowError("invalid_params");
    if (active.has(node)) throw workflowError("invalid_params");
    const array = Array.isArray(node);
    const proto = Object.getPrototypeOf(node);
    if (
      (root && array) ||
      (!array && proto !== Object.prototype && proto !== null) ||
      (array && proto !== Array.prototype)
    )
      throw workflowError("invalid_params");
    active.add(node);
    let result: unknown;
    if (array) {
      const keys = Reflect.ownKeys(node);
      if (
        keys.some((k) => typeof k !== "string" || (k !== "length" && !/^(0|[1-9][0-9]*)$/.test(k)))
      )
        throw workflowError("invalid_params");
      const length = node.length;
      if (keys.length !== length + 1) throw workflowError("invalid_params");
      const out: unknown[] = [];
      for (let i = 0; i < length; i++) {
        const descriptor = Object.getOwnPropertyDescriptor(node, String(i));
        if (!descriptor || !("value" in descriptor) || !descriptor.enumerable)
          throw workflowError("invalid_params");
        out.push(copy(descriptor.value));
      }
      result = out;
    } else {
      const keys = Reflect.ownKeys(node);
      if (root && keys.length > 1024) throw workflowError("invalid_params");
      if (keys.some((k) => typeof k !== "string")) throw workflowError("invalid_params");
      const out = Object.create(null) as DataDocument;
      for (const key of keys as string[]) {
        if (!unicodeString(key)) throw new TypeError("Unpaired surrogate");
        const descriptor = Object.getOwnPropertyDescriptor(node, key);
        if (!descriptor || !("value" in descriptor) || !descriptor.enumerable)
          throw workflowError("invalid_params");
        out[key] = copy(descriptor.value);
      }
      result = out;
    }
    active.delete(node);
    return result;
  }
  const detached = copy(value, true) as DataDocument;
  function sorted(node: unknown): unknown {
    if (Array.isArray(node)) return node.map(sorted);
    if (node !== null && typeof node === "object") {
      const out = Object.create(null) as DataDocument;
      for (const key of Object.keys(node).sort()) out[key] = sorted((node as DataDocument)[key]);
      return out;
    }
    return node;
  }
  const encoded = JSON.stringify(sorted(detached));
  if (new TextEncoder().encode(encoded).length > MAX_DOCUMENT_BYTES)
    throw workflowError("document_too_large");
  return JSON.parse(encoded) as DataDocument;
}
export function documentBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}
