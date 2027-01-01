/**
 * The limits of Takoserver Cloud, as its public pages state them. Each number
 * stands here once. Values that this repository enforces are imported, and
 * `tests/limits-page.test.ts` asks the Forms for those that they do not export.
 * The comment of every other value names its source: the file of the hosted
 * service that enforces it. Change both together.
 */
import { MAX_SECRET_VALUE_BYTES, MAX_VAR_VALUE_BYTES } from "./edge-v2/catalog.ts";
import {
  MAX_ARTIFACT_FILE_BYTES,
  MAX_ARTIFACT_TOTAL_BYTES,
  MAX_MANIFEST_BYTES,
  MAX_MANIFEST_FILES,
} from "./edge-v2/ports.ts";

const KIB = 1_024;
const MIB = 1_024 * KIB;
const GIB = 1_024 * MIB;

export const CLOUD_LIMITS = {
  account: {
    /** src/limit-values.ts MAX_LIVE_RESOURCES. */
    resources: 192,
    /** src/limit-values.ts MAX_LIVE_WORKERS. */
    workers: 32,
    /** src/limit-values.ts MAX_LIVE_DATA_STORES. */
    dataStores: 80,
    /** src/limit-values.ts MAX_LIVE_SCHEDULES. */
    schedules: 16,
    /** src/runtime-card-limits.ts OFFICIAL_RUNTIME_CARD_LIMITS, before the monthly base. */
    monthlyUsd: { least: 1, most: 1_000 },
    /** src/limit-values.ts MAX_UNCOLLECTED_MICROS. */
    unpaidUsd: 25,
    /** wrangler.control.jsonc HOST_API_CREDENTIAL, HOST_API_ADDRESS, HOST_ADMISSION. */
    requests: {
      windowSeconds: 10,
      signIn: 300,
      address: 3_000,
      withoutSignInPerMinute: 120,
    },
    /** src/free-management.ts FREE_MANAGEMENT_LIMITS. */
    free: { account: 1_000, everyone: 20_000, general: 16_000 },
    /** src/limit-values.ts UNPROVEN_RUNS_PER_DAY, UNPROVEN_CPU_MS_PER_DAY,
     * UNPROVEN_RUNS_PER_WINDOW and UNPROVEN_CPU_MS_PER_WINDOW. */
    unrecorded: { runs: 50_000, cpuSeconds: 20_000, appRuns: 2_000, appCpuSeconds: 2_000 },
    /** The terms, section 5. */
    exitGraceHours: 24,
  },
  app: {
    /** src/wfp-cloudflare-client.ts maxBundleBytes. */
    codeBytes: 10 * MIB,
    /** Also enforced by the self-hosted server, as the specification says. */
    files: MAX_MANIFEST_FILES,
    fileBytes: MAX_ARTIFACT_FILE_BYTES,
    staticBytes: MAX_ARTIFACT_TOTAL_BYTES,
    fileListBytes: MAX_MANIFEST_BYTES,
    /** src/edge-v2/catalog.ts here: vars, requiredSecrets. */
    vars: 128,
    varBytes: MAX_VAR_VALUE_BYTES,
    secrets: 64,
    secretBytes: MAX_SECRET_VALUE_BYTES,
    /** src/edge-v2/hosted/long-secrets.ts MAX_TEXT_BINDINGS, MAX_TEXT_BINDING_BYTES. */
    texts: 128,
    textBytes: 5_120,
    /** src/edge-v2/hosted/d1-guest-facade.ts, storage-guest-facade.ts. */
    databases: 16,
    stores: 32,
    actorClasses: 32,
    /** src/limit-values.ts MAX_RUN_SECONDS, src/installed-limits.ts runner. */
    buildMinutes: 10,
  },
  request: {
    /** src/edge-v2/hosted/production-control-plane.ts: the most that
     * PRODUCTION_WFP_CPU_LIMIT_MS and PRODUCTION_WFP_SUBREQUEST_LIMIT may say. */
    cpuSeconds: 30,
    /** src/dynamic-cpu-receipts.ts MAX_RUN_CPU_MS. */
    chargedCpuSeconds: 30,
    subrequests: 10_000,
    /** docs/native-storage-usage.md. The supplier enforces it. */
    memoryMb: 128,
    /** src/synced-site-usage.ts SITE_REQUEST_BUDGET. Only an app with code asks
     * for more, up to MAX_WINDOW_REQUESTS. A window ends with the hour. */
    staticPerHour: 1_000_000,
    codePerHour: 100_000_000,
  },
  database: {
    /** src/edge-v2/hosted/d1-capacity.ts. The supplier enforces it. */
    sizeGb: 10,
    /** src/edge-v2/hosted/d1-batch-limits.ts. */
    batchStatements: 2_000,
    batchSqlBytes: 512 * KIB,
    statementBytes: 100_000,
    parameters: 100,
    callBytes: MIB,
    resultBytes: 4 * MIB,
    earlierBatchStatements: 64,
    earlierBatchSqlBytes: 100 * KIB,
    /** src/d1-service.ts MAX_RUNNING, MAX_WAITERS, QUEUE_TTL. */
    parallel: 6,
    waiting: 32,
    waitSeconds: 5,
    /** src/limit-values.ts UNMEASURED_D1_MS_PER_DAY. */
    failedSeconds: 600,
    /** docs/native-storage-usage.md, "Migrations always end". */
    migrationMinutes: 2,
  },
  store: {
    /** src/edge-v2/hosted/cf-kv.ts. */
    kvKeyBytes: 512,
    kvValueBytes: 25 * MIB,
    kvMetadataBytes: 1_024,
    kvExpirySeconds: 60,
    /** src/kv-pricing.ts kvUnitKiB. */
    kvStepBytes: 64 * KIB,
    kvEarlierStepBytes: 4 * KIB,
    /** src/edge-v2/hosted/cf-r2.ts. */
    bucketKeyBytes: 1_024,
    bucketMetadataBytes: 2_048,
    bucketDelete: 1_000,
    /** src/edge-v2/hosted/cf-r2.ts PROVEN_PUT_BYTES. */
    objectTestedBytes: 64 * MIB,
    /** src/edge-v2/hosted/bucket-mutation.ts MAX_OBJECT_BYTES. */
    objectBytes: 5 * GIB,
    /** src/edge-v2/hosted/storage-wire.ts UNKNOWN_LENGTH_MAX_BYTES and
     * UNKNOWN_LENGTH_CONDITIONAL_MAX_BYTES. */
    objectUnknownBytes: 100 * MIB,
    objectConditionalBytes: 50 * MIB,
    /** src/edge-v2/hosted/storage-wire.ts limit(). */
    list: 1_000,
    /** src/storage-gate.ts MAX_PARALLEL, MAX_WAITING, WAIT_MS, MAX_BODY_BYTES. */
    parallel: 16,
    waiting: 1_000,
    waitSeconds: 30,
    waitingBytes: 32 * MIB,
    /** src/storage-gate.ts MAX_HELD_BYTES. */
    kvHeldBytes: 64 * MIB,
    /** src/storage-operation-funding.ts MAX_REJECTED_PER_WINDOW, OPEN_MS and
     * PARALLEL_AFTER_REJECTIONS. */
    invalidCalls: 16,
    invalidSeconds: 15,
    invalidParallel: 4,
  },
  queue: {
    /** src/edge-v2/hosted/cf-queues.ts, src/queue-bodies.ts. */
    messageBytes: 128 * KIB,
    sendMessages: 100,
    sendBytes: 256 * KIB,
    delayHours: 12,
    stepBytes: 64 * KIB,
    /** src/limit-values.ts QUEUE_BACKLOG_MESSAGES, QUEUE_BACKLOG_BYTES. */
    waiting: 250_000,
    waitingGb: 2,
    /** src/queue-backlog.ts REFUSE_MS. */
    checkMinutes: 2,
    /** src/edge-v2/catalog.ts here: Queue. */
    retentionSeconds: { least: 60, most: 14 * 86_400, usual: 4 * 86_400 },
    /** src/edge-v2/catalog.ts here: QueueConsumer. */
    batch: { most: 100, usual: 10 },
    batchWaitSeconds: { most: 60, usual: 5 },
    retries: { most: 100, usual: 3 },
    retryDelayHours: 12,
    /** src/queue-delivery.ts LOOK_AGAIN_MS, LOOK_AGAIN_MOST_MS. */
    lookAgainMinutes: 15,
    lookAgainHours: 6,
  },
  background: {
    /** src/background-recovery.ts. The supplier enforces it. */
    runMinutes: 15,
    /** src/background-runs.ts LIGHT_RUN_CPU_MS, LIGHT_BUSY_CPU_MS. */
    freeCpuMs: 30,
    busyFreeCpuMs: 5,
  },
  actor: {
    /** src/edge-v2/hosted/actor-export.ts MAX_ACTOR_EXPORT_BYTES. */
    exportBytes: 32 * MIB,
    /** docs/actor-lifecycle.md, "How long an update closes the app": 65 seconds
     * to drain, 15 to upload, 62 to wait and 8 to read back. */
    updateSeconds: 150,
  },
} as const;
