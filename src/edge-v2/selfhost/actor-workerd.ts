import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { Observation, Resource } from "../../core/model.ts";
import {
  ACTOR_ACTIVE_MIB_SECONDS_METER,
  actorActiveMiBSeconds,
  EDGE_REQUESTS_METER,
  type EdgeV2MeterCollector,
  isMutatingOrDdlSql,
  STORAGE_READS_METER,
  STORAGE_WRITES_METER,
} from "../meters.ts";
import type { ActorExportState, ActorPort, PortContext } from "../ports.ts";
import {
  installTenantSqliteAuthorizer,
  openHardenedSqlite,
  type TenantSqliteGuard,
} from "./sqlite-guard.ts";

const HEX_64_RE = /^[0-9a-f]{64}$/;
const actorIds = new WeakMap<object, string>();

export interface EdgeV2ActorId {
  toString(): string;
  equals(other: EdgeV2ActorId): boolean;
  readonly name?: string;
}

export interface EdgeV2SqlCursor<T = Record<string, unknown>> extends Iterable<T> {
  readonly columnNames: string[];
  readonly rowsRead: number;
  readonly rowsWritten: number;
  next(): { done?: false; value: T } | { done: true; value?: never };
  toArray(): T[];
  one(): T;
  raw<R = unknown[]>(): Iterable<R>;
}

export interface EdgeV2ActorSql {
  exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): EdgeV2SqlCursor<T>;
  readonly databaseSize: number;
}

export interface EdgeV2ActorStorageTransaction extends EdgeV2ActorStorage {
  rollback(): void;
}

export interface EdgeV2ActorStorage {
  get<T = unknown>(key: string): Promise<T | undefined>;
  get<T = unknown>(keys: string[]): Promise<Map<string, T>>;
  put<T = unknown>(key: string, value: T): Promise<void>;
  put<T = unknown>(entries: Record<string, T>): Promise<void>;
  delete(key: string): Promise<boolean>;
  delete(keys: string[]): Promise<number>;
  deleteAll(): Promise<void>;
  list<T = unknown>(options?: {
    prefix?: string;
    start?: string;
    startAfter?: string;
    end?: string;
    limit?: number;
    reverse?: boolean;
  }): Promise<Map<string, T>>;
  transaction<T>(closure: (txn: EdgeV2ActorStorageTransaction) => Promise<T>): Promise<T>;
  transactionSync<T>(closure: () => T): T;
  getAlarm(): Promise<number | null>;
  setAlarm(scheduledTime: number | Date): Promise<void>;
  deleteAlarm(): Promise<void>;
  readonly sql: EdgeV2ActorSql;
}

