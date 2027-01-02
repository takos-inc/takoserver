import { customerMessage, withCause } from "../core/attempt.ts";
import type { Document } from "../core/json.ts";
import type {
  Evidence,
  Job,
  Observation,
  Resource,
  Target,
  TargetFailureCode,
  Uncertain,
} from "../core/model.ts";
import { get, put, type Store } from "../storage/transaction.ts";
import {
  EDGE_V2_ACTOR_NAMESPACE_FORM,
  EDGE_V2_CONTAINER_FORM,
  EDGE_V2_CRON_TRIGGER_FORM,
  EDGE_V2_CUSTOM_DOMAIN_FORM,
  EDGE_V2_KV_NAMESPACE_FORM,
  EDGE_V2_OBJECT_BUCKET_FORM,
  EDGE_V2_QUEUE_CONSUMER_FORM,
  EDGE_V2_QUEUE_FORM,
  EDGE_V2_SQLITE_DATABASE_FORM,
  EDGE_V2_SQLITE_MIGRATION_FORM,
  EDGE_V2_WORKER_FORM,
} from "./catalog.ts";
import {
  isPublicUnicastIp,
  validArtifactUrl,
  validManifestRelativePath,
  validPublicDnsName,
} from "./network.ts";
import { fetchPinnedArtifact } from "./artifact-pinning.ts";
import { createRoom, type Hold, runSteps } from "./parallel.ts";
import { repeated, until } from "./repeat.ts";

export const MAX_MANIFEST_BYTES = 1_048_576; // 1 MiB
export const MAX_MANIFEST_FILES = 2_048;
export const MAX_ARTIFACT_FILE_BYTES = 16_777_216; // 16 MiB
export const MAX_ARTIFACT_TOTAL_BYTES = 134_217_728; // 128 MiB
/** Files of one manifest at the same time. An invocation of a Worker has six
 * connections that wait for an answer. */
const FILES_AT_ONCE = 6;
/** Beyond one file of each manifest. A Worker has 128 MB for everything. */
const MAX_OTHER_FILES_BYTES = 8_388_608; // 8 MiB
/** A host that sends nothing for this long is gone. */
const STALL_MS = 30_000;
/** A host that wants to be left alone for longer is not asked again. */
const MAX_RETRY_AFTER_MS = 60_000;

const DIGEST_RE = /^[0-9a-f]{64}$/;

/** Text written for the customer. The inserted strings belong to the customer,
 * so a log keeps only our own words and numbers. */
export class CustomerText {
  constructor(
    readonly text: string,
    readonly logText: string,
  ) {}
}

export function customerText(
  words: TemplateStringsArray,
  ...values: readonly (string | number | CustomerText)[]
): CustomerText {
  let text = words[0] ?? "";
  let logText = text;
  values.forEach((value, index) => {
    const word = words[index + 1] ?? "";
    const own = value instanceof CustomerText ? value.logText : value;
    text += `${value instanceof CustomerText ? value.text : String(value).slice(0, 200)}${word}`;
    logText += `${typeof value === "string" ? "<value>" : own}${word}`;
  });
  return new CustomerText(text, logText);
}

/** A failure whose effect is known. Only a `CustomerText` reaches the customer:
 * the message itself, or `customer` beside a message for the operator, which
 * may name internals. Neither may hold a secret or what a backend answered;
 * give the original error as `cause`. */
export class EdgeV2PortError extends Error {
  readonly customer: CustomerText | null;
  /** What a log may show instead of the message. */
  readonly logText?: string;
  /** Null: the same step would fail again. A number: it may succeed by itself,
   * but not sooner than after so many milliseconds. */
  readonly repeatAfterMs: number | null;
  constructor(
    public readonly code: TargetFailureCode,
    message: string | CustomerText,
    public readonly effect: Uncertain = "none",
    options: {
      readonly cause?: unknown;
      readonly customer?: CustomerText;
      readonly repeatAfterMs?: number | null;
    } = {},
  ) {
    super(
      typeof message === "string" ? message : message.text,
      "cause" in options ? { cause: options.cause } : undefined,
    );
    this.name = "EdgeV2PortError";
    this.repeatAfterMs = options.repeatAfterMs ?? null;
    this.customer = options.customer ?? (typeof message === "string" ? null : message);
    if (typeof message !== "string") this.logText = message.logText;
  }
}

export interface ArtifactManifestRef {
  readonly url: string;
  readonly sha256: string;
}

export const WORKER_MODULE_TYPES = ["esm", "wasm", "json", "text", "data"] as const;
export type WorkerModuleType = (typeof WORKER_MODULE_TYPES)[number];

export interface ResolvedArtifactFile {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: Uint8Array;
  /** As declared. Only `resolveWorkerCode` decides whether it is supported. */
  readonly moduleType?: string;
  readonly mediaType?: string;
  readonly contentType?: string;
  readonly transactional?: boolean;
}

export interface ResolvedArtifactManifest {
  readonly sha256: string;
  readonly entrypoint?: string;
  readonly files: readonly ResolvedArtifactFile[];
}

export interface WorkerModule extends ResolvedArtifactFile {
  readonly moduleType: WorkerModuleType;
}

const MODULE_TYPE_BY_EXTENSION: Readonly<Record<string, WorkerModuleType>> = {
  js: "esm",
  mjs: "esm",
  wasm: "wasm",
  json: "json",
};

/** The modules and the entrypoint of a Worker `code.manifest`. Nothing is
 * guessed: a module of an unknown type and a missing entrypoint are refused. */
