import { sha256 } from "@noble/hashes/sha2.js";

export interface ActorStub {
  fetch(request: Request): Promise<Response>;
  fetch(url: string, init?: RequestInit): Promise<Response>;
}
export interface ActorNamespaceBinding {
  idFromName(name: string): string;
  newUniqueId(): string;
  get(id: string): ActorStub;
}
export type ActorBindingOptions = {
  namespaceUid: string;
  // Trusted Host port: rechecks epoch, authority and active Deployment at invocation.
  dispatch: (actorId: string, request: Request) => Promise<Response>;
};

function fail(name: string): never {
  throw Object.assign(new Error(name), { name });
}
function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
function validName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.isWellFormed() &&
    value.length > 0 &&
    Array.from(value).length <= 2048
  );
}
function validId(value: unknown): value is string {
  return (
    typeof value === "string" && value.isWellFormed() && value.length > 0 && value.length <= 256
  );
}
function requestOf(input: Request | string, init?: RequestInit): Request {
  if (input instanceof Request) {
    if (init !== undefined) throw new TypeError("unexpected RequestInit");
    return input;
  }
  if (typeof input !== "string") throw new TypeError("invalid Actor fetch input");
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new TypeError("Actor fetch requires an absolute URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new TypeError("Actor fetch requires HTTP(S)");
  return new Request(input, init);
}

export function createActorNamespaceBinding(options: ActorBindingOptions): ActorNamespaceBinding {
  if (!validId(options.namespaceUid) || typeof options.dispatch !== "function")
    throw new TypeError("invalid Actor binding options");
  const scope = new TextEncoder().encode(`takoserver.actor-name.v1\0${options.namespaceUid}\0`);
  return Object.freeze({
    idFromName(name: string): string {
      if (!validName(name)) return fail("invalid_name");
      const nameBytes = new TextEncoder().encode(name);
      const input = new Uint8Array(scope.length + nameBytes.length);
      input.set(scope);
      input.set(nameBytes, scope.length);
      return `n_${hex(sha256(input))}`;
    },
    newUniqueId(): string {
      return `u_${crypto.randomUUID()}`;
    },
    get(id: string): ActorStub {
      if (!validId(id)) throw new TypeError("invalid Actor ID");
      return Object.freeze({
        async fetch(input: Request | string, init?: RequestInit): Promise<Response> {
          const request = requestOf(input, init);
          if (request.signal.aborted) return fail("request_aborted");
          try {
            return await options.dispatch(id, request);
          } catch (error) {
            if (request.signal.aborted) return fail("request_aborted");
            throw error;
          }
        },
      });
    },
  });
}
