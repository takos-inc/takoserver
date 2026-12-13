import { createHash } from "node:crypto";
import { mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Store } from "../storage/transaction.ts";
import { get, put, remove, scan, type Transaction } from "../storage/transaction.ts";
import { ActorSqliteStore } from "../sqlite/actor-storage.ts";
import type { EdgeSqlValue, SqlResult, Statement } from "../sqlite/native.ts";
import { createActorNamespaceBinding, type ActorNamespaceBinding } from "./actor-binding.ts";
import {
  beginActorTurn,
  endActorTurn,
  readActorMeter,
  type ActorMeasurement,
  type ActorMeterKind,
} from "./actor-meter.ts";

export type ActorTurn = Readonly<{ signal: AbortSignal }>;
export interface ActorSocket {
  readonly id: string;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  getAttachment(): Uint8Array | null;
  setAttachment(bytes: Uint8Array | null): void;
}
export interface ActorSocketRegistry {
  accept(
    request: Request,
    options?: { protocol?: string; attachment?: Uint8Array },
  ): { response: Response; socket: ActorSocket };
  get(id: string): ActorSocket | null;
  list(): ActorSocket[];
}
export type ActorContext = Readonly<{
  id: string;
  storage: {
    execute(sql: string, params?: EdgeSqlValue[]): Promise<SqlResult>;
    query(sql: string, params?: EdgeSqlValue[]): Promise<SqlResult & { rowsWritten: 0 }>;
    transaction(statements: Statement[]): Promise<{ results: SqlResult[] }>;
  };
  alarm: {
    set(atMillis: number): Promise<void>;
    get(): Promise<number | null>;
    clear(): Promise<void>;
  };
  sockets: ActorSocketRegistry;
}>;
export interface ActorInstance {
  start?(turn: ActorTurn): void | Promise<void>;
  fetch(request: Request, turn: ActorTurn): Response | Promise<Response>;
  alarm(turn: ActorTurn): void | Promise<void>;
  socketMessage(
    socket: ActorSocket,
    data: string | Uint8Array,
    turn: ActorTurn,
  ): void | Promise<void>;
  socketClose(
    socket: ActorSocket,
    event: { code: number; reason: string; wasClean: boolean },
    turn: ActorTurn,
  ): void | Promise<void>;
  socketError(
    socket: ActorSocket,
    event: { code: "transport_error" },
    turn: ActorTurn,
  ): void | Promise<void>;
}
export type ActorConstructor = new (
  context: ActorContext,
  env: Record<string, unknown>,
) => ActorInstance;
export type ActorSelection = Readonly<{
  constructor: ActorConstructor;
  env: Record<string, unknown>;
  versionUid: string;
  namespaceEpoch: number;
  // Recheck immediately before first callback; never replace this selected Version mid-turn.
  isCurrent: () => Promise<boolean>;
  // Physical isolate/process retirement proof. Abort alone is not proof.
  terminate: () => Promise<void>;
}>;
export interface ActorSocketBroker {
  // Listing includes all live and closing sockets with retained attachments before start().
  list(namespaceUid: string, actorId: string): Promise<ActorSocket[]>;
  reserve(
    namespaceUid: string,
    actorId: string,
    request: Request,
    options?: { protocol?: string; attachment?: Uint8Array },
  ): { response: Response; socket: ActorSocket };
  isReserved(response: Response, namespaceUid: string, actorId: string): boolean;
  commit(response: Response): Promise<void>;
  discard(response: Response): Promise<void>;
  closeNamespace(namespaceUid: string, code: 1001 | 1012): Promise<void>;
  count(namespaceUid: string): Promise<number>;
  settleTerminal(namespaceUid: string, actorId: string, socketId: string): Promise<void>;
}
export type ActorRuntimeOptions = {
  organization: string;
  root: string;
  store: Store;
  // Trusted integration ports must validate authorization, epoch and active Deployment.
  select: (namespaceUid: string, actorId: string) => Promise<ActorSelection | null>;
  authorize: (namespaceUid: string, actorId: string, expectedEpoch?: number) => Promise<void>;
  broker: ActorSocketBroker;
  now?: () => number;
};
export type ActorRuntimeObservation = {
  activeActorCount: number;
  pendingAlarmCount: number;
  openSocketCount: number;
};