export function resolveWorkerCode(manifest: ResolvedArtifactManifest): {
  readonly entrypoint: string;
  readonly modules: readonly WorkerModule[];
} {
  const modules = manifest.files.map((file): WorkerModule => {
    const extension = /\.([^./]+)$/.exec(file.path)?.[1] ?? "";
    const declared =
      file.moduleType ??
      (Object.hasOwn(MODULE_TYPE_BY_EXTENSION, extension)
        ? MODULE_TYPE_BY_EXTENSION[extension]
        : undefined);
    const moduleType = WORKER_MODULE_TYPES.find((type) => type === declared);
    if (!moduleType)
      throw new EdgeV2PortError(
        "invalid_bundle",
        declared === undefined
          ? customerText`Worker module ${file.path} needs a moduleType`
          : customerText`Worker module ${file.path} has an unsupported moduleType`,
      );
    return { ...file, moduleType };
  });
  const entrypoint = manifest.entrypoint;
  if (entrypoint === undefined)
    throw new EdgeV2PortError(
      "invalid_bundle",
      customerText`Worker code manifest has no entrypoint`,
    );
  if (
    !/\.m?js$/.test(entrypoint) ||
    modules.find((module) => module.path === entrypoint)?.moduleType !== "esm"
  )
    throw new EdgeV2PortError(
      "invalid_bundle",
      customerText`Worker entrypoint ${entrypoint} is not an ES module`,
    );
  return { entrypoint, modules };
}

export interface ArtifactFetcher {
  /** With `take`, each verified file is handed over as soon as it is complete
   * and its bytes are not kept: in the result they are empty. Several files are
   * handed over at the same time and in any order, but each only once. The
   * result has the order of the manifest. `signal` ends when another file has
   * failed, and then the result waits only for the end of `take`. */
  fetchManifest(
    ref: ArtifactManifestRef,
    take?: (file: ResolvedArtifactFile, signal: AbortSignal) => Promise<void>,
  ): Promise<ResolvedArtifactManifest>;
}

