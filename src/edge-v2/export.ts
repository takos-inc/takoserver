import type { Host } from "../core/host.ts";
import { identifier } from "../core/json.ts";
import type { TargetFailureCode } from "../core/model.ts";
import { dependencyConflict, invalid, notFound, Problem } from "../core/problem.ts";
import type { Route } from "../http/transport.ts";
import {
  EDGE_V2_ACTOR_NAMESPACE_FORM,
  EDGE_V2_KV_NAMESPACE_FORM,
  EDGE_V2_OBJECT_BUCKET_FORM,
  EDGE_V2_SQLITE_DATABASE_FORM,
} from "./catalog.ts";
import {
  type ActorPort,
  type BucketPort,
  EdgeV2PortError,
  type KvExportEntry,
  type KvPort,
  type SqlitePort,
} from "./ports.ts";

export const EDGE_V2_EXPORT_EXTENSION = "https://edge.forms.takoform.com/extensions/export/2.0.0";

const ACTOR_HEX_ID_RE = /^[0-9a-f]{64}$/;

const EXPORT_UNAVAILABLE_CODES: ReadonlySet<TargetFailureCode> = new Set([
  "target_unavailable",
  "backend_unavailable",
  "database_busy",
]);

export interface EdgeV2ExportPorts {
  readonly sqlite?: Pick<SqlitePort, "exportSnapshot">;
  readonly kv?: Pick<KvPort, "exportPage">;
  readonly bucket?: Pick<BucketPort, "exportIndex" | "exportObject">;
  readonly actor?: Pick<ActorPort, "exportIndex" | "exportActor">;
}

function parseExportCursor(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  if (raw.length === 0 || raw.length > 4096 || !/^[A-Za-z0-9_-]+$/.test(raw)) invalid();
  return raw;
}

async function runExportCall<T>(
  fn: () => Promise<T>,
  options?: { readonly validateCursor?: boolean },
): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (options?.validateCursor && err instanceof TypeError && /cursor/i.test(err.message)) {
      invalid();
    }
    if (err instanceof EdgeV2PortError) {
      if (EXPORT_UNAVAILABLE_CODES.has(err.code)) {
        throw new Problem(503, "temporarily-unavailable");
      }
      if (err.code === "dependency_conflict") {
        dependencyConflict();
      }
    }
    throw err;
  }
}

/** Divisible by three, so that only the last piece of a value has padding. */
const BASE64_BYTES = 0x6000;

async function* base64(value: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = value.getReader();
  const held = new Uint8Array(BASE64_BYTES);
  let used = 0;
  try {
    for (;;) {
      const { done, value: bytes } = await reader.read();
      if (done) break;
      for (let at = 0; at < bytes.byteLength; ) {
        const part = bytes.subarray(at, at + BASE64_BYTES - used);
        held.set(part, used);
        used += part.byteLength;
        at += part.byteLength;
        if (used < BASE64_BYTES) break;
        yield btoa(String.fromCharCode(...held));
        used = 0;
      }
    }
    if (used > 0) yield btoa(String.fromCharCode(...held.subarray(0, used)));
  } finally {
    // Ends the source when the reader of the export went away.
    await reader.cancel().catch(() => undefined);
  }
}

async function* lines(entries: readonly KvExportEntry[]): AsyncGenerator<string> {
  for (const { key, valueBase64, metadata, expiration } of entries) {
    yield `{"key":${JSON.stringify(key)},"valueBase64":"`;
    if (typeof valueBase64 === "string") yield valueBase64;
    else yield* base64(valueBase64);
    yield `","metadata":${JSON.stringify(metadata ?? null)},"expiration":${JSON.stringify(expiration)}}\n`;
  }
}

function ndjson(entries: readonly KvExportEntry[]): string | ReadableStream<Uint8Array> {
  if (entries.every(({ valueBase64 }) => typeof valueBase64 === "string"))
    return entries.map((entry) => `${JSON.stringify(entry)}\n`).join("");
  const text = lines(entries);
  const utf8 = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await text.next();
      if (done) controller.close();
      else controller.enqueue(utf8.encode(value));
    },
    async cancel() {
      await text.return(undefined);
    },
  });
}

function parseExportLimit(raw: string | undefined): number {
  if (raw === undefined) return 1000;
  if (!/^[1-9][0-9]{0,3}$/.test(raw)) invalid();
  const limit = Number(raw);
  if (limit < 1 || limit > 1000) invalid();
  return limit;
}

const HTTP_METADATA_HEADER_MAP: Readonly<Record<string, string>> = {
  contentType: "Content-Type",
  contentLanguage: "Content-Language",
  contentDisposition: "Content-Disposition",
  contentEncoding: "Content-Encoding",
  cacheControl: "Cache-Control",
  cacheExpiry: "Expires",
};

/**
 * Self-contained read-only Exit Grace export route `GET {root}/ext/edge-v2/export/:uid`.
 * Uses `host.read(principal, uid)` so it inherits Principal auth/authorization/isolation
 * and never requires `PUT {root}/resources/{uid}` during write-restricted exit grace.
 */
