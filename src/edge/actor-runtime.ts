import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ActorSqliteStore } from "../sqlite/actor-storage.ts";
import type { EdgeSqlValue, SqlResult, Statement } from "../sqlite/native.ts";
import type { Store } from "../storage/transaction.ts";
import { get, put, remove, scan, type Transaction } from "../storage/transaction.ts";
import { type ActorNamespaceBinding, createActorNamespaceBinding } from "./actor-binding.ts";
import {
  type ActorExecution,
  type ActorFundedCommitProof,
  claimActorExecution,
  drainActorExecutions,
  markActorFundedCommit,
  noActorSelected,
  observedActorCount,
  type RecoverActorExecution,
  type RecoverFundedUpgrade,
  recordActorStop,
  resolveActorFundedCommit,
  stageActorCompletion,
} from "./actor-execution.ts";
import {
  ACTOR_CALLBACK_MS,
  ACTOR_START_MS,
  ActorDeadline,
  runActorPhase,
  watchActorTurn,
} from "./actor-limits.ts";

export type {
  ActorExecution,
  ActorFundedCommitProof,
  ActorTerminationProof,
  RecoverActorExecution,
} from "./actor-execution.ts";

import {
  type ActorMeasurement,
  type ActorMeterKind,
  type ActorRequestBudgetFor,
  type ActorRequestPermit,
  actorStorageAllowance,
  actorStoragePolicy,
  checkActorStorageLimit,
  closeActorMeter,
  closeActorStorage,
  closeFundedActorRequests,
  consumeActorRequest,
  ensureActorStorage,
  hasActorStorageMeter,
  openBucket,
  preflightActorRequest,
  readActorMeter,
  recheckActorRequest,
  retireActorStorage,
  setActorStorageBytes,
  startActorStorage,
  updateActorStorage,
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
  // Only the executor can signal the 30 s active CPU limit.
  cpuExhausted?: AbortSignal;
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
  // Required for paid upgrades. The broker fences expiry at the physical
  // commit instant and returns the original timestamp or proven no effect.
  commitFunded?(
    response: Response,
    execution: ActorExecution,
    permit: ActorRequestPermit,
  ): Promise<ActorFundedCommitProof>;
  // Query the durable original effect after an uncertain reply. Never commit here.
  lookupFunded?: RecoverFundedUpgrade;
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
  select: (
    namespaceUid: string,
    actorId: string,
    execution: ActorExecution,
  ) => Promise<ActorSelection | null>;
  recover?: RecoverActorExecution;
  authorize: (namespaceUid: string, actorId: string, expectedEpoch?: number) => Promise<void>;
  broker: ActorSocketBroker;
  now?: () => number;
  requestBudgetFor?: ActorRequestBudgetFor;
  /** Optional durable actor-storage-byte-seconds/1.0.0 capacity limit for this runtime. */
  storageMeter?: { maximumBytes: number };
};
export type ActorRuntimeObservation = {
  activeActorCount: number;
  pendingAlarmCount: number;
  openSocketCount: number;
};