export interface ArtifactFetcherOptions {
  /** Explicit transport (including Workers fetch); caller owns its connection/DNS binding. */
  readonly fetch?: typeof fetch;
  /** Additional host verifier; the Node default also resolves and pins a public IP.
   * It runs before every request. Its error refuses the host, unless it is an
   * `EdgeV2PortError` with `repeatAfterMs` or a resolver that gave no answer. */
  readonly checkHost?: (hostname: string, signal?: AbortSignal) => Promise<void>;
  /** Optional DNS lookup override used by the default SSRF host verifier. */
  readonly lookup?: (
    hostname: string,
    opts: { all: true; verbatim: true },
  ) => Promise<Array<{ address: string }>>;
  /** For one manifest with all its files. Without it only a silent host ends. */
  readonly timeoutMs?: number;
  /** For tests. */
  readonly stallMs?: number;
  readonly pauses?: readonly number[];
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
  const view = new Uint8Array(digest);
  let out = "";
  for (let i = 0; i < view.length; i += 1) {
    out += view[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

/** The name server gave no answer. Any other code is one, or is not known. */
const PASSING_LOOKUPS: ReadonlySet<unknown> = new Set(["EAI_AGAIN", "ESERVFAIL", "ETIMEOUT"]);
const lookupMayPass = (error: unknown) =>
  PASSING_LOOKUPS.has((error as { code?: unknown } | null)?.code);

async function defaultCheckPublicHost(
  hostname: string,
  lookupOverride?: ArtifactFetcherOptions["lookup"],
): Promise<readonly string[]> {
  const normalized = hostname.toLowerCase();
  if (!validPublicDnsName(normalized)) {
    throw new EdgeV2PortError(
      "artifact_fetch_failed",
      customerText`The artifact host is not a public DNS name`,
    );
  }
  let lookupFn = lookupOverride ?? null;
  if (!lookupFn) {
    const dnsModuleName = "node:dns/promises";
    try {
      const dnsMod = (await import(/* @vite-ignore */ dnsModuleName)) as {
        lookup?: (
          host: string,
          opts: { all: true; verbatim: true },
        ) => Promise<Array<{ address: string }>>;
      };
      if (typeof dnsMod.lookup === "function") lookupFn = dnsMod.lookup;
    } catch {
      lookupFn = null;
    }
  }
  if (!lookupFn) {
    throw new EdgeV2PortError(
      "artifact_fetch_failed",
      "DNS SSRF verifier unavailable; provide checkHost explicitly",
    );
  }
  let records: Array<{ address: string }>;
  try {
    records = await lookupFn(normalized, { all: true, verbatim: true });
  } catch (error) {
    throw new EdgeV2PortError(
      "artifact_fetch_failed",
      customerText`The name of the artifact host could not be resolved`,
      "none",
      {
        cause: error,
        repeatAfterMs: lookupMayPass(error) ? 0 : null,
      },
    );
  }
  if (records.length === 0) {
    throw new EdgeV2PortError(
      "artifact_fetch_failed",
      customerText`The artifact host has no address`,
    );
  }
  for (const record of records) {
    if (!isPublicUnicastIp(record.address)) {
      throw new EdgeV2PortError(
        "artifact_fetch_failed",
        customerText`The artifact host has an address that is not public`,
      );
    }
  }
  return records.map((record) => record.address);
}

/** The time that a host asks for, or null if that is too long. */
function retryAfterMs(response: Response): number | null {
  const value = response.headers.get("retry-after")?.trim() ?? "";
  const ms = /^[0-9]+$/.test(value) ? Number(value) * 1_000 : Date.parse(value) - Date.now();
  // A header that says nothing, or names a time in the past.
  if (!(ms > 0)) return 0;
  return ms <= MAX_RETRY_AFTER_MS ? ms : null;
}

interface ArtifactDownload {
  readonly url: string;
  readonly sha256: string;
  readonly name: CustomerText;
  /** It can become smaller while other files arrive. */
  readonly maxBytes: () => number;
  /** The size of the whole body, or Infinity if it is over the limit. */
  readonly measured?: (bytes: number) => void;
  readonly hold: Hold;
  readonly signal: AbortSignal;
}

const tooLarge = (name: CustomerText, maxBytes: number) =>
  new EdgeV2PortError(
    "artifact_integrity_failed",
    customerText`The size of ${name} is over the ${maxBytes} bytes allowed for it`,
  );

/** One try. It has ended for the host as well when this returns. */
async function tryArtifact(
  { url, sha256, name, maxBytes, measured, hold, signal }: ArtifactDownload,
  options: ArtifactFetcherOptions,
): Promise<Uint8Array> {
  const refused = (text: CustomerText) => new EdgeV2PortError("artifact_integrity_failed", text);
  const failed = (text: CustomerText, repeatAfterMs: number | null, cause?: unknown) =>
    new EdgeV2PortError("artifact_fetch_failed", text, "none", {
      repeatAfterMs,
      ...(cause === undefined ? {} : { cause }),
    });
  const limited = (bytes: number) => {
    if (bytes <= maxBytes()) return;
    measured?.(Infinity);
    throw tooLarge(name, maxBytes());
  };

  const stop = new AbortController();
  const end = () => stop.abort(signal.reason);
  if (signal.aborted) end();
  else signal.addEventListener("abort", end, { once: true });
  /** An answer of the host, which must not take long. An error of the port
   * says itself whether it can pass. */
  const answer = async <T>(
    work: () => Promise<T>,
    mayPass: (error: unknown) => boolean,
  ): Promise<T> => {
    const timer = setTimeout(
      () => stop.abort(failed(customerText`The host stopped sending ${name}`, 0)),
      options.stallMs ?? STALL_MS,
    );
    try {
      return await until(work(), stop.signal);
    } catch (error) {
      throw error instanceof EdgeV2PortError || stop.signal.aborted
        ? error
        : failed(customerText`Fetching ${name} failed`, mayPass(error) ? 0 : null, error);
    } finally {
      clearTimeout(timer);
    }
  };

  /** What a transport throws by itself. */
  const brokenConnection = () => true;

  const parsed = new URL(url);
  let body: { cancel(): Promise<void> } | null = null;
  try {
    const checkHost = async (hostname: string) => {
      await options.checkHost?.(hostname, stop.signal);
      // A caller-supplied fetch owns its connection and DNS policy. Keep the
      // existing verifier contract for explicit Worker or synthetic transports.
      return options.fetch && options.checkHost
        ? []
        : defaultCheckPublicHost(hostname, options.lookup);
    };
    const addresses = await answer(() => checkHost(parsed.hostname), lookupMayPass);
    const response = await answer(async () => {
      const late = await (options.fetch
        ? options.fetch(url, {
            method: "GET",
            redirect: "manual",
            headers: { "Accept-Encoding": "identity" },
            signal: stop.signal,
          })
        : fetchPinnedArtifact(parsed, addresses, stop.signal));
      if (stop.signal.aborted) void late.body?.cancel().catch(() => undefined);
      return late;
    }, brokenConnection);
    body = response.body;

    const { status } = response;
    if (
      response.redirected ||
      response.type === "opaqueredirect" ||
      (status >= 300 && status < 400)
    )
      throw failed(
        customerText`The host answered ${name} with a redirect, which is not followed`,
        null,
      );
    if (status !== 200)
      throw failed(
        customerText`The host answered ${name} with HTTP ${status}`,
        status === 408 || status === 425 || status === 429 || status >= 500
          ? retryAfterMs(response)
          : null,
      );
    const encoding = response.headers.get("content-encoding");
    if (encoding !== null && encoding.trim().toLowerCase() !== "identity")
      throw refused(
        customerText`The host sent ${name} with a Content-Encoding, which is not allowed`,
      );
    const length = response.headers.get("content-length")?.trim();
    if (length !== undefined && !/^(?:0|[1-9][0-9]*)$/.test(length))
      throw refused(customerText`The host sent ${name} with an invalid Content-Length header`);
    const declared = length === undefined ? null : Number(length);
    limited(declared ?? 0);
    // Later the host waits for us, which is no silence.
    await hold.reserve(declared ?? 0, stop.signal);

    const reader = response.body?.getReader();
    body = reader ?? null;
    let bytes = new Uint8Array(declared ?? 0);
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (reader) {
      const { done, value } = await answer(() => reader.read(), brokenConnection);
      if (done) break;
      limited(size + value.byteLength);
      if (declared === null) {
        // Once as they came and once joined.
        await hold.reserve(2 * (size + value.byteLength), stop.signal);
        chunks.push(value);
      } else {
        if (size + value.byteLength > declared)
          throw refused(customerText`The host sent more of ${name} than its Content-Length`);
        bytes.set(value, size);
      }
      size += value.byteLength;
    }
    // Most transports report this themselves, as an error of the body.
    if (declared !== null && size < declared)
      throw failed(customerText`The host ended ${name} before its Content-Length`, 0);
    if (declared === null) {
      bytes = new Uint8Array(size);
      let at = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, at);
        at += chunk.byteLength;
      }
    }
    measured?.(size);
    // A body without a length that was cut off at the end of its connection
    // looks like this as well. Nothing tells it from a wrong one.
    if ((await sha256Hex(bytes)) !== sha256)
      throw refused(customerText`The content of ${name} does not match its SHA-256 digest`);
    return bytes;
  } catch (error) {
    stop.abort(error);
    void body?.cancel().catch(() => undefined);
    hold.free();
    throw signal.aborted ? signal.reason : error;
  } finally {
    signal.removeEventListener("abort", end);
  }
}

/** The verified bytes, which stay in `hold`. An error that can pass is tried
 * again, each time with a new check of the host. */
async function fetchArtifact(
  download: ArtifactDownload,
  options: ArtifactFetcherOptions,
): Promise<Uint8Array> {
  if (!validArtifactUrl(download.url)) {
    throw new EdgeV2PortError(
      "artifact_fetch_failed",
      customerText`The URL of ${download.name} is not an allowed public HTTPS URL`,
    );
  }
  return repeated(
    () => tryArtifact(download, options),
    (error) => (error instanceof EdgeV2PortError ? error.repeatAfterMs : null),
    download.signal,
    options.pauses,
  );
}

type ManifestEntry = Omit<ResolvedArtifactFile, "bytes"> & { readonly url: string };

/** One entry of a manifest, or why it is invalid. */
function manifestEntry(
  entry: unknown,
  index: number,
  seenPaths: ReadonlySet<string>,
): ManifestEntry | EdgeV2PortError {
  const invalid = (field: CustomerText, code: TargetFailureCode = "artifact_integrity_failed") =>
    new EdgeV2PortError(
      code,
      customerText`File ${index + 1} of the artifact manifest has ${field}`,
    );
  if (!entry || typeof entry !== "object" || Array.isArray(entry))
    return invalid(customerText`an invalid entry`);
  const { path, url, sha256, moduleType, mediaType, contentType, transactional } = entry as Record<
    string,
    unknown
  >;
  if (
    typeof path !== "string" ||
    !validManifestRelativePath(path) ||
    seenPaths.has(path) ||
    typeof url !== "string" ||
    typeof sha256 !== "string" ||
    !DIGEST_RE.test(sha256)
  )
    return invalid(customerText`an invalid or repeated path, URL or SHA-256 digest`);
  if (moduleType !== undefined && typeof moduleType !== "string")
    return invalid(customerText`an invalid moduleType`, "invalid_bundle");
  if (mediaType !== undefined && typeof mediaType !== "string")
    return invalid(customerText`an invalid mediaType`);
  if (contentType !== undefined && typeof contentType !== "string")
    return invalid(customerText`an invalid contentType`);
  if (transactional !== undefined && typeof transactional !== "boolean")
    return invalid(customerText`an invalid transactional flag`);
  return {
    path,
    url,
    sha256,
    ...(moduleType !== undefined ? { moduleType } : {}),
    ...(mediaType !== undefined ? { mediaType } : {}),
    ...(contentType !== undefined ? { contentType } : {}),
    ...(transactional !== undefined ? { transactional } : {}),
  };
}

/** Sizes that arrive in any order, and limits that count them in the order of
 * the manifest. */
function createSizes() {
  const sizes: (number | undefined)[] = [];
  /** Every file before this one has a size within the limits. */
  let next = 0;
  let rest = MAX_ARTIFACT_TOTAL_BYTES;
  const allowed = (index: number) => {
    let bytes = rest;
    for (let at = next; at < index; at += 1) bytes -= sizes[at] ?? 0;
    return Math.min(MAX_ARTIFACT_FILE_BYTES, bytes);
  };
  const over = () => (sizes[next] ?? 0) > allowed(next);
  return {
    /** What a file may have beside the files before it, as far as known. */
    allowed,
    set(index: number, size: number) {
      sizes[index] = size;
      while (sizes[next] !== undefined && !over()) {
        rest -= sizes[next]!;
        next += 1;
      }
    },
    /** The first file over a limit, once the sizes of all before it are known. */
    over: () => (over() ? next : null),
  };
}

export function createArtifactFetcher(options: ArtifactFetcherOptions = {}): ArtifactFetcher {
  return {
    async fetchManifest(ref, take) {
      const started = Date.now();
      /** All steps together have one deadline. */
      const deadline = (name: (index: number) => CustomerText) => {
        const { timeoutMs } = options;
        if (timeoutMs === undefined) return undefined;
        return {
          ms: Math.max(0, started + timeoutMs - Date.now()),
          error: (index: number) =>
            new EdgeV2PortError(
              "artifact_fetch_failed",
              customerText`The artifact was not complete after ${timeoutMs / 1_000} seconds. It waited for ${name(index)}`,
            ),
        };
      };
      const openHold = createRoom(MAX_OTHER_FILES_BYTES);

      let parsed: unknown;
      const manifestName = customerText`the artifact manifest`;
      await runSteps(
        1,
        1,
        async (_index, signal) => {
          const hold = openHold();
          const manifestBytes = await fetchArtifact(
            { ...ref, name: manifestName, maxBytes: () => MAX_MANIFEST_BYTES, hold, signal },
            options,
          );
          hold.free();
          try {
            parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes));
          } catch {
            throw new EdgeV2PortError(
              "artifact_integrity_failed",
              customerText`The artifact manifest is not valid UTF-8 JSON`,
            );
          }
        },
        deadline(() => manifestName),
      );
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new EdgeV2PortError(
          "artifact_integrity_failed",
          customerText`The artifact manifest is not a JSON object`,
        );
      }
      const doc = parsed as Record<string, unknown>;
      const rawFiles = doc.files;
      if (
        !Array.isArray(rawFiles) ||
        rawFiles.length === 0 ||
        rawFiles.length > MAX_MANIFEST_FILES
      ) {
        throw new EdgeV2PortError(
          "artifact_integrity_failed",
          customerText`The artifact manifest must list 1 to ${MAX_MANIFEST_FILES} files`,
        );
      }
      const entrypoint =
        typeof doc.entrypoint === "string" && validManifestRelativePath(doc.entrypoint)
          ? doc.entrypoint
          : undefined;
      if (doc.entrypoint !== undefined && entrypoint === undefined) {
        throw new EdgeV2PortError(
          "invalid_bundle",
          customerText`The entrypoint of the artifact manifest is not a valid relative path`,
        );
      }