export interface EdgeV2HibernatableWebSocket {
  readonly id: string;
  send(message: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
}

export interface EdgeV2ActorState {
  readonly id: EdgeV2ActorId;
  readonly storage: EdgeV2ActorStorage;
  blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T>;
  waitUntil(promise: Promise<unknown>): void;
  acceptWebSocket(ws: EdgeV2HibernatableWebSocket, tags?: string[]): void;
  getWebSockets(tag?: string): EdgeV2HibernatableWebSocket[];
  getTags(ws: EdgeV2HibernatableWebSocket): string[];
}

export interface EdgeV2ActorHandler {
  fetch?(request: Request, state: EdgeV2ActorState): Promise<Response> | Response;
  alarm?(state: EdgeV2ActorState): Promise<void> | void;
  webSocketMessage?(
    ws: EdgeV2HibernatableWebSocket,
    message: string | Uint8Array,
    state: EdgeV2ActorState,
  ): Promise<void> | void;
  webSocketClose?(
    ws: EdgeV2HibernatableWebSocket,
    code: number,
    reason: string,
    wasClean: boolean,
    state: EdgeV2ActorState,
  ): Promise<void> | void;
}

export interface EdgeV2ActorStub {
  readonly id: EdgeV2ActorId;
  fetch(input: Request | URL | string, init?: RequestInit): Promise<Response>;
  /** Delivers a due alarm or hibernated WebSocket message through the actor's single-threaded queue. */
  triggerAlarm(): Promise<void>;
  deliverWebSocketMessage(
    ws: EdgeV2HibernatableWebSocket,
    message: string | Uint8Array,
  ): Promise<void>;
  state(): EdgeV2ActorState;
}

export interface EdgeV2ActorNamespace {
  idFromName(name: string): EdgeV2ActorId;
  idFromString(hexId: string): EdgeV2ActorId;
  newUniqueId(): EdgeV2ActorId;
  get(id: EdgeV2ActorId): EdgeV2ActorStub;
  getByName(name: string): EdgeV2ActorStub;
}

function nsHash(org: string, uid: string): string {
  return createHash("sha256").update(`${org}\0${uid}`).digest("hex");
}

function makeActorId(hex: string, name?: string): EdgeV2ActorId {
  const id: EdgeV2ActorId = Object.freeze({
    ...(name !== undefined ? { name } : {}),
    toString() {
      return hex;
    },
    equals(other: EdgeV2ActorId) {
      return typeof other === "object" && other !== null && actorIds.get(other) === hex;
    },
  });
  actorIds.set(id, hex);
  return id;
}

function normalizeSqlBind(v: unknown): SQLInputValue {
  if (v === null) return null;
  if (typeof v === "string" || typeof v === "number") return v;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (v instanceof Uint8Array) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  throw new TypeError(`Unsupported actor SQL bind parameter type: ${typeof v}`);
}

function encodeCursor(lastId: string): string {
  return Buffer.from(lastId, "utf8").toString("base64url");
}

function decodeCursor(cursor: string): string {
  const decoded = Buffer.from(cursor, "base64url").toString("utf8");
  if (encodeCursor(decoded) !== cursor) throw new TypeError("Invalid ActorNamespace cursor");
  return decoded;
}

export interface SelfHostActorOptions {
  readonly rootDir: string;
  readonly meters?: EdgeV2MeterCollector;
  readonly now?: () => number;
  /** Optional check that a live owner Worker is currently attached to the ActorNamespace. */
  readonly hasOwnerWorker?: (organization: string, actorUid: string) => boolean;
}

export interface SelfHostActorPort extends ActorPort {
  classNameFor(organization: string, resourceUid: string): string | null;
  registerHandler(organization: string, resourceUid: string, handler: EdgeV2ActorHandler): void;
  namespace(
    organization: string,
    resourceUid: string,
    handler?: EdgeV2ActorHandler,
    mode?: "owner" | "client",
  ): EdgeV2ActorNamespace;
  createHibernatableSocket(
    onSend?: (msg: string | Uint8Array) => void,
  ): EdgeV2HibernatableWebSocket;
  close(): void;
}

export function createSelfHostActorPort(options: SelfHostActorOptions): SelfHostActorPort {
  const root = join(options.rootDir, "actors");
  mkdirSync(root, { recursive: true });
  const now = options.now ?? Date.now;
  const namespaces = new Map<string, { className: string; dir: string }>();
  const registeredHandlers = new Map<string, EdgeV2ActorHandler>();
  const actorDbs = new Map<string, { db: DatabaseSync; path: string; guard: TenantSqliteGuard }>();
  const actorLocks = new Map<string, Promise<void>>();
  const actorGates = new Map<string, Promise<void>>();
  const actorSockets = new Map<
    string,
    Map<string, { ws: EdgeV2HibernatableWebSocket; tags: string[] }>
  >();
  let txnSeq = 0;

  const nsKey = (org: string, uid: string) => `${org}\0${uid}`;
  const namespaceIdFor = (org: string, uid: string) => `act_${nsHash(org, uid).slice(0, 16)}`;

  const loadNamespace = (org: string, uid: string): { className: string; dir: string } | null => {
    const cached = namespaces.get(nsKey(org, uid));
    if (cached) return cached;
    const nsDir = join(root, nsHash(org, uid));
    const metaPath = join(nsDir, ".namespace.json");
    try {
      const parsed = JSON.parse(readFileSync(metaPath, "utf8")) as { className?: unknown };
      if (typeof parsed.className !== "string") return null;
      const entry = { className: parsed.className, dir: nsDir };
      namespaces.set(nsKey(org, uid), entry);
      return entry;
    } catch {
      return null;
    }
  };

  const openActorDb = (org: string, uid: string, actorId: string, createIfMissing: boolean) => {
    if (!HEX_64_RE.test(actorId)) throw new TypeError("Invalid Actor ID");
    const cacheKey = `${org}\0${uid}\0${actorId}`;
    const existing = actorDbs.get(cacheKey);
    if (existing) return existing;
    const nsDir = join(root, nsHash(org, uid));
    const path = resolve(nsDir, `${actorId}.sqlite`);
    if (dirname(path) !== resolve(nsDir)) throw new TypeError("Invalid Actor path");
    if (!createIfMissing) {
      try {
        statSync(path);
      } catch {
        return null;
      }
    }
    mkdirSync(nsDir, { recursive: true });
    const db = openHardenedSqlite(path);
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA synchronous = NORMAL;");
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec(`
      CREATE TABLE IF NOT EXISTS _actor_kv (
        k TEXT PRIMARY KEY COLLATE BINARY,
        v TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS _actor_meta (
        k TEXT PRIMARY KEY,
        v TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS _actor_ws_attachments (
        ws_id TEXT PRIMARY KEY,
        tags TEXT NOT NULL,
        attachment TEXT
      );
    `);
    let guard: TenantSqliteGuard;
    try {
      guard = installTenantSqliteAuthorizer(db);
    } catch (error) {
      db.close();
      throw error;
    }
    const handle = { db, path, guard };
    actorDbs.set(cacheKey, handle);
    return handle;
  };

  const enqueueActorTurn = async <T>(lockKey: string, fn: () => Promise<T>): Promise<T> => {
    const prev = actorLocks.get(lockKey) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    actorLocks.set(
      lockKey,
      prev.then(() => next),
    );
    await prev;
    try {
      for (;;) {
        const gate = actorGates.get(lockKey);
        if (!gate) break;
        await gate;
      }
      return await fn();
    } finally {
      release();
    }
  };

  const buildActorState = (
    org: string,
    uid: string,
    id: EdgeV2ActorId,
    actorId: string,
  ): EdgeV2ActorState => {
    const handle = openActorDb(org, uid, actorId, true)!;
    const { db, path, guard } = handle;
    const socketKey = `${org}\0${uid}\0${actorId}`;
    const recordRead = (count = 1) => {
      options.meters?.record(org, uid, STORAGE_READS_METER, count, now());
    };
    const recordWrite = (count = 1) => {
      options.meters?.record(org, uid, STORAGE_WRITES_METER, count, now());
    };

    const sql: EdgeV2ActorSql = {
      exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): EdgeV2SqlCursor<T> {
        if (typeof query !== "string" || !query.isWellFormed()) {
          throw new TypeError("SQL query must be a valid UTF-8 string");
        }
        const before = Number(
          (db.prepare("SELECT total_changes() AS n").get() as { n: number | bigint }).n,
        );
        const stmt = db.prepare(query);
        const cols = stmt.columns().map((c) => c.name);
        const params = bindings.map(normalizeSqlBind);
        let rows: T[] = [];
        if (cols.length > 0) {
          rows = (stmt.all(...params) as Record<string, unknown>[]).map((r) => ({ ...r }) as T);
        } else {
          stmt.run(...params);
        }
        const after = Number(
          (db.prepare("SELECT total_changes() AS n").get() as { n: number | bigint }).n,
        );
        const rawChanges = Math.max(0, after - before);
        const rowsWritten = isMutatingOrDdlSql(query) ? Math.max(1, rawChanges) : rawChanges;
        if (rowsWritten > 0) {
          recordWrite(rowsWritten);
          if (rows.length > 0) recordRead(rows.length);
        } else {
          recordRead(Math.max(1, rows.length));
        }
        let cursorIdx = 0;
        return {
          columnNames: cols,
          rowsRead: rows.length,
          rowsWritten,
          next() {
            if (cursorIdx < rows.length) {
              const value = rows[cursorIdx]!;
              cursorIdx += 1;
              return { done: false, value };
            }
            return { done: true };
          },
          toArray() {
            return [...rows];
          },
          one() {
            if (rows.length !== 1) {
              throw new Error(`Expected exactly 1 row, got ${rows.length}`);
            }
            return rows[0]!;
          },
          raw<R = unknown[]>(): Iterable<R> {
            const rawRows = rows.map(
              (row) => cols.map((col) => (row as Record<string, unknown>)[col]) as unknown as R,
            );
            return rawRows;
          },
          [Symbol.iterator]() {
            return rows[Symbol.iterator]();
          },
        };
      },
      get databaseSize() {
        return statSync(path).size;
      },
    };

    const storage: EdgeV2ActorStorage = {
      sql,
      async get(keyOrKeys: string | string[]): Promise<never> {
        recordRead(Array.isArray(keyOrKeys) ? Math.max(1, keyOrKeys.length) : 1);
        if (Array.isArray(keyOrKeys)) {
          const map = new Map<string, unknown>();
          for (const k of keyOrKeys) {
            const row = db.prepare("SELECT v FROM _actor_kv WHERE k = ?").get(k) as
              | { v: string }
              | undefined;
            if (row) map.set(k, JSON.parse(row.v));
          }
          return map as never;
        }
        const row = db.prepare("SELECT v FROM _actor_kv WHERE k = ?").get(keyOrKeys) as
          | { v: string }
          | undefined;
        return (row ? JSON.parse(row.v) : undefined) as never;
      },
      async put(keyOrEntries: string | Record<string, unknown>, value?: unknown) {
        recordWrite(
          typeof keyOrEntries === "string" ? 1 : Math.max(1, Object.keys(keyOrEntries).length),
        );
        if (typeof keyOrEntries === "string") {
          db.prepare(
            "INSERT INTO _actor_kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
          ).run(keyOrEntries, JSON.stringify(value));
          return;
        }
        const stmt = db.prepare(
          "INSERT INTO _actor_kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
        );
        for (const [k, v] of Object.entries(keyOrEntries)) {
          stmt.run(k, JSON.stringify(v));
        }
      },
      async delete(keyOrKeys: string | string[]): Promise<never> {
        recordWrite(Array.isArray(keyOrKeys) ? Math.max(1, keyOrKeys.length) : 1);
        if (Array.isArray(keyOrKeys)) {
          let removed = 0;
          for (const k of keyOrKeys) {
            const info = db.prepare("DELETE FROM _actor_kv WHERE k = ?").run(k);
            removed += Number(info.changes);
          }
          return removed as never;
        }
        const info = db.prepare("DELETE FROM _actor_kv WHERE k = ?").run(keyOrKeys);
        return (Number(info.changes) > 0) as never;
      },
      async deleteAll() {
        recordWrite(1);
        db.exec("DELETE FROM _actor_kv; DELETE FROM _actor_meta;");
      },
      async list<T = unknown>(opts?: {
        prefix?: string;
        start?: string;
        startAfter?: string;
        end?: string;
        limit?: number;
        reverse?: boolean;
      }) {
        recordRead(1);
        const order = opts?.reverse ? "DESC" : "ASC";
        const rows = db.prepare(`SELECT k, v FROM _actor_kv ORDER BY k ${order}`).all() as Array<{
          k: string;
          v: string;
        }>;
        const map = new Map<string, T>();
        for (const row of rows) {
          if (opts?.prefix !== undefined && !row.k.startsWith(opts.prefix)) continue;
          if (opts?.start !== undefined && row.k < opts.start) continue;
          if (opts?.startAfter !== undefined && row.k <= opts.startAfter) continue;
          if (opts?.end !== undefined && row.k >= opts.end) continue;
          map.set(row.k, JSON.parse(row.v) as T);
          if (opts?.limit !== undefined && map.size >= opts.limit) break;
        }
        return map;
      },
      async transaction<T>(
        closure: (txn: EdgeV2ActorStorageTransaction) => Promise<T>,
      ): Promise<T> {
        txnSeq += 1;
        const sp = `actor_txn_${txnSeq}`;
        let rolledBack = false;
        const txn: EdgeV2ActorStorageTransaction = {
          ...storage,
          rollback() {
            rolledBack = true;
          },
        };
        guard.runHost(() => db.exec(`SAVEPOINT ${sp}`));
        try {
          const result = await closure(txn);
          if (rolledBack) {
            guard.runHost(() => {
              db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
              db.exec(`RELEASE SAVEPOINT ${sp}`);
            });
          } else {
            guard.runHost(() => db.exec(`RELEASE SAVEPOINT ${sp}`));
          }
          return result;
        } catch (err) {
          try {
            guard.runHost(() => {
              db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
              db.exec(`RELEASE SAVEPOINT ${sp}`);
            });
          } catch {
            // Ignore rollback error
          }
          throw err;
        }
      },
      transactionSync<T>(closure: () => T): T {
        txnSeq += 1;
        const sp = `actor_txn_sync_${txnSeq}`;
        guard.runHost(() => db.exec(`SAVEPOINT ${sp}`));
        try {
          const result = closure();
          guard.runHost(() => db.exec(`RELEASE SAVEPOINT ${sp}`));
          return result;
        } catch (err) {
          try {
            guard.runHost(() => {
              db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
              db.exec(`RELEASE SAVEPOINT ${sp}`);
            });
          } catch {
            // Ignore
          }
          throw err;
        }
      },
      async getAlarm() {
        const row = db.prepare("SELECT v FROM _actor_meta WHERE k = 'alarm'").get() as
          | { v: string }
          | undefined;
        return row ? Number(row.v) : null;
      },
      async setAlarm(scheduledTime: number | Date) {
        recordWrite(1);
        const ms = scheduledTime instanceof Date ? scheduledTime.getTime() : scheduledTime;
        if (!Number.isFinite(ms)) throw new RangeError("Invalid alarm timestamp");
        db.prepare(
          "INSERT INTO _actor_meta (k, v) VALUES ('alarm', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
        ).run(String(Math.floor(ms)));
      },
      async deleteAlarm() {
        db.prepare("DELETE FROM _actor_meta WHERE k = 'alarm'").run();
      },
    };

    let sockets = actorSockets.get(socketKey);
    if (!sockets) {
      sockets = new Map();
      actorSockets.set(socketKey, sockets);
    }
    const activeSockets = sockets;

    const wrapSocketPersistence = (ws: EdgeV2HibernatableWebSocket, tags: string[]) => {
      db.prepare(
        "INSERT INTO _actor_ws_attachments (ws_id, tags, attachment) VALUES (?, ?, NULL) ON CONFLICT(ws_id) DO UPDATE SET tags = excluded.tags",
      ).run(ws.id, JSON.stringify(tags));
      const origSerialize = ws.serializeAttachment.bind(ws);
      const origDeserialize = ws.deserializeAttachment.bind(ws);
      ws.serializeAttachment = (value: unknown) => {
        origSerialize(value);
        db.prepare("UPDATE _actor_ws_attachments SET attachment = ? WHERE ws_id = ?").run(
          JSON.stringify(value),
          ws.id,
        );
      };
      ws.deserializeAttachment = () => {
        const row = db
          .prepare("SELECT attachment FROM _actor_ws_attachments WHERE ws_id = ?")
          .get(ws.id) as { attachment: string | null } | undefined;
        if (row && row.attachment !== null) return JSON.parse(row.attachment);
        return origDeserialize();
      };
    };

    return {
      id,
      storage,
      async blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T> {
        const prevGate = actorGates.get(socketKey) ?? Promise.resolve();
        let releaseGate!: () => void;
        const myGate = new Promise<void>((resolve) => {
          releaseGate = resolve;
        });
        const chained = prevGate.then(() => myGate);
        actorGates.set(socketKey, chained);
        await prevGate;
        try {
          return await fn();
        } finally {
          releaseGate();
          if (actorGates.get(socketKey) === chained) actorGates.delete(socketKey);
        }
      },
      waitUntil(_promise: Promise<unknown>) {},
      acceptWebSocket(ws: EdgeV2HibernatableWebSocket, tags: string[] = []) {
        const copyTags = [...tags];
        wrapSocketPersistence(ws, copyTags);
        activeSockets.set(ws.id, { ws, tags: copyTags });
      },
      getWebSockets(tag?: string) {
        const out: EdgeV2HibernatableWebSocket[] = [];
        for (const entry of activeSockets.values()) {
          if (tag === undefined || entry.tags.includes(tag)) out.push(entry.ws);
        }
        return out;
      },
      getTags(ws: EdgeV2HibernatableWebSocket) {
        const entry = activeSockets.get(ws.id);
        return entry ? [...entry.tags] : [];
      },
    };
  };