type AlarmState = { next: number | null; delivering: number | null };
type TurnState = { controller: AbortController; selection: ActorSelection; done: Promise<void> };
const alarmBucket = "actor-alarm-v1";
const err = (name: string) => Object.assign(new Error(name), { name });
const keyOf = (namespaceUid: string, actorId: string) => `${namespaceUid}:${actorId}`;
const validTime = (at: number) => Number.isSafeInteger(at) && at >= 0;
const byteLength = (value: string) => new TextEncoder().encode(value).length;
function socketFacade(raw: ActorSocket): ActorSocket {
  return Object.freeze({
    get id() {
      return raw.id;
    },
    send(data: string | Uint8Array) {
      if (typeof data !== "string" && !(data instanceof Uint8Array))
        throw new TypeError("invalid socket data");
      if ((typeof data === "string" ? byteLength(data) : data.byteLength) > 1_048_576)
        throw err("message_too_large");
      raw.send(data instanceof Uint8Array ? data.slice() : data);
    },
    close(code?: number, reason?: string) {
      const actualCode = code ?? 1000;
      const actualReason = reason ?? "";
      if (
        !Number.isInteger(actualCode) ||
        (actualCode !== 1000 && (actualCode < 3000 || actualCode > 4999)) ||
        typeof actualReason !== "string" ||
        byteLength(actualReason) > 123
      )
        throw err("invalid_close");
      raw.close(actualCode, actualReason);
    },
    getAttachment() {
      const value = raw.getAttachment();
      return value === null ? null : value.slice();
    },
    setAttachment(value: Uint8Array | null) {
      if (value !== null && !(value instanceof Uint8Array))
        throw new TypeError("invalid attachment");
      if (value && value.byteLength > 2048) throw err("attachment_too_large");
      raw.setAttachment(value === null ? null : value.slice());
    },
  });
}

// Accessors are rejected without invoking application code.
export function validActorAbi(value: unknown): value is ActorConstructor {
  if (typeof value !== "function" || !value.prototype) return false;
  for (const name of ["fetch", "alarm", "socketMessage", "socketClose", "socketError"]) {
    let cursor = value.prototype as object | null;
    let descriptor: PropertyDescriptor | undefined;
    while (cursor && cursor !== Object.prototype) {
      descriptor = Object.getOwnPropertyDescriptor(cursor, name);
      if (descriptor) break;
      cursor = Object.getPrototypeOf(cursor) as object | null;
    }
    if (!descriptor || typeof descriptor.value !== "function") return false;
  }
  let cursor = value.prototype as object | null;
  while (cursor && cursor !== Object.prototype) {
    const descriptor = Object.getOwnPropertyDescriptor(cursor, "start");
    if (descriptor) return typeof descriptor.value === "function";
    cursor = Object.getPrototypeOf(cursor) as object | null;
  }
  return true;
}