      // Nothing after an invalid entry matters. Its error belongs to its place,
      // so an earlier file that fails comes first.
      const seenPaths = new Set<string>();
      const entries: (ManifestEntry | EdgeV2PortError)[] = [];
      for (const [index, raw] of rawFiles.entries()) {
        const entry = manifestEntry(raw, index, seenPaths);
        entries.push(entry);
        if (entry instanceof EdgeV2PortError) break;
        seenPaths.add(entry.path);
      }
      const nameOf = (index: number) => {
        const entry = entries[index];
        return entry && "path" in entry
          ? customerText`artifact file ${entry.path}`
          : customerText`the artifact files`;
      };

      const files: ResolvedArtifactFile[] = [];
      const sizes = createSizes();
      try {
        await runSteps(
          entries.length,
          FILES_AT_ONCE,
          async (index, signal, fail) => {
            const entry = entries[index]!;
            if (entry instanceof EdgeV2PortError) throw entry;
            const { url, ...file } = entry;
            const hold = openHold();
            const measured = (size: number) => {
              sizes.set(index, size);
              const over = sizes.over();
              if (over !== null) fail(over, tooLarge(nameOf(over), sizes.allowed(over)));
            };
            const bytes = await fetchArtifact(
              {
                url,
                sha256: file.sha256,
                name: nameOf(index),
                maxBytes: () => sizes.allowed(index),
                measured,
                hold,
                signal,
              },
              options,
            );
            try {
              signal.throwIfAborted();
              await take?.({ ...file, bytes }, signal);
            } finally {
              hold.free();
            }
            files[index] = { ...file, bytes: take ? new Uint8Array() : bytes };
          },
          deadline(nameOf),
        );
      } catch (error) {
        // One file after another would have found its size first.
        const over = sizes.over();
        throw over === null ? error : tooLarge(nameOf(over), sizes.allowed(over));
      }