export function createEdgeV2ExportRoutes(host: Host, ports: EdgeV2ExportPorts): Route[] {
  return [
    {
      method: "GET",
      path: "/ext/edge-v2/export/:uid",
      query: ["cursor", "limit", "key", "actorId"],
      handle: async (ctx) => {
        if (!ctx.principal) throw new Problem(401, "unauthenticated");
        const uid = ctx.params.uid;
        if (!identifier(uid)) invalid();

        const resource = await host.read(ctx.principal, uid);
        if (!resource.confirmed) dependencyConflict();
        const org = ctx.principal.organization;

        switch (resource.form) {
          case EDGE_V2_SQLITE_DATABASE_FORM: {
            if (
              ctx.query.cursor !== undefined ||
              ctx.query.limit !== undefined ||
              ctx.query.key !== undefined ||
              ctx.query.actorId !== undefined
            ) {
              invalid();
            }
            if (!ports.sqlite) throw new Problem(503, "temporarily-unavailable");
            const sqlitePort = ports.sqlite;
            const snapshot = await runExportCall(() => sqlitePort.exportSnapshot(org, uid));
            if (!snapshot) notFound();
            return {
              status: 200,
              rawBody: snapshot,
              headers: {
                "Content-Type": "application/vnd.sqlite3",
                "Cache-Control": "no-store",
              },
            };
          }

          case EDGE_V2_KV_NAMESPACE_FORM: {
            if (ctx.query.key !== undefined || ctx.query.actorId !== undefined) invalid();
            if (!ports.kv) throw new Problem(503, "temporarily-unavailable");
            const cursor = parseExportCursor(ctx.query.cursor);
            const limit = parseExportLimit(ctx.query.limit);
            const kvPort = ports.kv;
            const page = await runExportCall(() => kvPort.exportPage(org, uid, cursor, limit), {
              validateCursor: true,
            });
            if (!page) notFound();
            const headers: Record<string, string> = {
              "Content-Type": "application/x-ndjson; charset=utf-8",
              "Cache-Control": "no-store",
            };
            if (page.nextCursor !== null) headers["X-Next-Cursor"] = page.nextCursor;
            return { status: 200, rawBody: ndjson(page.entries), headers };
          }

          case EDGE_V2_OBJECT_BUCKET_FORM: {
            if (ctx.query.actorId !== undefined) invalid();
            if (!ports.bucket) throw new Problem(503, "temporarily-unavailable");
            const bucketPort = ports.bucket;
            if (ctx.query.key !== undefined) {
              if (ctx.query.cursor !== undefined || ctx.query.limit !== undefined) invalid();
              if (ctx.query.key.length === 0 || !ctx.query.key.isWellFormed()) invalid();
              const objectKey = ctx.query.key;
              const obj = await runExportCall(() => bucketPort.exportObject(org, uid, objectKey));
              if (!obj) notFound();
              const headers: Record<string, string> = {
                ETag: obj.etag,
                "Content-Length": String(obj.size),
                "Content-Type": "application/octet-stream",
              };
              if (obj.httpMetadata) {
                for (const [metaKey, metaValue] of Object.entries(obj.httpMetadata)) {
                  const headerName = HTTP_METADATA_HEADER_MAP[metaKey];
                  if (headerName && typeof metaValue === "string" && !/[\r\n]/.test(metaValue)) {
                    headers[headerName] = metaValue;
                  }
                }
              }
              headers["Cache-Control"] = "no-store";
              return { status: 200, rawBody: obj.body, headers };
            }
            const cursor = parseExportCursor(ctx.query.cursor);
            const limit = parseExportLimit(ctx.query.limit);
            const page = await runExportCall(
              () => bucketPort.exportIndex(org, uid, cursor, limit),
              {
                validateCursor: true,
              },
            );
            if (!page) notFound();
            return {
              status: 200,
              body: { objects: page.objects, nextCursor: page.nextCursor },
              headers: { "Cache-Control": "no-store" },
            };
          }

          case EDGE_V2_ACTOR_NAMESPACE_FORM: {
            if (ctx.query.key !== undefined) invalid();
            if (!ports.actor) throw new Problem(503, "temporarily-unavailable");
            const actorPort = ports.actor;
            if (ctx.query.actorId !== undefined) {
              if (ctx.query.cursor !== undefined || ctx.query.limit !== undefined) invalid();
              if (!ACTOR_HEX_ID_RE.test(ctx.query.actorId)) invalid();
              const actorId = ctx.query.actorId;
              const actorState = await runExportCall(() =>
                actorPort.exportActor(org, uid, actorId),
              );
              if (!actorState) notFound();
              return {
                status: 200,
                rawBody: actorState.body,
                headers: {
                  "Content-Type": actorState.contentType,
                  "Cache-Control": "no-store",
                },
              };
            }
            const cursor = parseExportCursor(ctx.query.cursor);
            const limit = parseExportLimit(ctx.query.limit);
            const page = await runExportCall(() => actorPort.exportIndex(org, uid, cursor, limit), {
              validateCursor: true,
            });
            if (!page) notFound();
            return {
              status: 200,
              body: { actors: page.actors, nextCursor: page.nextCursor },
              headers: { "Cache-Control": "no-store" },
            };
          }

          default:
            invalid();
        }
      },
    },
  ];
}
