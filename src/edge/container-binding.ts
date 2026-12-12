import { identifier } from "../core/json.ts";

export type ContainerErrorCode =
  | "invalid_request"
  | "backend_unavailable"
  | "request_aborted"
  | "request_too_large"
  | "response_aborted"
  | "response_too_large";
export class ContainerError extends Error {
  readonly code: ContainerErrorCode;
  constructor(code: ContainerErrorCode) {
    super(code);
    this.name = "ContainerError";
    this.code = code;
  }
}
export interface ContainerBinding {
  fetch(request: Request): Promise<Response>;
}
export type ContainerSelection = Readonly<{
  uid: string;
  generation: number;
  executableDigest: string;
  /** Revocation and route retirement must abort all native I/O, not just JavaScript promises. */
  revoked: AbortSignal;
}>;
export type ContainerExchange = Readonly<{
  /** Final response head, with a streaming body; the native port never follows redirects or retries. */
  response: Response;
  /** Resolves only when native upload has physically stopped. */
  uploadDone: Promise<void>;
  /** Cancels caller upload and awaits physical native upload stop. */
  cancelUpload: () => Promise<void>;
  /** Cancels response and all native I/O; resolves only after physical stop. */
  abortAndWait: () => Promise<void>;
}>;
export type ContainerBindingOptions = {
  containerUid: string;
  workerVersionUid: string;
  /** Rechecks exact pair authority and active Deployment. Denial must never disclose target existence. */
  authorize: (workerVersionUid: string, containerUid: string) => Promise<boolean>;
  /** Serializes selection with switch and pins a healthy serving generation. */
  select: (containerUid: string) => Promise<ContainerSelection | null>;
  /** Trusted private HTTP port: enforces native framing, all I/O fencing, and running/transfer metering. */
  dispatch: (
    selection: ContainerSelection,
    request: Request,
    signal: AbortSignal,
    framing: { requestLength: number | null },
  ) => Promise<ContainerExchange>;
};
const MAX_BODY = 104_857_600;
const MAX_HEADERS = 16_384;
const MAX_HEADER_ENTRIES = 64;
const methods = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
const hop = [
  "host",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];
const token = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

function fail(code: ContainerErrorCode): never {
  throw new ContainerError(code);
}
function headerEntries(headers: Headers): [string, string][] {
  const entries = [...headers.entries()].filter(([name]) => name.toLowerCase() !== "set-cookie");
  for (const cookie of headers.getSetCookie()) entries.push(["set-cookie", cookie]);
  return entries;
}
function checkedHeaders(
  headers: Headers,
  request: boolean,
): { headers: Headers; length: number | null } {
  const entries = headerEntries(headers);
  if (entries.length > MAX_HEADER_ENTRIES)
    fail(request ? "invalid_request" : "backend_unavailable");
  let bytes = 0;
  for (const [name, value] of entries) {
    if (!token.test(name) || !/^[\t\x20-\x7e\x80-\xff]*$/.test(value))
      fail(request ? "invalid_request" : "backend_unavailable");
    bytes += name.length + value.length + 4;
  }
  if (bytes > MAX_HEADERS) fail(request ? "invalid_request" : "backend_unavailable");
  const lengthRaw = headers.get("content-length");
  let length: number | null = null;
  if (lengthRaw !== null) {
    if (!/^(?:0|[1-9][0-9]*)$/.test(lengthRaw) || !Number.isSafeInteger(Number(lengthRaw)))
      fail(request ? "invalid_request" : "backend_unavailable");
    length = Number(lengthRaw);
  }
  const nominated = (headers.get("connection") ?? "")
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  if (request && nominated.includes("content-length")) fail("invalid_request");
  const projected = new Headers(headers);
  for (const name of [...hop, ...nominated, "content-length"]) projected.delete(name);
  return { headers: projected, length };
}
function checkedRequest(request: Request): { request: Request; knownLength: number | null } {
  if (!(request instanceof Request) || request.bodyUsed) fail("invalid_request");
  if (request.signal.aborted) fail("request_aborted");
  const raw = request.url;
  if (
    raw.includes("\\") ||
    [...raw].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
  )
    fail("invalid_request");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return fail("invalid_request");
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username ||
    url.password ||
    url.hash ||
    url.pathname.length + url.search.length > 8192 ||
    !methods.has(request.method)
  )
    fail("invalid_request");
  if (/%(?:5c|0[0-9a-f]|1[0-9a-f]|7f)/i.test(url.pathname + url.search)) fail("invalid_request");
  if (request.headers.has("upgrade")) fail("invalid_request");
  if ((request.method === "GET" || request.method === "HEAD") && request.body !== null)
    fail("invalid_request");
  const { headers, length } = checkedHeaders(request.headers, true);
  if (length !== null && length > MAX_BODY) fail("request_too_large");
  if (length !== null && request.body === null && length !== 0) fail("invalid_request");
  // Authority is deliberately not used for routing; the native port receives only this path/query.
  const init: RequestInit & { duplex?: "half" } = {
    method: request.method,
    headers,
    body: request.body,
    ...(request.body ? { duplex: "half" as const } : {}),
    signal: request.signal,
    redirect: "manual",
  };
  return {
    request: new Request(`http://container.invalid${url.pathname}${url.search}`, init),
    knownLength: length,
  };
}
function boundedBody(
  source: ReadableStream<Uint8Array>,
  known: number | null,
  side: "request" | "response",
  check: () => Promise<void>,
  onEnd: () => Promise<void>,
  onCancel: () => Promise<void>,
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  let count = 0;
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          await check();
          const part = await reader.read();
          if (part.done) {
            if (known !== null && count !== known)
              fail(side === "request" ? "request_aborted" : "response_aborted");
            await onEnd();
            controller.close();
            return;
          }
          if (!(part.value instanceof Uint8Array))
            fail(side === "request" ? "request_aborted" : "response_aborted");
          count += part.value.byteLength;
          if (count > MAX_BODY)
            fail(side === "request" ? "request_too_large" : "response_too_large");
          if (known !== null && count > known)
            fail(side === "request" ? "request_aborted" : "response_aborted");
          controller.enqueue(part.value);
        } catch (error) {
          await reader.cancel().catch(() => undefined);
          await onCancel().catch(() => undefined);
          controller.error(
            error instanceof ContainerError
              ? error
              : new ContainerError(side === "request" ? "request_aborted" : "response_aborted"),
          );
        }
      },
      async cancel() {
        await reader.cancel().catch(() => undefined);
        await onCancel();
      },
    },
    { highWaterMark: 0 },
  );
}