      if (entrypoint !== undefined && !seenPaths.has(entrypoint)) {
        throw new EdgeV2PortError(
          "invalid_bundle",
          customerText`The artifact manifest does not list its entrypoint ${entrypoint}`,
        );
      }

      return { sha256: ref.sha256, ...(entrypoint ? { entrypoint } : {}), files };
    },
  };
}

// ============================================================================
// Shared Backend Ports (used by BOTH OSS self-host AND Cloudflare Hosted)
// ============================================================================

export interface PortContext {
  readonly job: Job;
  readonly inputs: Readonly<Record<string, string>>;
  readonly artifacts: ArtifactFetcher;
  readonly now: () => number;
}

export interface KvExportEntry {
  readonly key: string;
  /** The bytes themselves for a value that is too long to hold in memory. */
  readonly valueBase64: string | ReadableStream<Uint8Array>;
  readonly metadata: unknown | null;
  readonly expiration: number | null;
}

export interface BucketExportItem {
  readonly key: string;
  readonly size: number;
  readonly etag: string;
  readonly uploaded: string;
  readonly httpMetadata: Readonly<Record<string, string>> | null;
  readonly customMetadata: Readonly<Record<string, string>> | null;
}

export interface BucketExportObject {
  readonly body: Uint8Array | ReadableStream<Uint8Array>;
  readonly etag: string;
  readonly size: number;
  readonly httpMetadata: Readonly<Record<string, string>> | null;
}

export interface ActorExportState {
  readonly contentType: "application/vnd.sqlite3" | "application/x-ndjson";
  readonly body: Uint8Array | ReadableStream<Uint8Array>;
}

export interface WorkerPort {
  deploy(ctx: PortContext): Promise<Observation>;
  remove(ctx: PortContext): Promise<void>;
  observe(organization: string, resource: Resource): Promise<Observation>;
}

export interface DomainPort {
  provision(ctx: PortContext): Promise<Observation>;
  remove(ctx: PortContext): Promise<void>;
  observe(organization: string, resource: Resource): Promise<Observation>;
}

export interface SqlitePort {
  create(ctx: PortContext): Promise<Observation>;
  remove(ctx: PortContext): Promise<void>;
  observe(organization: string, resource: Resource): Promise<Observation>;
  migrate(ctx: PortContext): Promise<Observation>;
  /** Read-only proof of this exact already-applied migration; null is not proof of absence. */
  reconcileMigration?(ctx: PortContext): Promise<Observation | null>;
  removeMigration?(ctx: PortContext): Promise<void>;
  observeMigration(organization: string, resource: Resource): Promise<Observation>;
  exportSnapshot(
    organization: string,
    resourceUid: string,
  ): Promise<Uint8Array | ReadableStream<Uint8Array> | null>;
}

export interface KvPort {
  create(ctx: PortContext): Promise<Observation>;
  remove(ctx: PortContext): Promise<void>;
  observe(organization: string, resource: Resource): Promise<Observation>;
  exportPage(
    organization: string,
    resourceUid: string,
    cursor: string | null,
    limit: number,
  ): Promise<{
    readonly entries: readonly KvExportEntry[];
    readonly nextCursor: string | null;
  } | null>;
}

export interface BucketPort {
  create(ctx: PortContext): Promise<Observation>;
  remove(ctx: PortContext): Promise<void>;
  observe(organization: string, resource: Resource): Promise<Observation>;
  exportIndex(
    organization: string,
    resourceUid: string,
    cursor: string | null,
    limit: number,
  ): Promise<{
    readonly objects: readonly BucketExportItem[];
    readonly nextCursor: string | null;
  } | null>;
  exportObject(
    organization: string,
    resourceUid: string,
    key: string,
  ): Promise<BucketExportObject | null>;
}

export interface QueuePort {
  create(ctx: PortContext): Promise<Observation>;
  update(ctx: PortContext): Promise<Observation>;
  remove(ctx: PortContext): Promise<void>;
  observe(organization: string, resource: Resource): Promise<Observation>;
  attachConsumer(ctx: PortContext): Promise<Observation>;
  updateConsumer(ctx: PortContext): Promise<Observation>;
  detachConsumer(ctx: PortContext): Promise<void>;
  observeConsumer(organization: string, resource: Resource): Promise<Observation>;
}