  return {
    classNameFor(organization, resourceUid) {
      return loadNamespace(organization, resourceUid)?.className ?? null;
    },

    registerHandler(organization, resourceUid, handler) {
      registeredHandlers.set(nsKey(organization, resourceUid), handler);
    },

    createHibernatableSocket(onSend) {
      let attachment: unknown = null;
      return {
        id: randomUUID(),
        send(message) {
          onSend?.(message);
        },
        close() {},
        serializeAttachment(value) {
          attachment = structuredClone(value);
        },
        deserializeAttachment() {
          return attachment === null ? null : structuredClone(attachment);
        },
      };
    },

    namespace(
      organization,
      resourceUid,
      handler,
      mode: "owner" | "client" = "owner",
    ): EdgeV2ActorNamespace {
      const idFromName = (name: string): EdgeV2ActorId => {
        const hex = createHash("sha256")
          .update(`${organization}\0${resourceUid}\0${name}`)
          .digest("hex");
        return makeActorId(hex, name);
      };
      const idFromString = (hexId: string): EdgeV2ActorId => {
        if (!HEX_64_RE.test(hexId)) {
          throw new TypeError("Actor ID must be 64 lowercase hexadecimal characters");
        }
        return makeActorId(hexId);
      };
      const newUniqueId = (): EdgeV2ActorId => makeActorId(randomBytes(32).toString("hex"));

      const resolveHandler = () =>
        handler ?? registeredHandlers.get(nsKey(organization, resourceUid));

      const get = (id: EdgeV2ActorId): EdgeV2ActorStub => {
        const actorId = typeof id === "object" && id !== null ? actorIds.get(id) : undefined;
        if (!actorId || !HEX_64_RE.test(actorId)) throw new TypeError("Invalid Actor ID");
        const lockKey = `${organization}\0${resourceUid}\0${actorId}`;
        const state = buildActorState(organization, resourceUid, id, actorId);
        return {
          id,
          state: () => state,
          async fetch(input, init) {
            if (
              mode === "client" &&
              options.hasOwnerWorker &&
              !options.hasOwnerWorker(organization, resourceUid)
            ) {
              return new Response(JSON.stringify({ error: "actor_owner_missing" }), {
                status: 503,
                headers: { "Content-Type": "application/json" },
              });
            }
            const req = input instanceof Request ? input : new Request(input, init);
            return enqueueActorTurn(lockKey, async () => {
              const turnStartMs = now();
              const turnStartPerf = performance.now();
              options.meters?.record(
                organization,
                resourceUid,
                EDGE_REQUESTS_METER,
                1,
                turnStartMs,
              );
              const activeHandler = resolveHandler();
              try {
                if (!activeHandler?.fetch)
                  return new Response("Actor fetch not implemented", { status: 501 });
                return await activeHandler.fetch(req, state);
              } finally {
                const elapsedMs = Math.max(1, Math.ceil(performance.now() - turnStartPerf));
                options.meters?.record(
                  organization,
                  resourceUid,
                  ACTOR_ACTIVE_MIB_SECONDS_METER,
                  actorActiveMiBSeconds([{ activeMillis: elapsedMs, realizedMemoryMb: 128 }]),
                  now(),
                );
              }
            });
          },
          async triggerAlarm() {
            return enqueueActorTurn(lockKey, async () => {
              const alarmMs = await state.storage.getAlarm();
              if (alarmMs === null || alarmMs > now()) return;
              await state.storage.deleteAlarm();
              const turnStartMs = now();
              options.meters?.record(
                organization,
                resourceUid,
                EDGE_REQUESTS_METER,
                1,
                turnStartMs,
              );
              const activeHandler = resolveHandler();
              try {
                if (activeHandler?.alarm) await activeHandler.alarm(state);
              } finally {
                const elapsedMs = Math.max(1, now() - turnStartMs);
                options.meters?.record(
                  organization,
                  resourceUid,
                  ACTOR_ACTIVE_MIB_SECONDS_METER,
                  actorActiveMiBSeconds([{ activeMillis: elapsedMs, realizedMemoryMb: 128 }]),
                  now(),
                );
              }
            });
          },
          async deliverWebSocketMessage(ws, message) {
            return enqueueActorTurn(lockKey, async () => {
              const turnStartMs = now();
              options.meters?.record(
                organization,
                resourceUid,
                EDGE_REQUESTS_METER,
                1,
                turnStartMs,
              );
              const activeHandler = resolveHandler();
              try {
                if (activeHandler?.webSocketMessage) {
                  await activeHandler.webSocketMessage(ws, message, state);
                }
              } finally {
                const elapsedMs = Math.max(1, now() - turnStartMs);
                options.meters?.record(
                  organization,
                  resourceUid,
                  ACTOR_ACTIVE_MIB_SECONDS_METER,
                  actorActiveMiBSeconds([{ activeMillis: elapsedMs, realizedMemoryMb: 128 }]),
                  now(),
                );
              }
            });
          },
        };
      };

      return {
        idFromName,
        idFromString,
        newUniqueId,
        get,
        getByName(name: string) {
          return get(idFromName(name));
        },
      };
    },

    close() {
      for (const h of actorDbs.values()) {
        try {
          h.db.close();
        } catch {
          // Ignore
        }
      }
      actorDbs.clear();
    },

    async create(ctx: PortContext): Promise<Observation> {
      const className = String(ctx.job.spec.className);
      const nsDir = join(root, nsHash(ctx.job.organization, ctx.job.resourceUid));
      mkdirSync(nsDir, { recursive: true });
      writeFileSync(join(nsDir, ".namespace.json"), JSON.stringify({ className }));
      namespaces.set(nsKey(ctx.job.organization, ctx.job.resourceUid), { className, dir: nsDir });
      return {
        observed: { exists: true, className },
        output: {
          namespaceId: namespaceIdFor(ctx.job.organization, ctx.job.resourceUid),
          className,
        },
        observedAt: new Date(ctx.now()).toISOString(),
      };
    },

    async remove(ctx: PortContext): Promise<void> {
      const prefix = `${ctx.job.organization}\0${ctx.job.resourceUid}\0`;
      for (const [k, handle] of actorDbs) {
        if (k.startsWith(prefix)) {
          try {
            handle.db.close();
          } catch {
            // Ignore
          }
          actorDbs.delete(k);
        }
      }
      for (const k of actorSockets.keys()) {
        if (k.startsWith(prefix)) actorSockets.delete(k);
      }
      namespaces.delete(nsKey(ctx.job.organization, ctx.job.resourceUid));
      registeredHandlers.delete(nsKey(ctx.job.organization, ctx.job.resourceUid));
      rmSync(join(root, nsHash(ctx.job.organization, ctx.job.resourceUid)), {
        recursive: true,
        force: true,
      });
    },

    async observe(organization: string, resource: Resource): Promise<Observation> {
      const ns = loadNamespace(organization, resource.uid);
      if (!ns) {
        return {
          observed: { exists: false },
          output: {},
          observedAt: new Date(now()).toISOString(),
        };
      }
      return {
        observed: { exists: true, className: ns.className },
        output: {
          namespaceId: namespaceIdFor(organization, resource.uid),
          className: ns.className,
        },
        observedAt: new Date(now()).toISOString(),
      };
    },

    async exportIndex(organization, resourceUid, cursor, limit) {
      const ns = loadNamespace(organization, resourceUid);
      if (!ns) return null;
      const after = cursor !== null ? decodeCursor(cursor) : null;
      let ids: string[];
      try {
        ids = readdirSync(ns.dir)
          .filter((name) => name.endsWith(".sqlite") && !name.startsWith("."))
          .map((name) => name.slice(0, -".sqlite".length))
          .filter((id) => HEX_64_RE.test(id))
          .sort();
      } catch {
        ids = [];
      }
      const filtered = after !== null ? ids.filter((id) => id > after) : ids;
      const page = filtered.slice(0, limit);
      const hasMore = filtered.length > limit;
      const last = page.at(-1);
      return {
        actors: page.map((actorId) => ({ actorId })),
        nextCursor: hasMore && last !== undefined ? encodeCursor(last) : null,
      };
    },

    async exportActor(organization, resourceUid, actorId): Promise<ActorExportState | null> {
      if (!HEX_64_RE.test(actorId)) return null;
      const handle = openActorDb(organization, resourceUid, actorId, false);
      if (!handle) return null;
      const nsDir = join(root, nsHash(organization, resourceUid));
      const tempPath = join(nsDir, `.export-${randomUUID()}.sqlite`);
      try {
        handle.guard.runHost(
          () => {
            handle.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
            handle.db.exec(`VACUUM INTO '${tempPath.replaceAll("'", "''")}'`);
          },
          { allowAttach: true },
        );
        return {
          contentType: "application/vnd.sqlite3",
          body: new Uint8Array(readFileSync(tempPath)),
        };
      } finally {
        rmSync(tempPath, { force: true });
      }
    },
  };
}
