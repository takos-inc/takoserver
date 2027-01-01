import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Observation, Resource } from "../../core/model.ts";
import {
  EDGE_REQUESTS_METER,
  type EdgeV2MeterCollector,
  queueUnits64KiB,
  STORAGE_READS_METER,
  STORAGE_WRITES_METER,
} from "../meters.ts";
import { customerText, EdgeV2PortError, type PortContext, type QueuePort } from "../ports.ts";
import { openHardenedSqlite } from "./sqlite-guard.ts";

const MAX_MESSAGE_BYTES = 128 * 1024;
const MAX_BATCH_MESSAGES = 100;
const MAX_BATCH_BYTES = 256 * 1024;
const MAX_DELAY_SECONDS = 43_200;
const utf8 = new TextEncoder();
const decodeUtf8 = new TextDecoder("utf-8", { fatal: true });

export type QueueContentType = "json" | "text" | "bytes";

export interface QueueSendOptions {
  readonly contentType?: QueueContentType;
  readonly delaySeconds?: number;
}

export interface QueueMessageSendRequest<Body = unknown> {
  readonly body: Body;
  readonly contentType?: QueueContentType;
  readonly delaySeconds?: number;
}

export interface EdgeV2QueueProducer<Body = unknown> {
  send(body: Body, options?: QueueSendOptions): Promise<void>;
  sendBatch(
    messages: Iterable<QueueMessageSendRequest<Body>>,
    options?: { readonly contentType?: QueueContentType; readonly delaySeconds?: number },
  ): Promise<void>;
}

export interface EdgeV2Message<Body = unknown> {
  readonly id: string;
  readonly timestamp: Date;
  readonly body: Body;
  readonly attempts: number;
  ack(): void;
  retry(options?: { readonly delaySeconds?: number }): void;
}

export interface EdgeV2MessageBatch<Body = unknown> {
  readonly queue: string;
  readonly messages: readonly EdgeV2Message<Body>[];
  ackAll(): void;
  retryAll(options?: { readonly delaySeconds?: number }): void;
}

interface QueueMetaRow {
  org: string;
  uid: string;
  queue_name: string;
  retention_seconds: number;
}

interface ConsumerMetaRow {
  org: string;
  uid: string;
  queue_uid: string;
  worker_uid: string;
  dlq_uid: string | null;
  max_batch_size: number;
  max_batch_timeout_seconds: number;
  max_retries: number;
  retry_delay_seconds: number;
  max_concurrency: number | null;
}

interface MessageRow {
  id: string;
  content_type: QueueContentType;
  payload: Uint8Array;
  enqueued_ms: number;
  visible_ms: number;
  expires_ms: number;
  attempts: number;
}

function storageHashKey(organization: string, resourceUid: string): string {
  return createHash("sha256").update(`${organization}\0${resourceUid}`).digest("hex");
}

function encodePayload(body: unknown, contentType: QueueContentType): Uint8Array {
  if (contentType === "json") {
    const serialized = JSON.stringify(body);
    if (serialized === undefined) throw new TypeError("Queue JSON body is not serializable");
    return utf8.encode(serialized);
  }
  if (contentType === "text") {
    if (typeof body !== "string") throw new TypeError("Queue text body must be a string");
    return utf8.encode(body);
  }
  if (body instanceof Uint8Array) {
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  }
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) {
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  }
  throw new TypeError("Queue bytes body must be an ArrayBuffer or ArrayBufferView");
}

function decodePayload(payload: Uint8Array, contentType: QueueContentType): unknown {
  if (contentType === "json") return JSON.parse(decodeUtf8.decode(payload));
  if (contentType === "text") return decodeUtf8.decode(payload);
  return new Uint8Array(payload);
}

function validateDelay(delaySeconds: number | undefined): number {
  if (delaySeconds === undefined) return 0;
  if (!Number.isSafeInteger(delaySeconds) || delaySeconds < 0 || delaySeconds > MAX_DELAY_SECONDS) {
    throw new RangeError(`delaySeconds must be an integer 0..${MAX_DELAY_SECONDS}`);
  }
  return delaySeconds;
}