type AlarmState = { next: number | null; delivering: number | null };
type UpgradeReservation = {
  response: Response | null;
  execution: ActorExecution;
  primaryPermit?: ActorRequestPermit | null;
  measurement?: ActorMeasurement;
  paidUpgrade?: "pending" | "resolved";
  markDraining: () => void;
};
type TurnState = {
  ticket: ActorExecution;
  controller: AbortController;
  terminate: () => Promise<number>;
  done: Promise<void>;
  draining: boolean;
};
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
    const deadline = this.now() + 30_000;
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
          if (this.now() >= deadline) throw err("backend_unavailable");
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
  private namespaceStorageDirectory(namespaceUid: string): string {
    const name = createHash("sha256").update(this.storageScope(namespaceUid)).digest("hex");
    return join(this.options.root, name);
  }
  private measureSqliteFile(file: string): number {
    const main = statSync(file, { throwIfNoEntry: false })?.size ?? 0;
    const wal = statSync(`${file}-wal`, { throwIfNoEntry: false })?.size ?? 0;
    return main + wal;
  }
  private async hasStorageMetering(namespaceUid: string): Promise<boolean> {
    if (this.options.storageMeter !== undefined) return true;
    return this.options.store.transact(this.options.organization, () =>
      hasActorStorageMeter(namespaceUid),
    );
  }
  private async recordActorFileStorage(
    namespaceUid: string,
    actorKey: string,
    file: string,
  ): Promise<void> {
    const maxBytes = this.options.storageMeter?.maximumBytes;
    const now = this.now;
    const bytes = this.measureSqliteFile(file);
    await this.options.store.transact(this.options.organization, function* (): Transaction<void> {
      const at = now();
      if (maxBytes !== undefined) yield* ensureActorStorage(namespaceUid, at, maxBytes);
      yield* updateActorStorage(namespaceUid, actorKey, at, bytes);
    });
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
    if (options.storageMeter !== undefined)
      checkActorStorageLimit(options.storageMeter.maximumBytes);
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
    actorKey: string,
    storageMetered: boolean,
    controller: AbortController,
    reservation: { response: Response | null },
    sockets: ActorSocket[],
    namespaceEpoch: number,
    upgradeRequest?: Request,
  ): Promise<{ context: ActorContext; file: string; close: () => void }> {
    let sql = ActorSqliteStore.open(this.options.root, this.storageScope(namespaceUid), actorId);
    const file = sql.file;
    const key = keyOf(namespaceUid, actorId);
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      sql.close();
    };
    const reopen = () => {
      sql = ActorSqliteStore.open(this.options.root, this.storageScope(namespaceUid), actorId);
      closed = false;
    };
    const runMeteredWrite = async <R>(work: () => Promise<R>): Promise<R> => {
      if (!storageMetered) return work();
      const maxBytes = this.options.storageMeter?.maximumBytes;
      const now = this.now;
      const allowed = await this.options.store.transact(
        this.options.organization,
        function* (): Transaction<number | null> {
          const at = now();
          if (maxBytes !== undefined) yield* ensureActorStorage(namespaceUid, at, maxBytes);
          return yield* actorStorageAllowance(namespaceUid, actorKey);
        },
      );
      if (allowed === null) return work();
      const mainBak = `${file}.bak`;
      const walFile = `${file}-wal`;
      const shmFile = `${file}-shm`;
      const walBak = `${walFile}.bak`;
      const hadMain = existsSync(file);
      const hadWal = existsSync(walFile);
      if (hadMain) copyFileSync(file, mainBak);
      if (hadWal) copyFileSync(walFile, walBak);
      const restoreBackup = () => {
        close();
        rmSync(shmFile, { force: true });
        if (hadMain) copyFileSync(mainBak, file);
        else rmSync(file, { force: true });
        if (hadWal) copyFileSync(walBak, walFile);
        else rmSync(walFile, { force: true });
        reopen();
      };
      try {
        const result = await work();
        const afterBytes = this.measureSqliteFile(file);
        if (afterBytes <= allowed) {
          try {
            await this.recordActorFileStorage(namespaceUid, actorKey, file);
            return result;
          } catch (error) {
            if (!(error instanceof Error) || error.name !== "storage_full") throw error;
          }
        }
        // Force a WAL checkpoint before declaring capacity overflow so harmless WAL frames
        // on in-place updates do not trigger false positives.
        close();
        try {
          await this.recordActorFileStorage(namespaceUid, actorKey, file);
          reopen();
          return result;
        } catch (error) {
          if (error instanceof Error && error.name === "storage_full") {
            restoreBackup();
            throw err("storage_full");
          }
          reopen();
          throw error;
        }
      } finally {
        rmSync(mainBak, { force: true });
        rmSync(walBak, { force: true });
      }
    };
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
          return runMeteredWrite(() => sql.execute(statement, params));
        },
        query: async (statement: string, params?: EdgeSqlValue[]) => {
          await check();
          return sql.query(statement, params);
        },
        transaction: async (statements: Statement[]) => {
          await check();
          return runMeteredWrite(() => sql.transaction(statements));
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
    return { context, file, close };
  }
  private async withInstance<T>(
    namespaceUid: string,
    actorId: string,
    event: (
      instance: ActorInstance,
      turn: ActorTurn,
      reservation: UpgradeReservation,
      record: (kind: ActorMeterKind) => void,
    ) => Promise<T>,
    upgradeRequest?: Request,
    eventKind?: ActorMeterKind,
    caller?: { signal: AbortSignal; timeout: () => void },
  ): Promise<T> {
    if (caller?.signal.aborted) throw err("request_aborted");
    if (this.retiring.has(namespaceUid)) throw err("backend_unavailable");
    const { store, organization, recover } = this.options;
    const key = keyOf(namespaceUid, actorId);
    let selection: ActorSelection;
    let ticket: ActorExecution;
    try {
      await this.options.authorize(namespaceUid, actorId);
      if (eventKind)
        await preflightActorRequest(
          store,
          organization,
          namespaceUid,
          this.now,
          this.options.requestBudgetFor,
        );
      ticket = await claimActorExecution(
        store,
        organization,
        namespaceUid,
        actorId,
        this.now,
        recover,
        this.options.broker.lookupFunded?.bind(this.options.broker),
      );
      // A null result proves no context exists. A thrown open can have a
      // physical effect, so only a matching operator proof can clear it.
      try {
        await this.options.authorize(namespaceUid, actorId);
        if (this.retiring.has(namespaceUid) || caller?.signal.aborted)
          throw err("backend_unavailable");
      } catch {
        await noActorSelected(store, ticket, this.now());
        throw err("backend_unavailable");
      }
      const candidate = await this.options.select(namespaceUid, actorId, ticket);
      if (!candidate) {
        await noActorSelected(store, ticket, this.now());
        throw err("backend_unavailable");
      }
      selection = candidate;
    } catch {
      throw err("backend_unavailable");
    }
    const controller = new AbortController();
    const unwatch = watchActorTurn(
      controller,
      caller?.signal,
      selection.cpuExhausted,
      caller?.timeout,
    );
    const { promise: done, resolve: resolveDone } = Promise.withResolvers<void>();
    let stop: Promise<number> | undefined;
    const terminate = () =>
      (stop ??= Promise.resolve().then(async () => {
        await selection.terminate();
        return this.now();
      }));
    const turnState: TurnState = { ticket, controller, terminate, done, draining: false };
    const reservation: UpgradeReservation = {
      response: null,
      execution: ticket,
      markDraining: () => {
        turnState.draining = true;
      },
    };
    // Cancellation must reach the physical owner even when the subsequent
    // journal write is slow. The same promise is awaited before release.
    const stopOnAbort = () => {
      void terminate().catch(() => undefined);
    };
    controller.signal.addEventListener("abort", stopOnAbort, { once: true });
    if (controller.signal.aborted) stopOnAbort();
    this.turns.set(key, turnState);
    let close: (() => void) | undefined;
    let sqlFile: string | undefined;
    let storageMetered = false;
    let measurement: ActorMeasurement | null = null;
    try {
      let sockets: ActorSocket[];
      try {
        if (
          !validActorAbi(selection.constructor) ||
          !Number.isSafeInteger(selection.namespaceEpoch) ||
          selection.namespaceEpoch < 1 ||
          !(await selection.isCurrent())
        )
          throw err("backend_unavailable");
        await this.options.authorize(namespaceUid, actorId, selection.namespaceEpoch);
        sockets = (await this.options.broker.list(namespaceUid, actorId)).map(socketFacade);
      } catch {
        throw err("backend_unavailable");
      }
      if (controller.signal.aborted || this.retiring.has(namespaceUid))
        throw err("backend_unavailable");
      storageMetered = await this.hasStorageMetering(namespaceUid);
      const opened = await this.context(
        namespaceUid,
        actorId,
        ticket.actorKey,
        storageMetered,
        controller,
        reservation,
        sockets,
        selection.namespaceEpoch,
        upgradeRequest,
      );
      close = opened.close;
      sqlFile = opened.file;
      if (
        controller.signal.aborted ||
        this.retiring.has(namespaceUid) ||
        !(await selection.isCurrent())
      )
        throw err("backend_unavailable");
      await this.options.authorize(namespaceUid, actorId, selection.namespaceEpoch);
      if (controller.signal.aborted || this.retiring.has(namespaceUid))
        throw err("backend_unavailable");
      const primaryPermit = eventKind
        ? await consumeActorRequest(
            store,
            organization,
            namespaceUid,
            ticket.executionId,
            eventKind,
            this.now,
            this.options.requestBudgetFor,
          )
        : null;
      reservation.primaryPermit = primaryPermit;
      if (
        primaryPermit &&
        (this.now() < primaryPermit.admittedAt || this.now() >= primaryPermit.expiresAt)
      )
        throw err("backend_unavailable");
      const events: ActorMeasurement["events"] = [];
      measurement = { startedAt: this.now(), events };
      reservation.measurement = measurement;
      const context = opened.context;
      const turn: ActorTurn = Object.freeze({ signal: controller.signal });
      const instance = await runActorPhase(controller, ACTOR_START_MS, async () => {
        const actor = new selection.constructor(context, structuredClone(selection.env));
        if (actor.start) await actor.start(turn);
        return actor;
      });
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
      if (eventKind && primaryPermit)
        await recheckActorRequest(
          store,
          organization,
          namespaceUid,
          ticket.executionId,
          eventKind,
          primaryPermit,
          this.now,
          this.options.requestBudgetFor,
        );
      return await runActorPhase(
        controller,
        eventKind === "fetch" ? null : ACTOR_CALLBACK_MS,
        async () => {
          if (eventKind) {
            const at = this.now();
            if (primaryPermit && (at < primaryPermit.admittedAt || at >= primaryPermit.expiresAt))
              throw err("backend_unavailable");
            events.push({
              kind: eventKind,
              at,
              ...(primaryPermit ? { permit: primaryPermit } : {}),
            });
          }
          return event(instance, turn, reservation, record);
        },
      );
    } finally {
      turnState.draining = true;
      unwatch();
      controller.signal.removeEventListener("abort", stopOnAbort);
      controller.abort();
      try {
        // Persist the facts before relinquishing the execution. A failure
        // to save them still has to terminate the child. Neither failure
        // releases the durable reservation for the next owner.
        let stoppedAt: number;
        try {
          if (!reservation.paidUpgrade) await stageActorCompletion(store, ticket, measurement);
        } finally {
          try {
            if (reservation.response) await this.options.broker.discard(reservation.response);
          } finally {
            stoppedAt = await terminate();
          }
        }
        close?.();
        try {
          if (storageMetered && sqlFile)
            await this.recordActorFileStorage(namespaceUid, ticket.actorKey, sqlFile);
        } finally {
          if (reservation.paidUpgrade !== "pending")
            await recordActorStop(store, ticket, stoppedAt, this.now());
        }
      } finally {
        try {
          close?.();
        } finally {
          this.turns.delete(key);
          resolveDone();
        }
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
    const onCancel = () => rejectResponse(err("request_aborted"));
    if (request.signal.aborted) throw err("request_aborted");
    request.signal.addEventListener("abort", onCancel, { once: true });
    void this.serialized(namespaceUid, actorId, async () => {
      try {
        await this.withInstance(
          namespaceUid,
          actorId,
          async (instance, turn, reservation, record) => {
            let response: Response;
            try {
              response = await instance.fetch(request, turn);
              turn.signal.throwIfAborted();
              if (!(response instanceof Response))
                throw new TypeError("Actor fetch did not return Response");
              if (reservation.response) {
                if (!this.options.broker.isReserved(response, namespaceUid, actorId))
                  throw new TypeError("invalid upgrade response");
                const fundedCommit = this.options.broker.commitFunded?.bind(this.options.broker);
                if (reservation.primaryPermit && !fundedCommit) throw err("backend_unavailable");
                if (reservation.primaryPermit)
                  await recheckActorRequest(
                    this.options.store,
                    this.options.organization,
                    namespaceUid,
                    reservation.execution.executionId,
                    "fetch",
                    reservation.primaryPermit,
                    this.now,
                    this.options.requestBudgetFor,
                  );
                const connectionPermit = await consumeActorRequest(
                  this.options.store,
                  this.options.organization,
                  namespaceUid,
                  reservation.execution.executionId,
                  "connection",
                  this.now,
                  this.options.requestBudgetFor,
                );
                if (
                  reservation.primaryPermit &&
                  connectionPermit?.holdId !== reservation.primaryPermit.holdId
                )
                  throw err("backend_unavailable");
                if (
                  connectionPermit &&
                  (this.now() < connectionPermit.admittedAt ||
                    this.now() >= connectionPermit.expiresAt)
                )
                  throw err("backend_unavailable");
                if (connectionPermit) {
                  if (!fundedCommit || !reservation.measurement) throw err("backend_unavailable");
                  const { execution, measurement } = reservation;
                  const { store, organization, requestBudgetFor } = this.options;
                  reservation.paidUpgrade = "pending";
                  await markActorFundedCommit(
                    store,
                    execution,
                    connectionPermit,
                    measurement,
                    this.now,
                  );
                  let submittedAt: number;
                  try {
                    await recheckActorRequest(
                      store,
                      organization,
                      namespaceUid,
                      execution.executionId,
                      "connection",
                      connectionPermit,
                      this.now,
                      requestBudgetFor,
                    );
                    turn.signal.throwIfAborted();
                    submittedAt = this.now();
                    if (
                      this.retiring.has(namespaceUid) ||
                      !validTime(submittedAt) ||
                      submittedAt < connectionPermit.admittedAt ||
                      submittedAt >= connectionPermit.expiresAt
                    )
                      throw err("backend_unavailable");
                  } catch (error) {
                    // This is the sole path that can prove non-submission locally.
                    await resolveActorFundedCommit(
                      store,
                      execution,
                      {
                        kind: "not-committed",
                        execution,
                        permit: connectionPermit,
                      },
                      this.now,
                    );
                    reservation.paidUpgrade = "resolved";
                    throw error;
                  }
                  // There is no await from the last admission check to handoff.
                  const proof = await fundedCommit(response, execution, connectionPermit);
                  const resolved = await resolveActorFundedCommit(
                    store,
                    execution,
                    proof,
                    this.now,
                    submittedAt,
                  );
                  reservation.paidUpgrade = "resolved";
                  if (resolved.kind !== "committed") throw err("backend_unavailable");
                  reservation.response = null;
                  turn.signal.throwIfAborted();
                } else {
                  await this.options.broker.commit(response);
                  turn.signal.throwIfAborted();
                  reservation.response = null;
                  record("connection");
                }
              }
            } catch {
              turn.signal.throwIfAborted();
              if (request.signal.aborted) throw err("request_aborted");
              response = new Response("Internal Server Error", { status: 500 });
            }
            if (!response.body) {
              reservation.markDraining();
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
                reservation.markDraining();
                finished();
              }
            };
            let stream!: ReadableStreamDefaultController<Uint8Array>;
            const abort = () => {
              if (complete) return;
              const failure = err(request.signal.aborted ? "request_aborted" : "response_aborted");
              stream.error(failure);
              void reader
                .cancel(failure)
                .catch(() => undefined)
                .finally(finish);
            };
            const body = new ReadableStream<Uint8Array>({
              start(controller) {
                stream = controller;
              },
              async pull(controller) {
                try {
                  const chunk = await reader.read();
                  if (chunk.done) {
                    controller.close();
                    finish();
                  } else controller.enqueue(chunk.value);
                } catch {
                  controller.error(
                    err(request.signal.aborted ? "request_aborted" : "response_aborted"),
                  );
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
            turn.signal.addEventListener("abort", abort, { once: true });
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
              turn.signal.removeEventListener("abort", abort);
            }
          },
          allowUpgrade ? request : undefined,
          "fetch",
          {
            signal: request.signal,
            timeout: () => resolveResponse(new Response("Gateway Timeout", { status: 504 })),
          },
        );
      } catch (error) {
        if (request.signal.aborted) onCancel();
        else if (error instanceof ActorDeadline)
          resolveResponse(new Response("Gateway Timeout", { status: 504 }));
        else if (error instanceof Error && error.name === "backend_unavailable")
          rejectResponse(error);
        else resolveResponse(new Response("Internal Server Error", { status: 500 }));
      }
    }).catch(() => rejectResponse(err("backend_unavailable")));
    try {
      return await responseReady;
    } finally {
      request.signal.removeEventListener("abort", onCancel);
    }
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
    const local = new Set(
      [...this.turns.values()]
        .filter(({ ticket }) => ticket.namespaceUid === namespaceUid)
        .map(({ ticket }) => ticket.executionId),
    );
    const { activeActorCount, pendingAlarmCount } = await this.options.store.transact(
      this.options.organization,
      function* (): Transaction<{ activeActorCount: number; pendingAlarmCount: number }> {
        const activeActorCount = yield* observedActorCount(namespaceUid, local);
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
          if (page.length < 256) return { activeActorCount, pendingAlarmCount: count };
          after = page[page.length - 1]?.key ?? null;
        }
      },
    );
    return {
      activeActorCount,
      pendingAlarmCount,
      openSocketCount: await this.options.broker.count(namespaceUid),
    };
  }
  /** Trusted meter read, scoped to this runtime's organization and one namespace. */
  meter(namespaceUid: string, from: number, to: number) {
    return readActorMeter(this.options.store, this.options.organization, namespaceUid, from, to);
  }
  /** Trusted source closure. This is not a billing or public usage API. */
  closeMeter(namespaceUid: string, from: number, to: number) {
    return closeActorMeter(
      this.options.store,
      this.options.organization,
      namespaceUid,
      from,
      to,
      this.now,
    );
  }
  closeFundedRequests(
    namespaceUid: string,
    from: number,
    to: number,
    holdId: string,
    maxQuantity: string,
  ) {
    return closeFundedActorRequests(
      this.options.store,
      this.options.organization,
      namespaceUid,
      from,
      to,
      holdId,
      maxQuantity,
      this.now,
    );
  }
  /** Initialize durable actor-storage-byte-seconds/1.0.0 tracking for a namespace. */
  async startStorageMeter(
    namespaceUid: string,
    maximumBytes = this.options.storageMeter?.maximumBytes,
  ): Promise<void> {
    if (maximumBytes === undefined) throw new RangeError("Invalid Actor storage capacity");
    checkActorStorageLimit(maximumBytes);
    const now = this.now;
    await this.options.store.transact(this.options.organization, () =>
      startActorStorage(namespaceUid, now(), maximumBytes),
    );
  }
  storagePolicy(namespaceUid: string) {
    return this.options.store.transact(this.options.organization, () =>
      actorStoragePolicy(namespaceUid),
    );
  }
  /** Scan persisted actor SQLite files for this namespace while no turns are active. */
  async syncStorage(namespaceUid: string): Promise<number> {
    for (;;) {
      if (this.retiring.has(namespaceUid))
        throw new Error("Actor storage sync deferred while namespace is retiring");
      const active = [...this.turns.values()].filter(
        (turn) => turn.ticket.namespaceUid === namespaceUid,
      );
      if (active.length === 0) break;
      if (active.some((turn) => !turn.draining))
        throw new Error("Actor storage sync deferred while turn is active");
      await Promise.all(active.map((turn) => turn.done));
    }
    const lockDir = this.lockDirectory(namespaceUid);
    const lockFiles = existsSync(lockDir)
      ? readdirSync(lockDir, { withFileTypes: true })
          .filter((entry) => entry.isFile() && /^[a-f0-9]{64}\.sqlite$/.test(entry.name))
          .map((entry) => join(lockDir, entry.name))
          .sort()
      : [];
    const unlocks: (() => void)[] = [];
    try {
      for (const lockFile of lockFiles) unlocks.push(await this.fileLease(lockFile));
      for (const turn of this.turns.values()) {
        if (turn.ticket.namespaceUid === namespaceUid)
          throw new Error("Actor storage sync deferred while turn is active");
      }
      const dir = this.namespaceStorageDirectory(namespaceUid);
      const sizes = new Map<string, number>();
      let total = 0;
      try {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (!entry.isFile() || !/^[a-f0-9]{64}\.sqlite$/.test(entry.name)) continue;
          const actorKey = entry.name.slice(0, 64);
          const bytes = this.measureSqliteFile(join(dir, entry.name));
          sizes.set(actorKey, bytes);
          total += bytes;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
      }
      const maxBytes = this.options.storageMeter?.maximumBytes;
      const now = this.now;
      await this.options.store.transact(this.options.organization, function* (): Transaction<void> {
        if ((yield* scan(openBucket(namespaceUid), "", null, 1)).length > 0)
          throw new Error("Actor storage sync deferred while turn is active");
        const at = now();
        if (maxBytes !== undefined) yield* ensureActorStorage(namespaceUid, at, maxBytes);
        yield* setActorStorageBytes(namespaceUid, at, sizes);
      });
      return total;
    } finally {
      for (const unlock of unlocks.reverse()) unlock();
    }
  }
  closeStorage(namespaceUid: string, minuteStart: number, cuts: readonly number[] = []) {
    return closeActorStorage(
      this.options.store,
      this.options.organization,
      namespaceUid,
      minuteStart,
      [...cuts],
      this.now,
    );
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
              await turn.terminate();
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
        await drainActorExecutions(
          this.options.store,
          this.options.organization,
          namespaceUid,
          this.now,
          this.options.recover,
          this.options.broker.lookupFunded?.bind(this.options.broker),
        );
        await this.options.broker.closeNamespace(namespaceUid, 1001);
        ActorSqliteStore.deleteNamespace(this.options.root, this.storageScope(namespaceUid));
        const now = this.now;
        await this.options.store.transact(
          this.options.organization,
          function* (): Transaction<void> {
            yield* retireActorStorage(namespaceUid, now());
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