export interface CronPort {
  upsert(ctx: PortContext): Promise<Observation>;
  remove(ctx: PortContext): Promise<void>;
  observe(organization: string, resource: Resource): Promise<Observation>;
}

export interface ActorPort {
  create(ctx: PortContext): Promise<Observation>;
  remove(ctx: PortContext): Promise<void>;
  observe(organization: string, resource: Resource): Promise<Observation>;
  exportIndex(
    organization: string,
    resourceUid: string,
    cursor: string | null,
    limit: number,
  ): Promise<{
    readonly actors: readonly { readonly actorId: string }[];
    readonly nextCursor: string | null;
  } | null>;
  exportActor(
    organization: string,
    resourceUid: string,
    actorId: string,
  ): Promise<ActorExportState | null>;
}

export interface ContainerPort {
  deploy(ctx: PortContext): Promise<Observation>;
  remove(ctx: PortContext): Promise<void>;
  observe(organization: string, resource: Resource): Promise<Observation>;
}

export interface EdgeV2TargetPorts {
  readonly worker?: WorkerPort;
  readonly domain?: DomainPort;
  readonly sqlite?: SqlitePort;
  readonly kv?: KvPort;
  readonly bucket?: BucketPort;
  readonly queue?: QueuePort;
  readonly cron?: CronPort;
  readonly actor?: ActorPort;
  readonly container?: ContainerPort;
}

export interface EdgeV2ReceiptStore {
  readReceipt(organization: string, operationId: string): Promise<Evidence | null>;
  writeReceiptIfAbsent(
    organization: string,
    operationId: string,
    evidence: Evidence,
  ): Promise<Evidence>;
  readFence(organization: string, resourceUid: string): Promise<number>;
  advanceFence(organization: string, resourceUid: string, generation: number): Promise<number>;
  /** Atomically store a successful receipt and advance its generation fence. */
  recordSuccess?(
    organization: string,
    operationId: string,
    resourceUid: string,
    generation: number,
    evidence: Extract<Evidence, { status: "succeeded" }>,
    rejectNewerFence?: boolean,
  ): Promise<Evidence>;
}

export function createMemoryReceiptStore(): EdgeV2ReceiptStore {
  const receipts = new Map<string, Evidence>();
  const fences = new Map<string, number>();
  return {
    async readReceipt(organization, operationId) {
      return receipts.get(`${organization}\0${operationId}`) ?? null;
    },
    async writeReceiptIfAbsent(organization, operationId, evidence) {
      const key = `${organization}\0${operationId}`;
      const existing = receipts.get(key);
      if (existing) return existing;
      receipts.set(key, evidence);
      return evidence;
    },
    async readFence(organization, resourceUid) {
      return fences.get(`${organization}\0${resourceUid}`) ?? 0;
    },
    async advanceFence(organization, resourceUid, generation) {
      const key = `${organization}\0${resourceUid}`;
      const next = Math.max(fences.get(key) ?? 0, generation);
      fences.set(key, next);
      return next;
    },
    async recordSuccess(
      organization,
      operationId,
      resourceUid,
      generation,
      evidence,
      rejectNewerFence,
    ) {
      const receiptKey = `${organization}\0${operationId}`;
      const existing = receipts.get(receiptKey);
      if (existing) return existing;
      const fenceKey = `${organization}\0${resourceUid}`;
      const current = fences.get(fenceKey) ?? 0;
      if (rejectNewerFence && current > generation) return { status: "unknown" };
      fences.set(fenceKey, Math.max(current, generation));
      receipts.set(receiptKey, evidence);
      return evidence;
    },
  };
}

/** Durable `Store`-backed receipt & generation fence store (survives DO / PostgreSQL restarts). */
export function createStoreReceiptStore(
  store: Store,
  bucketPrefix = "edge_v2_target",
): EdgeV2ReceiptStore {
  const receiptBucket = `${bucketPrefix}_receipt`;
  const fenceBucket = `${bucketPrefix}_fence`;
  return {
    async readReceipt(organization, operationId) {
      return (
        (await store.transact(organization, () => get<Evidence>(receiptBucket, operationId))) ??
        null
      );
    },
    async writeReceiptIfAbsent(organization, operationId, evidence) {
      return store.transact(organization, function* () {
        const existing = yield* get<Evidence>(receiptBucket, operationId);
        if (existing) return existing;
        yield* put(receiptBucket, operationId, evidence);
        return evidence;
      });
    },
    async readFence(organization, resourceUid) {
      return (await store.transact(organization, () => get<number>(fenceBucket, resourceUid))) ?? 0;
    },
    async advanceFence(organization, resourceUid, generation) {
      return store.transact(organization, function* () {
        const current = (yield* get<number>(fenceBucket, resourceUid)) ?? 0;
        const next = Math.max(current, generation);
        if (next !== current) yield* put(fenceBucket, resourceUid, next);
        return next;
      });
    },
    async recordSuccess(
      organization,
      operationId,
      resourceUid,
      generation,
      evidence,
      rejectNewerFence,
    ) {
      return store.transact(organization, function* () {
        const existing = yield* get<Evidence>(receiptBucket, operationId);
        if (existing) return existing;
        const current = (yield* get<number>(fenceBucket, resourceUid)) ?? 0;
        if (rejectNewerFence && current > generation) return { status: "unknown" };
        if (generation > current) yield* put(fenceBucket, resourceUid, generation);
        yield* put(receiptBucket, operationId, evidence);
        return evidence;
      });
    },
  };
}

export interface EdgeV2TargetOptions {
  readonly ports: EdgeV2TargetPorts;
  readonly artifacts?: ArtifactFetcher;
  readonly receipts?: EdgeV2ReceiptStore;
  readonly now?: () => number;
}

function emptyObservation(now: () => number): Observation {
  return { observed: { exists: false }, output: {}, observedAt: new Date(now()).toISOString() };
}