export function createContainerBinding(options: ContainerBindingOptions): ContainerBinding {
  if (
    !identifier(options.containerUid) ||
    !identifier(options.workerVersionUid) ||
    typeof options.authorize !== "function" ||
    typeof options.select !== "function" ||
    typeof options.dispatch !== "function"
  )
    throw new TypeError("Invalid Container binding options");
  return Object.freeze({
    async fetch(input: Request): Promise<Response> {
      const prepared = checkedRequest(input);
      if (!(await options.authorize(options.workerVersionUid, options.containerUid)))
        fail("backend_unavailable");
      const selection = await options.select(options.containerUid);
      if (
        !selection ||
        selection.uid !== options.containerUid ||
        !Number.isSafeInteger(selection.generation) ||
        selection.generation < 1 ||
        !/^sha256:[0-9a-f]{64}$/.test(selection.executableDigest) ||
        !(selection.revoked instanceof AbortSignal) ||
        selection.revoked.aborted
      )
        fail("backend_unavailable");
      const controller = new AbortController();
      const abort = () => controller.abort();
      input.signal.addEventListener("abort", abort, { once: true });
      selection.revoked.addEventListener("abort", abort, { once: true });
      const cleanup = () => {
        input.signal.removeEventListener("abort", abort);
        selection.revoked.removeEventListener("abort", abort);
      };
      let streaming = false;
      let exchange: ContainerExchange | null = null;
      const check = async () => {
        if (input.signal.aborted) fail("request_aborted");
        if (
          selection.revoked.aborted ||
          !(await options.authorize(options.workerVersionUid, options.containerUid))
        )
          fail("backend_unavailable");
      };
      try {
        await check();
        let request = prepared.request;
        if (request.body) {
          const streamedInit: RequestInit & { duplex: "half" } = {
            body: boundedBody(
              request.body,
              prepared.knownLength,
              "request",
              check,
              async () => undefined,
              async () => {
                controller.abort();
                await exchange?.abortAndWait();
              },
            ),
            duplex: "half",
            signal: controller.signal,
          };
          request = new Request(request, streamedInit);
        }
        exchange = await options.dispatch(selection, request, controller.signal, {
          requestLength: prepared.knownLength,
        });
        if (controller.signal.aborted)
          fail(input.signal.aborted ? "request_aborted" : "backend_unavailable");
        if (
          !(exchange?.response instanceof Response) ||
          typeof exchange.cancelUpload !== "function" ||
          typeof exchange.abortAndWait !== "function" ||
          !(exchange.uploadDone instanceof Promise)
        )
          fail("backend_unavailable");
        void exchange.uploadDone.catch(() => undefined);
        const response = exchange.response;
        if (response.status < 200 || response.status > 599 || response.status === 101)
          fail("backend_unavailable");
        const { headers, length } = checkedHeaders(response.headers, false);
        if (length !== null && length > MAX_BODY) fail("response_too_large");
        const bodyless = input.method === "HEAD" || [204, 205, 304].includes(response.status);
        if (bodyless) {
          if (response.body) fail("backend_unavailable");
          await exchange.cancelUpload();
          return new Response(null, {
            status: response.status,
            statusText: response.statusText,
            headers,
          });
        }
        if (!response.body) fail("backend_unavailable");
        const active = exchange;
        const stream = boundedBody(
          response.body,
          length,
          "response",
          check,
          async () => {
            try {
              await active.cancelUpload();
              await active.uploadDone;
            } finally {
              cleanup();
            }
          },
          async () => {
            try {
              controller.abort();
              await active.abortAndWait();
            } finally {
              cleanup();
            }
          },
        );
        streaming = true;
        return new Response(stream, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      } catch (error) {
        controller.abort();
        await exchange?.abortAndWait().catch(() => undefined);
        if (error instanceof ContainerError) throw error;
        fail(input.signal.aborted ? "request_aborted" : "backend_unavailable");
      } finally {
        if (!streaming) cleanup();
      }
    },
  });
}