function deriveQueueName(organization: string, resourceUid: string): string {
  const hash = storageHashKey(organization, resourceUid).slice(0, 20);
  return `q_${hash}`;
}

export interface SelfHostQueueOptions {
  readonly rootDir: string;
  readonly meters?: EdgeV2MeterCollector;
  readonly now?: () => number;
  /** Optional check that a Worker exports a `queue` handler before attaching a consumer. */
  readonly hasQueueHandler?: (
    organization: string,
    workerUid: string,
  ) => Promise<boolean> | boolean;
}

export interface SelfHostQueuePort extends QueuePort {
  binding<Body = unknown>(organization: string, resourceUid: string): EdgeV2QueueProducer<Body>;
  /** Pulls one batch for a consumer and delivers it to `handler` with full ack/retry/DLQ semantics. */
  deliverBatch<Body = unknown>(
    organization: string,
    consumerUid: string,
    handler: (batch: EdgeV2MessageBatch<Body>) => Promise<void> | void,
  ): Promise<{ delivered: number; acked: number; retried: number; deadLettered: number }>;
  backlogSize(organization: string, queueUid: string): number;
  close(): void;
}

export function createSelfHostQueuePort(options: SelfHostQueueOptions): SelfHostQueuePort {
  const dir = join(options.rootDir, "queues");
  mkdirSync(dir, { recursive: true });
  const now = options.now ?? Date.now;
  const queueDbs = new Map<string, DatabaseSync>();
  const consumerDbs = new Map<string, DatabaseSync>();

  const queueDbPath = (org: string, queueUid: string) =>
    join(dir, `${storageHashKey(org, queueUid)}.sqlite`);

  const consumerDbPath = (org: string, consumerUid: string) =>
    join(dir, `consumer-${storageHashKey(org, consumerUid)}.sqlite`);

  const openQueueDb = (
    org: string,
    queueUid: string,
    createIfMissing: boolean,
  ): DatabaseSync | null => {
    const key = storageHashKey(org, queueUid);
    const cached = queueDbs.get(key);
    if (cached) return cached;
    const path = queueDbPath(org, queueUid);
    if (!createIfMissing) {
      try {
        statSync(path);
      } catch {
        return null;
      }
    }
    const db = openHardenedSqlite(path);
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA synchronous = NORMAL;");
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec(`
      CREATE TABLE IF NOT EXISTS queue_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        org TEXT NOT NULL,
        uid TEXT NOT NULL,
        queue_name TEXT NOT NULL,
        retention_seconds INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS queue_consumer (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        consumer_uid TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        content_type TEXT NOT NULL,
        payload BLOB NOT NULL,
        enqueued_ms INTEGER NOT NULL,
        visible_ms INTEGER NOT NULL,
        expires_ms INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_messages_visible ON messages (visible_ms, enqueued_ms);
    `);
    queueDbs.set(key, db);
    return db;
  };

  const openConsumerDb = (
    org: string,
    consumerUid: string,
    createIfMissing: boolean,
  ): DatabaseSync | null => {
    const key = storageHashKey(org, consumerUid);
    const cached = consumerDbs.get(key);
    if (cached) return cached;
    const path = consumerDbPath(org, consumerUid);
    if (!createIfMissing) {
      try {
        statSync(path);
      } catch {
        return null;
      }
    }
    const db = openHardenedSqlite(path);
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA synchronous = NORMAL;");
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec(`
      CREATE TABLE IF NOT EXISTS consumer_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        org TEXT NOT NULL,
        uid TEXT NOT NULL,
        queue_uid TEXT NOT NULL,
        worker_uid TEXT NOT NULL,
        dlq_uid TEXT,
        max_batch_size INTEGER NOT NULL,
        max_batch_timeout_seconds INTEGER NOT NULL,
        max_retries INTEGER NOT NULL,
        retry_delay_seconds INTEGER NOT NULL,
        max_concurrency INTEGER
      );
    `);
    consumerDbs.set(key, db);
    return db;
  };

  const readQueueMeta = (db: DatabaseSync): QueueMetaRow | null =>
    (db
      .prepare("SELECT org, uid, queue_name, retention_seconds FROM queue_meta WHERE id = 1")
      .get() as QueueMetaRow | undefined) ?? null;

  const readQueue = (org: string, uid: string): { db: DatabaseSync; meta: QueueMetaRow } | null => {
    const db = openQueueDb(org, uid, false);
    if (!db) return null;
    const meta = readQueueMeta(db);
    return meta ? { db, meta } : null;
  };

  const readConsumer = (org: string, uid: string): ConsumerMetaRow | null => {
    const db = openConsumerDb(org, uid, false);
    if (!db) return null;
    return (
      (db
        .prepare(
          `SELECT org, uid, queue_uid, worker_uid, dlq_uid, max_batch_size,
                  max_batch_timeout_seconds, max_retries, retry_delay_seconds, max_concurrency
           FROM consumer_meta WHERE id = 1`,
        )
        .get() as ConsumerMetaRow | undefined) ?? null
    );
  };

  const purgeExpired = (db: DatabaseSync, nowMs: number) => {
    db.prepare("DELETE FROM messages WHERE expires_ms <= ?").run(nowMs);
  };

  const enqueueItems = (
    org: string,
    queueUid: string,
    items: readonly { body: unknown; contentType: QueueContentType; delaySeconds: number }[],
  ) => {
    const queue = readQueue(org, queueUid);
    if (!queue) throw new Error(`Queue ${queueUid} does not exist`);
    const nowMs = now();
    const encoded: Array<{ ct: QueueContentType; bytes: Uint8Array; delay: number }> = [];
    let totalBytes = 0;
    for (const item of items) {
      const bytes = encodePayload(item.body, item.contentType);
      if (bytes.byteLength > MAX_MESSAGE_BYTES) {
        throw new RangeError(`Queue message exceeds ${MAX_MESSAGE_BYTES} bytes`);
      }
      totalBytes += bytes.byteLength;
      encoded.push({ ct: item.contentType, bytes, delay: item.delaySeconds });
    }
    if (totalBytes > MAX_BATCH_BYTES) {
      throw new RangeError(`Queue batch exceeds ${MAX_BATCH_BYTES} bytes`);
    }
    queue.db.exec("BEGIN IMMEDIATE");
    try {
      const insert = queue.db.prepare(
        `INSERT INTO messages (id, content_type, payload, enqueued_ms, visible_ms, expires_ms, attempts)
         VALUES (?, ?, ?, ?, ?, ?, 0)`,
      );
      for (const item of encoded) {
        insert.run(
          randomUUID(),
          item.ct,
          item.bytes,
          nowMs,
          nowMs + item.delay * 1000,
          nowMs + queue.meta.retention_seconds * 1000,
        );
      }
      queue.db.exec("COMMIT");
    } catch (err) {
      try {
        queue.db.exec("ROLLBACK");
      } catch {
        // Ignore
      }
      throw err;
    }
    const enqueueUnits = encoded.reduce(
      (sum, item) => sum + queueUnits64KiB(item.bytes.byteLength),
      0,
    );
    options.meters?.record(org, queueUid, STORAGE_WRITES_METER, enqueueUnits, nowMs);
  };

  const binding = <Body = unknown>(
    organization: string,
    resourceUid: string,
  ): EdgeV2QueueProducer<Body> => ({
    async send(body: Body, opts?: QueueSendOptions) {
      const contentType = opts?.contentType ?? "json";
      if (contentType !== "json" && contentType !== "text" && contentType !== "bytes") {
        throw new TypeError(`Unsupported queue contentType: ${String(contentType)}`);
      }
      enqueueItems(organization, resourceUid, [
        { body, contentType, delaySeconds: validateDelay(opts?.delaySeconds) },
      ]);
    },
    async sendBatch(messages, opts) {
      const batchDelay = validateDelay(opts?.delaySeconds);
      const defaultContentType = opts?.contentType ?? "json";
      if (
        defaultContentType !== "json" &&
        defaultContentType !== "text" &&
        defaultContentType !== "bytes"
      ) {
        throw new TypeError(`Unsupported queue contentType: ${String(defaultContentType)}`);
      }
      const list = Array.from(messages);
      if (list.length === 0) return;
      if (list.length > MAX_BATCH_MESSAGES) {
        throw new RangeError(`sendBatch supports at most ${MAX_BATCH_MESSAGES} messages`);
      }
      const items = list.map((msg) => {
        const contentType = msg.contentType ?? defaultContentType;
        if (contentType !== "json" && contentType !== "text" && contentType !== "bytes") {
          throw new TypeError(`Unsupported queue contentType: ${String(contentType)}`);
        }
        return {
          body: msg.body,
          contentType,
          delaySeconds:
            msg.delaySeconds !== undefined ? validateDelay(msg.delaySeconds) : batchDelay,
        };
      });
      enqueueItems(organization, resourceUid, items);
    },
  });

  return {
    binding,

    backlogSize(organization: string, queueUid: string): number {
      const queue = readQueue(organization, queueUid);
      if (!queue) return 0;
      purgeExpired(queue.db, now());
      const row = queue.db.prepare("SELECT COUNT(*) AS c FROM messages").get() as { c: number };
      return Number(row.c);
    },

    async deliverBatch<Body = unknown>(
      organization: string,
      consumerUid: string,
      handler: (batch: EdgeV2MessageBatch<Body>) => Promise<void> | void,
    ) {
      const consumer = readConsumer(organization, consumerUid);
      if (!consumer) throw new Error(`QueueConsumer ${consumerUid} does not exist`);
      const queue = readQueue(organization, consumer.queue_uid);
      if (!queue) throw new Error(`Queue ${consumer.queue_uid} does not exist`);

      const nowMs = now();
      purgeExpired(queue.db, nowMs);

      const rows = queue.db
        .prepare(
          `SELECT id, content_type, payload, enqueued_ms, visible_ms, expires_ms, attempts
           FROM messages
           WHERE visible_ms <= ?
           ORDER BY visible_ms ASC, enqueued_ms ASC
           LIMIT ?`,
        )
        .all(nowMs, consumer.max_batch_size) as unknown as MessageRow[];

      if (rows.length === 0) return { delivered: 0, acked: 0, retried: 0, deadLettered: 0 };

      const decisions = new Map<string, { action: "ack" | "retry"; delaySeconds?: number }>();
      const messages: EdgeV2Message<Body>[] = rows.map((row) => ({
        id: row.id,
        timestamp: new Date(row.enqueued_ms),
        body: decodePayload(new Uint8Array(row.payload), row.content_type) as Body,
        attempts: row.attempts + 1,
        ack() {
          decisions.set(row.id, { action: "ack" });
        },
        retry(opts) {
          decisions.set(row.id, {
            action: "retry",
            delaySeconds:
              opts?.delaySeconds !== undefined ? validateDelay(opts.delaySeconds) : undefined,
          });
        },
      }));

      const batch: EdgeV2MessageBatch<Body> = {
        queue: queue.meta.queue_name,
        messages,
        ackAll() {
          for (const msg of messages) {
            if (!decisions.has(msg.id)) decisions.set(msg.id, { action: "ack" });
          }
        },
        retryAll(opts) {
          const delay =
            opts?.delaySeconds !== undefined ? validateDelay(opts.delaySeconds) : undefined;
          for (const msg of messages) {
            if (!decisions.has(msg.id))
              decisions.set(msg.id, { action: "retry", delaySeconds: delay });
          }
        },
      };

      let threw = false;
      try {
        await handler(batch);
      } catch {
        threw = true;
      }

      options.meters?.record(organization, consumerUid, EDGE_REQUESTS_METER, rows.length, nowMs);
      const deliveryReadUnits = rows.reduce(
        (sum, row) => sum + queueUnits64KiB(row.payload.byteLength),
        0,
      );
      options.meters?.record(
        organization,
        consumerUid,
        STORAGE_READS_METER,
        deliveryReadUnits,
        nowMs,
      );

      let acked = 0;
      let retried = 0;
      let deadLettered = 0;
      const dlq = consumer.dlq_uid
        ? consumer.dlq_uid === consumer.queue_uid
          ? queue
          : readQueue(organization, consumer.dlq_uid)
        : null;
      const settleMs = now();

      const externalDlqRows: MessageRow[] = [];
      const ackIds: string[] = [];
      const sameQueueDlqRows: MessageRow[] = [];
      const retryUpdates: Array<{
        id: string;
        nextAttempts: number;
        visibleMs: number;
        bytes: number;
      }> = [];

      for (const row of rows) {
        const decision = decisions.get(row.id);
        const shouldAck = decision?.action === "ack" || (!threw && decision === undefined);
        if (shouldAck) {
          ackIds.push(row.id);
          acked += 1;
          continue;
        }
        const nextAttempts = row.attempts + 1;
        const maxDeliveries = 1 + consumer.max_retries;
        if (nextAttempts >= maxDeliveries) {
          ackIds.push(row.id);
          if (dlq) {
            if (dlq.db === queue.db) {
              sameQueueDlqRows.push(row);
            } else {
              externalDlqRows.push(row);
            }
            deadLettered += 1;
          } else {
            acked += 1;
          }
        } else {
          const delaySeconds = decision?.delaySeconds ?? consumer.retry_delay_seconds;
          retryUpdates.push({
            id: row.id,
            nextAttempts,
            visibleMs: settleMs + delaySeconds * 1000,
            bytes: row.payload.byteLength,
          });
          retried += 1;
        }
      }

      if (dlq && externalDlqRows.length > 0) {
        dlq.db.exec("BEGIN IMMEDIATE");
        try {
          const insertDlq = dlq.db.prepare(
            `INSERT INTO messages (id, content_type, payload, enqueued_ms, visible_ms, expires_ms, attempts)
             VALUES (?, ?, ?, ?, ?, ?, 0)`,
          );
          for (const row of externalDlqRows) {
            insertDlq.run(
              randomUUID(),
              row.content_type,
              row.payload,
              settleMs,
              settleMs,
              settleMs + dlq.meta.retention_seconds * 1000,
            );
          }
          dlq.db.exec("COMMIT");
        } catch (err) {
          try {
            dlq.db.exec("ROLLBACK");
          } catch {
            // Ignore
          }
          throw err;
        }
      }

      queue.db.exec("BEGIN IMMEDIATE");
      try {
        const delStmt = queue.db.prepare("DELETE FROM messages WHERE id = ?");
        for (const id of ackIds) {
          delStmt.run(id);
        }
        if (dlq && sameQueueDlqRows.length > 0) {
          const insertSame = queue.db.prepare(
            `INSERT INTO messages (id, content_type, payload, enqueued_ms, visible_ms, expires_ms, attempts)
             VALUES (?, ?, ?, ?, ?, ?, 0)`,
          );
          for (const row of sameQueueDlqRows) {
            insertSame.run(
              randomUUID(),
              row.content_type,
              row.payload,
              settleMs,
              settleMs,
              settleMs + dlq.meta.retention_seconds * 1000,
            );
          }
        }
        const updStmt = queue.db.prepare(
          "UPDATE messages SET attempts = ?, visible_ms = ? WHERE id = ?",
        );
        for (const upd of retryUpdates) {
          updStmt.run(upd.nextAttempts, upd.visibleMs, upd.id);
        }
        queue.db.exec("COMMIT");
      } catch (err) {
        try {
          queue.db.exec("ROLLBACK");
        } catch {
          // Ignore
        }
        throw err;
      }

      for (const row of [...externalDlqRows, ...sameQueueDlqRows]) {
        options.meters?.record(
          organization,
          consumerUid,
          STORAGE_WRITES_METER,
          queueUnits64KiB(row.payload.byteLength),
          settleMs,
        );
      }
      for (const upd of retryUpdates) {
        options.meters?.record(
          organization,
          consumerUid,
          STORAGE_WRITES_METER,
          queueUnits64KiB(upd.bytes),
          settleMs,
        );
      }

      return { delivered: rows.length, acked, retried, deadLettered };
    },

    close() {
      for (const db of queueDbs.values()) {
        try {
          db.close();
        } catch {
          // Ignore
        }
      }
      queueDbs.clear();
      for (const db of consumerDbs.values()) {
        try {
          db.close();
        } catch {
          // Ignore
        }
      }
      consumerDbs.clear();
    },

    async create(ctx: PortContext): Promise<Observation> {
      const retention = Number(ctx.job.spec.messageRetentionSeconds ?? 345_600);
      const db = openQueueDb(ctx.job.organization, ctx.job.resourceUid, true);
      if (!db) throw new Error("Failed to open queue database");
      const existing = readQueueMeta(db);
      const queueName =
        existing?.queue_name ?? deriveQueueName(ctx.job.organization, ctx.job.resourceUid);
      const queueId = `qid_${storageHashKey(ctx.job.organization, ctx.job.resourceUid).slice(0, 16)}`;
      db.prepare(
        `INSERT INTO queue_meta (id, org, uid, queue_name, retention_seconds) VALUES (1, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET retention_seconds = excluded.retention_seconds`,
      ).run(ctx.job.organization, ctx.job.resourceUid, queueName, retention);
      return {
        observed: { exists: true, messageRetentionSeconds: retention },
        output: { queueId, queueName },
        observedAt: new Date(ctx.now()).toISOString(),
      };
    },

    async update(ctx: PortContext): Promise<Observation> {
      return this.create(ctx);
    },

    async remove(ctx: PortContext): Promise<void> {
      const key = storageHashKey(ctx.job.organization, ctx.job.resourceUid);
      const cached = queueDbs.get(key);
      if (cached) {
        try {
          cached.close();
        } catch {
          // Ignore
        }
        queueDbs.delete(key);
      }
      const base = queueDbPath(ctx.job.organization, ctx.job.resourceUid);
      for (const suffix of ["", "-wal", "-shm"]) {
        rmSync(`${base}${suffix}`, { force: true });
      }
    },

    async observe(organization: string, resource: Resource): Promise<Observation> {
      const queue = readQueue(organization, resource.uid);
      if (!queue) {
        return {
          observed: { exists: false },
          output: {},
          observedAt: new Date(now()).toISOString(),
        };
      }
      const queueId = `qid_${storageHashKey(organization, resource.uid).slice(0, 16)}`;
      return {
        observed: { exists: true, messageRetentionSeconds: queue.meta.retention_seconds },
        output: { queueId, queueName: queue.meta.queue_name },
        observedAt: new Date(now()).toISOString(),
      };
    },

    async attachConsumer(ctx: PortContext): Promise<Observation> {
      const queueUid = (ctx.job.spec.queue as { resourceUid: string }).resourceUid;
      const workerUid = (ctx.job.spec.worker as { resourceUid: string }).resourceUid;
      const dlqUid =
        (ctx.job.spec.deadLetterQueue as { resourceUid: string } | undefined)?.resourceUid ?? null;

      if (options.hasQueueHandler) {
        const ok = await options.hasQueueHandler(ctx.job.organization, workerUid);
        if (!ok) {
          throw new EdgeV2PortError(
            "worker_missing_queue_handler",
            customerText`Worker ${workerUid} does not export a queue handler`,
            "none",
          );
        }
      }

      const prevConsumer = readConsumer(ctx.job.organization, ctx.job.resourceUid);
      const qDb = openQueueDb(ctx.job.organization, queueUid, true);
      if (!qDb) throw new Error("Failed to open queue database");
      qDb.exec("BEGIN IMMEDIATE");
      try {
        const existingForQueue = qDb
          .prepare("SELECT consumer_uid FROM queue_consumer WHERE id = 1")
          .get() as { consumer_uid: string } | undefined;
        if (existingForQueue && existingForQueue.consumer_uid !== ctx.job.resourceUid) {
          throw new EdgeV2PortError(
            "dependency_conflict",
            customerText`Queue ${queueUid} already has an attached QueueConsumer`,
            "none",
          );
        }
        qDb
          .prepare(
            `INSERT INTO queue_consumer (id, consumer_uid) VALUES (1, ?)
             ON CONFLICT(id) DO UPDATE SET consumer_uid = excluded.consumer_uid`,
          )
          .run(ctx.job.resourceUid);
        qDb.exec("COMMIT");
      } catch (err) {
        try {
          qDb.exec("ROLLBACK");
        } catch {
          // Ignore
        }
        throw err;
      }

      if (prevConsumer && prevConsumer.queue_uid !== queueUid) {
        const oldQDb = openQueueDb(ctx.job.organization, prevConsumer.queue_uid, false);
        oldQDb
          ?.prepare("DELETE FROM queue_consumer WHERE consumer_uid = ?")
          .run(ctx.job.resourceUid);
      }

      const cDb = openConsumerDb(ctx.job.organization, ctx.job.resourceUid, true);
      if (!cDb) throw new Error("Failed to open consumer database");
      cDb
        .prepare(
          `INSERT INTO consumer_meta (id, org, uid, queue_uid, worker_uid, dlq_uid, max_batch_size, max_batch_timeout_seconds, max_retries, retry_delay_seconds, max_concurrency)
           VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             queue_uid = excluded.queue_uid,
             worker_uid = excluded.worker_uid,
             dlq_uid = excluded.dlq_uid,
             max_batch_size = excluded.max_batch_size,
             max_batch_timeout_seconds = excluded.max_batch_timeout_seconds,
             max_retries = excluded.max_retries,
             retry_delay_seconds = excluded.retry_delay_seconds,
             max_concurrency = excluded.max_concurrency`,
        )
        .run(
          ctx.job.organization,
          ctx.job.resourceUid,
          queueUid,
          workerUid,
          dlqUid,
          Number(ctx.job.spec.maxBatchSize ?? 10),
          Number(ctx.job.spec.maxBatchTimeoutSeconds ?? 5),
          Number(ctx.job.spec.maxRetries ?? 3),
          Number(ctx.job.spec.retryDelaySeconds ?? 0),
          ctx.job.spec.maxConcurrency !== undefined ? Number(ctx.job.spec.maxConcurrency) : null,
        );

      const consumerId = `qcn_${storageHashKey(ctx.job.organization, ctx.job.resourceUid).slice(0, 16)}`;
      return {
        observed: { exists: true, active: true },
        output: { consumerId },
        observedAt: new Date(ctx.now()).toISOString(),
      };
    },

    async updateConsumer(ctx: PortContext): Promise<Observation> {
      return this.attachConsumer(ctx);
    },

    async detachConsumer(ctx: PortContext): Promise<void> {
      const existing = readConsumer(ctx.job.organization, ctx.job.resourceUid);
      if (existing) {
        const qDb = openQueueDb(ctx.job.organization, existing.queue_uid, false);
        qDb?.prepare("DELETE FROM queue_consumer WHERE consumer_uid = ?").run(ctx.job.resourceUid);
      }
      const key = storageHashKey(ctx.job.organization, ctx.job.resourceUid);
      const cached = consumerDbs.get(key);
      if (cached) {
        try {
          cached.close();
        } catch {
          // Ignore
        }
        consumerDbs.delete(key);
      }
      const base = consumerDbPath(ctx.job.organization, ctx.job.resourceUid);
      for (const suffix of ["", "-wal", "-shm"]) {
        rmSync(`${base}${suffix}`, { force: true });
      }
    },

    async observeConsumer(organization: string, resource: Resource): Promise<Observation> {
      const row = readConsumer(organization, resource.uid);
      const consumerId = `qcn_${storageHashKey(organization, resource.uid).slice(0, 16)}`;
      return {
        observed: row ? { exists: true, active: true } : { exists: false },
        output: row ? { consumerId } : {},
        observedAt: new Date(now()).toISOString(),
      };
    },
  };
}