function missingPort(form: string): never {
  throw new EdgeV2PortError("target_unavailable", `No backend configured for ${form}`, "none");
}

async function runPort(ports: EdgeV2TargetPorts, ctx: PortContext): Promise<Observation> {
  const { job, now } = ctx;
  switch (job.form) {
    case EDGE_V2_WORKER_FORM: {
      if (!ports.worker) missingPort(job.form);
      if (job.action === "delete") {
        await ports.worker.remove(ctx);
        return emptyObservation(now);
      }
      return ports.worker.deploy(ctx);
    }
    case EDGE_V2_CUSTOM_DOMAIN_FORM: {
      if (!ports.domain) missingPort(job.form);
      if (job.action === "delete") {
        await ports.domain.remove(ctx);
        return emptyObservation(now);
      }
      return ports.domain.provision(ctx);
    }
    case EDGE_V2_SQLITE_DATABASE_FORM: {
      if (!ports.sqlite) missingPort(job.form);
      if (job.action === "delete") {
        await ports.sqlite.remove(ctx);
        return emptyObservation(now);
      }
      return ports.sqlite.create(ctx);
    }
    case EDGE_V2_SQLITE_MIGRATION_FORM: {
      if (!ports.sqlite) missingPort(job.form);
      if (job.action === "delete") {
        await ports.sqlite.removeMigration?.(ctx);
        return emptyObservation(now);
      }
      return ports.sqlite.migrate(ctx);
    }
    case EDGE_V2_KV_NAMESPACE_FORM: {
      if (!ports.kv) missingPort(job.form);
      if (job.action === "delete") {
        await ports.kv.remove(ctx);
        return emptyObservation(now);
      }
      return ports.kv.create(ctx);
    }
    case EDGE_V2_OBJECT_BUCKET_FORM: {
      if (!ports.bucket) missingPort(job.form);
      if (job.action === "delete") {
        await ports.bucket.remove(ctx);
        return emptyObservation(now);
      }
      return ports.bucket.create(ctx);
    }
    case EDGE_V2_QUEUE_FORM: {
      if (!ports.queue) missingPort(job.form);
      if (job.action === "delete") {
        await ports.queue.remove(ctx);
        return emptyObservation(now);
      }
      return job.action === "update" ? ports.queue.update(ctx) : ports.queue.create(ctx);
    }
    case EDGE_V2_QUEUE_CONSUMER_FORM: {
      if (!ports.queue) missingPort(job.form);
      if (job.action === "delete") {
        await ports.queue.detachConsumer(ctx);
        return emptyObservation(now);
      }
      return job.action === "update"
        ? ports.queue.updateConsumer(ctx)
        : ports.queue.attachConsumer(ctx);
    }
    case EDGE_V2_CRON_TRIGGER_FORM: {
      if (!ports.cron) missingPort(job.form);
      if (job.action === "delete") {
        await ports.cron.remove(ctx);
        return emptyObservation(now);
      }
      return ports.cron.upsert(ctx);
    }
    case EDGE_V2_ACTOR_NAMESPACE_FORM: {
      if (!ports.actor) missingPort(job.form);
      if (job.action === "delete") {
        await ports.actor.remove(ctx);
        return emptyObservation(now);
      }
      return ports.actor.create(ctx);
    }
    case EDGE_V2_CONTAINER_FORM: {
      if (!ports.container) missingPort(job.form);
      if (job.action === "delete") {
        await ports.container.remove(ctx);
        return emptyObservation(now);
      }
      return ports.container.deploy(ctx);
    }
    default:
      missingPort(job.form);
  }
}

async function observePort(
  ports: EdgeV2TargetPorts,
  organization: string,
  resource: Resource,
): Promise<Observation> {
  switch (resource.form) {
    case EDGE_V2_WORKER_FORM:
      if (!ports.worker) missingPort(resource.form);
      return ports.worker.observe(organization, resource);
    case EDGE_V2_CUSTOM_DOMAIN_FORM:
      if (!ports.domain) missingPort(resource.form);
      return ports.domain.observe(organization, resource);
    case EDGE_V2_SQLITE_DATABASE_FORM:
      if (!ports.sqlite) missingPort(resource.form);
      return ports.sqlite.observe(organization, resource);
    case EDGE_V2_SQLITE_MIGRATION_FORM:
      if (!ports.sqlite) missingPort(resource.form);
      return ports.sqlite.observeMigration(organization, resource);
    case EDGE_V2_KV_NAMESPACE_FORM:
      if (!ports.kv) missingPort(resource.form);
      return ports.kv.observe(organization, resource);
    case EDGE_V2_OBJECT_BUCKET_FORM:
      if (!ports.bucket) missingPort(resource.form);
      return ports.bucket.observe(organization, resource);
    case EDGE_V2_QUEUE_FORM:
      if (!ports.queue) missingPort(resource.form);
      return ports.queue.observe(organization, resource);
    case EDGE_V2_QUEUE_CONSUMER_FORM:
      if (!ports.queue) missingPort(resource.form);
      return ports.queue.observeConsumer(organization, resource);
    case EDGE_V2_CRON_TRIGGER_FORM:
      if (!ports.cron) missingPort(resource.form);
      return ports.cron.observe(organization, resource);
    case EDGE_V2_ACTOR_NAMESPACE_FORM:
      if (!ports.actor) missingPort(resource.form);
      return ports.actor.observe(organization, resource);
    case EDGE_V2_CONTAINER_FORM:
      if (!ports.container) missingPort(resource.form);
      return ports.container.observe(organization, resource);
    default:
      missingPort(resource.form);
  }
}

/**
 * Unified Edge Forms 2.0.0 Target adapter with operation-ID deduplication,
 * generation fencing, and pluggable self-host or Cloudflare Hosted backend ports.
 */