export class LocalActorRuntime {
  private readonly queues = new Map<string, Promise<void>>();
  private readonly turns = new Map<string, TurnState>();
  private readonly retiring = new Set<string>();
  private readonly now: () => number;
  private lockDirectory(namespaceUid: string): string {
    const name = createHash("sha256").update(this.storageScope(namespaceUid)).digest("hex");
    return join(this.options.root, ".actor-turn-locks", name);
  }
  private async fileLease(file: string): Promise<() => void> {
    const db = new DatabaseSync(file, { timeout: 0 });
    const deadline = Date.now() + 30_000;
    try {
      for (;;) {
        try {
          db.exec("BEGIN IMMEDIATE");
          return () => {
            try {
              db.exec("ROLLBACK");
            } finally {
              db.close();
            }
          };
        } catch (error) {
          if (
            !/SQLITE_(BUSY|LOCKED)|database is locked|database is busy/i.test(
              error instanceof Error ? error.message : String(error),
            )
          )
            throw error;
          if (Date.now() >= deadline) throw err("backend_unavailable");
          await new Promise<void>((resolve) => setTimeout(resolve, 10));
        }
      }
    } catch (error) {
      db.close();
      throw error;
    }
  }
  private processLease(namespaceUid: string, actorId: string): Promise<() => void> {
    const directory = this.lockDirectory(namespaceUid);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const name = createHash("sha256").update(actorId).digest("hex");
    return this.fileLease(join(directory, `${name}.sqlite`));
  }
  private storageScope(namespaceUid: string): string {
    return `${this.options.organization}\0${namespaceUid}`;
  }
  private readonly options: ActorRuntimeOptions;
  constructor(options: ActorRuntimeOptions) {
    this.options = options;
    if (
      !options.organization ||
      !options.root ||
      !options.store ||
      !options.select ||
      !options.authorize ||
      !options.broker
    )
      throw new TypeError("invalid Actor runtime options");
    this.now = options.now ?? Date.now;
  }
  binding(namespaceUid: string): ActorNamespaceBinding {
    return createActorNamespaceBinding({
      namespaceUid,
      dispatch: (id, request) => this.fetch(namespaceUid, id, request),
    });
  }
  private async serialized<T>(
    namespaceUid: string,
    actorId: string,
    work: () => Promise<T>,
  ): Promise<T> {
    const key = keyOf(namespaceUid, actorId);
    const prior = this.queues.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prior.then(() => next);
    this.queues.set(key, tail);
    await prior;
    let unlock: (() => void) | undefined;
    try {
      unlock = await this.processLease(namespaceUid, actorId);
      return await work();
    } finally {
      unlock?.();
      release();
      if (this.queues.get(key) === tail) this.queues.delete(key);
    }
  }
  private async alarmState(key: string): Promise<AlarmState> {
    return (
      (await this.options.store.transact(this.options.organization, function* () {
        return yield* get<AlarmState>(alarmBucket, key);
      })) ?? { next: null, delivering: null }
    );
  }
  private async context(
    namespaceUid: string,
    actorId: string,
    controller: AbortController,
    reservation: { response: Response | null },
    sockets: ActorSocket[],
    namespaceEpoch: number,
    upgradeRequest?: Request,
  ): Promise<{ context: ActorContext; close: () => void }> {
    const sql = ActorSqliteStore.open(this.options.root, this.storageScope(namespaceUid), actorId);
    const key = keyOf(namespaceUid, actorId);
    const check = async () => {
      if (controller.signal.aborted || this.retiring.has(namespaceUid))
        throw err("backend_unavailable");
      await this.options.authorize(namespaceUid, actorId, namespaceEpoch);
      if (controller.signal.aborted || this.retiring.has(namespaceUid))
        throw err("backend_unavailable");
    };
    const registry: ActorSocketRegistry = {
      accept: (request, options) => {
        if (controller.signal.aborted || this.retiring.has(namespaceUid))
          throw err("invalid_upgrade");
        if (
          request !== upgradeRequest ||
          reservation.response ||
          request.headers.get("upgrade")?.toLowerCase() !== "websocket"
        )
          throw err("invalid_upgrade");
        if (options?.protocol) {
          const offered = (request.headers.get("sec-websocket-protocol") ?? "")
            .split(",")
            .map((item) => item.trim());
          if (!offered.includes(options.protocol)) throw err("invalid_upgrade");
        }
        if (options?.attachment && options.attachment.length > 2048)
          throw err("attachment_too_large");
        const upgrade = this.options.broker.reserve(namespaceUid, actorId, request, options);
        reservation.response = upgrade.response;
        return { response: upgrade.response, socket: socketFacade(upgrade.socket) };
      },
      get: (id) => sockets.find((socket) => socket.id === id) ?? null,
      list: () => [...sockets].sort((a, b) => a.id.localeCompare(b.id)),
    };
    const context: ActorContext = Object.freeze({
      id: actorId,
      storage: {
        execute: async (statement: string, params?: EdgeSqlValue[]) => {
          await check();
          return sql.execute(statement, params);
        },
        query: async (statement: string, params?: EdgeSqlValue[]) => {
          await check();
          return sql.query(statement, params);
        },
        transaction: async (statements: Statement[]) => {
          await check();
          return sql.transaction(statements);
        },
      },
      alarm: {
        set: async (atMillis: number) => {
          if (!validTime(atMillis)) throw new TypeError("invalid alarm time");
          await check();
          await this.options.store.transact(
            this.options.organization,
            function* (): Transaction<void> {
              const prior = (yield* get<AlarmState>(alarmBucket, key)) ?? {
                next: null,
                delivering: null,
              };
              yield* put(alarmBucket, key, { ...prior, next: atMillis });
            },
          );
        },
        get: async () => {
          await check();
          return (await this.alarmState(key)).next;
        },
        clear: async () => {
          await check();
          await this.options.store.transact(
            this.options.organization,
            function* (): Transaction<void> {
              const prior = (yield* get<AlarmState>(alarmBucket, key)) ?? {
                next: null,
                delivering: null,
              };
              yield* put(alarmBucket, key, { ...prior, next: null });
            },
          );
        },
      },
      sockets: registry,
    });
    return { context, close: () => sql.close() };
  }
  private async withInstance<T>(
    namespaceUid: string,
    actorId: string,
    event: (
      instance: ActorInstance,
      turn: ActorTurn,
      reservation: { response: Response | null },
      record: (kind: ActorMeterKind) => void,
    ) => Promise<T>,
    upgradeRequest?: Request,
    eventKind?: ActorMeterKind,
  ): Promise<T> {
    if (this.retiring.has(namespaceUid)) throw err("backend_unavailable");
    let selection: ActorSelection | null;
    let sockets: ActorSocket[];
    try {
      await this.options.authorize(namespaceUid, actorId);
      selection = await this.options.select(namespaceUid, actorId);
      sockets = (await this.options.broker.list(namespaceUid, actorId)).map(socketFacade);
    } catch {
      throw err("backend_unavailable");
    }
    if (
      !selection ||
      !validActorAbi(selection.constructor) ||
      !Number.isSafeInteger(selection.namespaceEpoch) ||
      selection.namespaceEpoch < 1 ||
      !(await selection.isCurrent())
    )
      throw err("backend_unavailable");
    await this.options.authorize(namespaceUid, actorId, selection.namespaceEpoch);
    const controller = new AbortController();
    const reservation = { response: null as Response | null };
    const key = keyOf(namespaceUid, actorId);
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    this.turns.set(key, { controller, selection, done });
    let close: (() => void) | undefined;
    let meterId: string | undefined;
    let measurement: ActorMeasurement | null = null;
    try {
      if (this.retiring.has(namespaceUid)) throw err("backend_unavailable");
      const opened = await this.context(
        namespaceUid,
        actorId,
        controller,
        reservation,
        sockets,
        selection.namespaceEpoch,
        upgradeRequest,
      );
      close = opened.close;
      if (
        controller.signal.aborted ||
        this.retiring.has(namespaceUid) ||
        !(await selection.isCurrent())
      )
        throw err("backend_unavailable");
      await this.options.authorize(namespaceUid, actorId, selection.namespaceEpoch);
      meterId = await beginActorTurn(
        this.options.store,
        this.options.organization,
        namespaceUid,
        this.now(),
      );
      // Meter admission may have waited for I/O. Recheck placement and
      // authorization before the first instruction of application code.
      if (!(await selection.isCurrent())) throw err("backend_unavailable");
      await this.options.authorize(namespaceUid, actorId, selection.namespaceEpoch);
      if (controller.signal.aborted || this.retiring.has(namespaceUid))
        throw err("backend_unavailable");
      const events: ActorMeasurement["events"] = [];
      measurement = { startedAt: this.now(), events };
      const context = opened.context;
      const instance = new selection.constructor(context, structuredClone(selection.env));
      const turn: ActorTurn = Object.freeze({ signal: controller.signal });
      if (instance.start) await instance.start(turn);
      if (controller.signal.aborted) throw err("request_aborted");
      if (!(await selection.isCurrent())) throw err("backend_unavailable");
      await this.options.authorize(namespaceUid, actorId, selection.namespaceEpoch);
      if (controller.signal.aborted || this.retiring.has(namespaceUid))
        throw err("backend_unavailable");
      // No storage await between the final grant and invocation. Retain the
      // exact event times and publish them with the completed duration.
      const record = (kind: ActorMeterKind) => {
        events.push({ kind, at: this.now() });
      };
      if (eventKind) record(eventKind);
      return await event(instance, turn, reservation, record);
    } finally {
      if (reservation.response)
        await this.options.broker.discard(reservation.response).catch(() => undefined);
      try {
        await selection.terminate();
        if (meterId)
          await endActorTurn(
            this.options.store,
            this.options.organization,
            namespaceUid,
            meterId,
            this.now(),
            measurement,
          );
      } finally {
        close?.();
        this.turns.delete(key);
        resolveDone();
      }
    }
  }
  async fetch(
    namespaceUid: string,
    actorId: string,
    request: Request,
    allowUpgrade = false,
  ): Promise<Response> {
    let resolveResponse!: (response: Response) => void;
    let rejectResponse!: (error: unknown) => void;
    const responseReady = new Promise<Response>((resolve, reject) => {
      resolveResponse = resolve;
      rejectResponse = reject;
    });
    void this.serialized(namespaceUid, actorId, async () => {
      try {
        await this.withInstance(
          namespaceUid,
          actorId,
          async (instance, turn, reservation, record) => {
            let response: Response;
            try {
              response = await instance.fetch(request, turn);
              if (!(response instanceof Response))
                throw new TypeError("Actor fetch did not return Response");
              if (reservation.response) {
                if (!this.options.broker.isReserved(response, namespaceUid, actorId))
                  throw new TypeError("invalid upgrade response");
                await this.options.broker.commit(response);
                reservation.response = null;
                record("connection");
              }
            } catch {
              if (request.signal.aborted) throw err("request_aborted");
              response = new Response("Internal Server Error", { status: 500 });
            }
            if (!response.body) {
              resolveResponse(response);
              return;
            }
            const reader = response.body.getReader();
            let finished!: () => void;
            const settled = new Promise<void>((resolve) => {
              finished = resolve;
            });
            let complete = false;
            const finish = () => {
              if (!complete) {
                complete = true;
                finished();
              }
            };
            const abort = () => {
              void reader
                .cancel(err("request_aborted"))
                .catch(() => undefined)
                .finally(finish);
            };
            request.signal.addEventListener("abort", abort, { once: true });
            const body = new ReadableStream<Uint8Array>({
              async pull(controller) {
                try {
                  const chunk = await reader.read();
                  if (chunk.done) {
                    controller.close();
                    finish();
                  } else controller.enqueue(chunk.value);
                } catch (error) {
                  controller.error(error);
                  finish();
                }
              },
              async cancel(reason) {
                try {
                  await reader.cancel(reason);
                } finally {
                  finish();
                }
              },
            });
            resolveResponse(
              new Response(body, {
                status: response.status,
                statusText: response.statusText,
                headers: response.headers,
              }),
            );
            try {
              await settled;
            } finally {
              request.signal.removeEventListener("abort", abort);
            }
          },
          allowUpgrade ? request : undefined,
          "fetch",
        );
      } catch (error) {
        if (request.signal.aborted) rejectResponse(err("request_aborted"));
        else if (error instanceof Error && error.name === "backend_unavailable")
          rejectResponse(error);
        else resolveResponse(new Response("Internal Server Error", { status: 500 }));
      }
    });
    return responseReady;
  }
  async socketMessage(
    namespaceUid: string,
    actorId: string,
    socketId: string,
    data: string | Uint8Array,
  ): Promise<void> {
    await this.serialized(namespaceUid, actorId, async () => {
      const sockets = await this.options.broker.list(namespaceUid, actorId);
      const socket = sockets.find((item) => item.id === socketId);
      if (!socket) return;
      if ((typeof data === "string" ? byteLength(data) : data.byteLength) > 1_048_576) {
        socket.close(1009, "");
        return;
      }
      try {
        await this.withInstance(
          namespaceUid,
          actorId,
          async (instance, turn) => {
            await instance.socketMessage(
              socketFacade(socket),
              data instanceof Uint8Array ? data.slice() : data,
              turn,
            );
          },
          undefined,
          "frame",
        );
      } catch {
        socket.close(1011, "");
      }
    });
  }
  async socketClose(
    namespaceUid: string,
    actorId: string,
    socketId: string,
    event: { code: number; reason: string; wasClean: boolean },
  ): Promise<void> {
    await this.serialized(namespaceUid, actorId, async () => {
      const socket = (await this.options.broker.list(namespaceUid, actorId)).find(
        (item) => item.id === socketId,
      );
      if (!socket) return;
      try {
        await this.withInstance(namespaceUid, actorId, async (instance, turn) => {
          await instance.socketClose(socketFacade(socket), event, turn);
        });
      } finally {
        await this.options.broker.settleTerminal(namespaceUid, actorId, socketId);
      }
    });
  }
  async socketError(namespaceUid: string, actorId: string, socketId: string): Promise<void> {
    await this.serialized(namespaceUid, actorId, async () => {
      const socket = (await this.options.broker.list(namespaceUid, actorId)).find(
        (item) => item.id === socketId,
      );
      if (!socket) return;
      try {
        await this.withInstance(namespaceUid, actorId, async (instance, turn) => {
          await instance.socketError(socketFacade(socket), { code: "transport_error" }, turn);
        });
      } finally {
        await this.options.broker.settleTerminal(namespaceUid, actorId, socketId);
      }
    });
  }
  // A due alarm is moved to a separate durable delivery slot. A failing callback
  // leaves that slot intact even if it changed the next scheduled alarm.
  async deliverAlarm(namespaceUid: string, actorId: string): Promise<boolean> {
    return this.serialized(namespaceUid, actorId, async () => {
      const key = keyOf(namespaceUid, actorId);
      const currentTime = this.now();
      const due = await this.options.store.transact(
        this.options.organization,
        function* (): Transaction<boolean> {
          const state = (yield* get<AlarmState>(alarmBucket, key)) ?? {
            next: null,
            delivering: null,
          };
          if (state.delivering === null) {
            if (state.next === null || state.next > currentTime) return false;
            state.delivering = state.next;
            state.next = null;
            yield* put(alarmBucket, key, state);
          }
          return true;
        },
      );
      if (!due) return false;
      try {
        await this.withInstance(
          namespaceUid,
          actorId,
          async (instance, turn) => {
            await instance.alarm(turn);
          },
          undefined,
          "alarm",
        );
        await this.options.store.transact(
          this.options.organization,
          function* (): Transaction<void> {
            const state = yield* get<AlarmState>(alarmBucket, key);
            if (state) yield* put(alarmBucket, key, { ...state, delivering: null });
          },
        );
        return true;
      } catch {
        return false;
      }
    });
  }
  async observe(namespaceUid: string): Promise<ActorRuntimeObservation> {
    const pendingAlarmCount = await this.options.store.transact(
      this.options.organization,
      function* (): Transaction<number> {
        let after: string | null = null,
          count = 0;
        for (;;) {
          const page: { key: string; value: AlarmState }[] = yield* scan<AlarmState>(
            alarmBucket,
            `${namespaceUid}:`,
            after,
            256,
          );
          for (const item of page)
            if (item.value.next !== null || item.value.delivering !== null) count++;
          if (page.length < 256) return count;
          after = page[page.length - 1]?.key ?? null;
        }
      },
    );
    return {
      activeActorCount: [...this.turns.keys()].filter((key) => key.startsWith(`${namespaceUid}:`))
        .length,
      pendingAlarmCount,
      openSocketCount: await this.options.broker.count(namespaceUid),
    };
  }
  /** Trusted meter read, scoped to this runtime's organization and one namespace. */
  meter(namespaceUid: string, from: number, to: number) {
    return readActorMeter(this.options.store, this.options.organization, namespaceUid, from, to);
  }
  async retire(namespaceUid: string): Promise<boolean> {
    this.retiring.add(namespaceUid);
    const turns = [...this.turns.entries()]
      .filter(([key]) => key.startsWith(`${namespaceUid}:`))
      .map(([, value]) => value);
    for (const turn of turns) turn.controller.abort();
    try {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.all(
            turns.map(async (turn) => {
              await turn.selection.terminate();
              await turn.done;
            }),
          ),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(err("retirement_failed")), 30_000);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
      // The management target persists the deletion fence before calling retire.
      // New turns recheck that fence after taking their per-ID lease. Drain every
      // lease file that existed at the fence, including turns in other processes.
      const directory = this.lockDirectory(namespaceUid);
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const files = readdirSync(directory, { withFileTypes: true })
        .filter((entry) => entry.isFile() && /^[a-f0-9]{64}\.sqlite$/.test(entry.name))
        .map((entry) => join(directory, entry.name));
      const unlocks: (() => void)[] = [];
      try {
        for (const file of files) unlocks.push(await this.fileLease(file));
        await this.options.broker.closeNamespace(namespaceUid, 1001);
        ActorSqliteStore.deleteNamespace(this.options.root, this.storageScope(namespaceUid));
        await this.options.store.transact(
          this.options.organization,
          function* (): Transaction<void> {
            let after: string | null = null;
            for (;;) {
              const page: { key: string; value: AlarmState }[] = yield* scan<AlarmState>(
                alarmBucket,
                `${namespaceUid}:`,
                after,
                256,
              );
              for (const item of page) yield* remove(alarmBucket, item.key);
              if (page.length < 256) return;
              after = page[page.length - 1]?.key ?? null;
            }
          },
        );
        return true;
      } finally {
        for (const unlock of unlocks.reverse()) unlock();
      }
    } catch {
      return false;
    }
  }
}