export function createEdgeV2Target(options: EdgeV2TargetOptions): Target {
  const artifacts = options.artifacts ?? createArtifactFetcher();
  const receipts = options.receipts ?? createMemoryReceiptStore();
  const now = options.now ?? Date.now;

  async function recordSuccess(job: Job, observation: Observation): Promise<Evidence> {
    const evidence: Extract<Evidence, { status: "succeeded" }> = {
      status: "succeeded",
      observation,
    };
    if (receipts.recordSuccess) {
      return receipts.recordSuccess(
        job.organization,
        job.operationId,
        job.resourceUid,
        job.generation,
        evidence,
        isMigration(job),
      );
    }
    // Keep existing third-party receipt stores usable. Built-in stores commit both
    // values atomically; a legacy store can recover a migration from physical proof.
    if (
      isMigration(job) &&
      (await receipts.readFence(job.organization, job.resourceUid)) > job.generation
    ) {
      return { status: "unknown" };
    }
    await receipts.advanceFence(job.organization, job.resourceUid, job.generation);
    return receipts.writeReceiptIfAbsent(job.organization, job.operationId, evidence);
  }

  function isMigration(job: Job): boolean {
    return job.form === EDGE_V2_SQLITE_MIGRATION_FORM && job.action !== "delete";
  }

  /** `attempt` is the error of the attempt that this lookup follows. */
  async function reconcileMigration(job: Job, attempt?: unknown): Promise<Evidence> {
    const existing = await receipts.readReceipt(job.organization, job.operationId);
    if (existing) return existing;
    const unproven = (cause: unknown): Evidence =>
      cause === undefined ? { status: "unknown" } : withCause({ status: "unknown" }, cause);
    if ((await receipts.readFence(job.organization, job.resourceUid)) > job.generation) {
      return unproven(attempt);
    }
    const port = options.ports.sqlite;
    if (!port?.reconcileMigration) return unproven(attempt);
    let observation: Observation | null;
    try {
      observation = await port.reconcileMigration({ job, inputs: {}, artifacts, now });
    } catch (error) {
      return unproven(attempt ?? error);
    }
    const manifest = job.spec.manifest;
    const database = job.spec.database;
    const ledgerTable = job.spec.ledgerTable ?? "_takoform_migrations";
    if (
      observation?.observed?.exists !== true ||
      typeof manifest !== "object" ||
      manifest === null ||
      typeof (manifest as Document).sha256 !== "string" ||
      !DIGEST_RE.test((manifest as Document).sha256 as string) ||
      observation.observed.manifestSha256 !== (manifest as Document).sha256 ||
      typeof database !== "object" ||
      database === null ||
      typeof (database as Document).resourceUid !== "string" ||
      typeof ledgerTable !== "string" ||
      observation.output?.databaseResourceUid !== (database as Document).resourceUid ||
      observation.output.ledgerTable !== ledgerTable ||
      !Number.isSafeInteger(observation.observed.appliedCount) ||
      !(Number(observation.observed.appliedCount) > 0) ||
      observation.output.appliedCount !== observation.observed.appliedCount
    ) {
      return unproven(attempt);
    }
    return recordSuccess(job, observation);
  }

  /** Keep the failure, and leave its cause with the Host for the log. */
  async function recordFailure(
    job: Job,
    failure: Omit<Extract<Evidence, { status: "failed" }>, "status" | "fenced">,
    cause: unknown,
  ): Promise<Evidence> {
    return withCause(
      await receipts.writeReceiptIfAbsent(job.organization, job.operationId, {
        status: "failed",
        fenced: true,
        ...failure,
      }),
      cause,
    );
  }

  return {
    async execute(job, inputs) {
      const existing = await receipts.readReceipt(job.organization, job.operationId);
      if (existing) return existing;

      const fencedGeneration = await receipts.readFence(job.organization, job.resourceUid);
      if (fencedGeneration >= job.generation) {
        if (isMigration(job)) return reconcileMigration(job);
        return recordFailure(
          job,
          { effect: "none", code: "target_unavailable" },
          new Error("This generation is already fenced"),
        );
      }

      let observation: Observation;
      try {
        observation = await runPort(options.ports, { job, inputs, artifacts, now });
      } catch (error) {
        if (error instanceof EdgeV2PortError) {
          if (isMigration(job) && error.effect === "unknown") return reconcileMigration(job, error);
          const message = customerMessage(error.customer?.text, inputs);
          return recordFailure(
            job,
            { effect: error.effect, code: error.code, ...(message ? { message } : {}) },
            error,
          );
        }
        if (isMigration(job)) return reconcileMigration(job, error);
        return withCause({ status: "unknown" }, error);
      }
      return recordSuccess(job, observation);
    },

    async reconcile(job) {
      const existing = await receipts.readReceipt(job.organization, job.operationId);
      if (existing) return existing;
      if (isMigration(job)) return reconcileMigration(job);
      const fencedGeneration = await receipts.readFence(job.organization, job.resourceUid);
      if (fencedGeneration >= job.generation) {
        return recordFailure(
          job,
          { effect: "unknown", code: "target_unavailable" },
          new Error("A lost attempt was replaced by a newer generation"),
        );
      }
      return { status: "unknown" };
    },

    async fence(job) {
      const existing = await receipts.readReceipt(job.organization, job.operationId);
      if (existing) return existing;
      if (isMigration(job)) return reconcileMigration(job);
      await receipts.advanceFence(job.organization, job.resourceUid, job.generation);
      // An attempt without a receipt may have changed anything before it was lost.
      return recordFailure(
        job,
        { effect: "unknown", code: "target_unavailable" },
        new Error("No result before the operation timeout"),
      );
    },

    async observe(organization, resource) {
      const observation = await observePort(options.ports, organization, resource);
      if (typeof observation.observed.exists !== "boolean") {
        throw new Error("Edge v2 observe must return observed.exists boolean");
      }
      return observation;
    },
  };
}
