/**
 * Clean-room upstream Takoform v1 conformance harness adapter for takoserver-next-v1.
 *
 * Wraps the real Host, createApi, createIdentity, Settlement, and Store (durable
 * atomic file-backed Store or optional PostgresStore) and speaks the HARNESS.md
 * CLI, READY stdout protocol, browser confirmation/receipt routes, and admin
 * control endpoints so unmodified upstream takoform/conformance/v1 probe.mjs
 * and v1-conformance.test.mjs can execute directly against takoserver-next-v1.
 *
 * Test tooling only; never imported by production runtime code.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import postgres from "postgres";
import type { Grants, Principal } from "../src/core/access.ts";
import { canonical, type Document } from "../src/core/json.ts";
import { HostKeys } from "../src/core/keys.ts";
import type {
  Evidence,
  Form,
  Job,
  Observation,
  Reference,
  Target,
  TargetFailureCode,
} from "../src/core/model.ts";
import { invalidSpec, Problem } from "../src/core/problem.ts";
import type { Pending, RecordState } from "../src/core/records.ts";
import { parseTimestamp } from "../src/core/time.ts";
import { createApi } from "../src/http/api.ts";
import { validatedRawPath } from "../src/http/transport.ts";
import { createIdentity } from "../src/identity/index.ts";
import { Settlement } from "../src/settlement/domain.ts";
import { confirmFunding, type FundingAttempt } from "../src/settlement/funding.ts";
import type { Binding } from "../src/settlement/interval.ts";
import type {
  Allowance,
  Offering,
  OfferingRef,
  PaymentMethod,
  ReceiptSummary,
} from "../src/settlement/model.ts";
import { amount, decimal, MAX_CAP } from "../src/settlement/money.ts";
import { postgresStore } from "../src/storage/postgres.ts";
import {
  get,
  put,
  type Query,
  type Row,
  type Store,
  scan,
  type Transaction,
} from "../src/storage/transaction.ts";

// ---------------------------------------------------------------------------
// Protocol Fixture Constants (HARNESS.md §3 & §4)
// ---------------------------------------------------------------------------

const FORM_KV = "https://forms.publisher.example/key-value-entry/1.0.0";
const FORM_NOTE = "https://forms.publisher.example/immutable-note/1.0.0";
const FORM_GREETING = "https://forms.publisher.example/rendered-greeting/1.0.0";
const FORM_LINK_NODE = "https://forms.publisher.example/link-node/1.0.0";

const IFACE_KV_READER = "https://interfaces.publisher.example/kv-entry-reader/1.0.0";
const IFACE_LINK_NODE = "https://interfaces.publisher.example/link-node/1.0.0";
const METER_STORAGE = "https://meters.publisher.example/storage/byte-seconds/1.0.0";

const METHOD_CORP_INVOICE = "https://payment-methods.example/corporate-invoice/1.0.0";
const METHOD_POSTPAID_STANDARD = "https://payment-methods.example/postpaid-standard/1.0.0";
const METHOD_POSTPAID_CHECKOUT = "https://payment-methods.example/postpaid-checkout/1.0.0";
const METHOD_POSTPAID_FINITE = "https://payment-methods.example/postpaid-finite/1.0.0";

const TERMS_ROOT = "https://terms.host.example/v1";
const SCALE = 100_000_000n;
const CHECKOUT_TTL_MS = 1800 * 1000;
const LOGIN_LIFETIME_MS = 300 * 1000;
const DEFAULT_TOKENS = "tok-a=principal-a,tok-b=principal-b,tok-ro=principal-a:member-ro";
const FIXED_REPLAY_WINDOW_SECONDS = 86400;
const FIXED_MAX_PAGE_SIZE = 50;
const FIXED_MAX_REQUEST_BYTES = 65536;
const IDENTIFIER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const KEY_CONFLICT_CODE = "key_conflict" as unknown as TargetFailureCode;

const SUPPORTED_FAULTS = new Set([
  "crash-after-accept",
  "crash-during-execution",
  "crash-after-target-effect",
  "crash-after-rail-effect",
  "execution-uncertain",
  "execution-fail-none",
  "execution-fail-partial",
  "private-inputs-expired",
  "payment-decline",
  "target-unreachable",
  "rate-limited",
  "metering-drain-pending",
]);

// ---------------------------------------------------------------------------
// CLI Parsing (HARNESS.md §2 + friendly aliases)
// ---------------------------------------------------------------------------

type HarnessConfig = {
  host: string;
  port: number;
  adminPort: number;
  stateDir: string;
  ownsStateDir: boolean;
  settlement: boolean;
  login: boolean;
  privateInputs: boolean;
  publicForms: boolean;
  publicOfferings: boolean;
  enableFixtureExtension: boolean;
  replayWindowSeconds: number;
  maxPageSize: number;
  maxRequestBytes: number;
  operationTimeoutSeconds: number;
  execDelayMs: number;
  tokensSpec: string;
  corsOrigins: string[];
  postgresUrl: string | null;
};

function parseBool(value: string, flag: string): boolean {
  if (value === "true" || value === "1") return true;
  if (value === "false" || value === "0") return false;
  throw new Error(`Invalid boolean for ${flag}: ${value}`);
}

function parseIntFlag(value: string, flag: string, min = 0): number {
  if (!/^\d+$/.test(value)) throw new Error(`Invalid integer for ${flag}: ${value}`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min) {
    throw new Error(`Out-of-range integer for ${flag}: ${value}`);
  }
  return parsed;
}

function parseCliArgs(argv: string[]): HarnessConfig {
  let host = "127.0.0.1";
  let port = 8701;
  let adminPort = 8702;
  let stateDir: string | null = null;
  let settlement = true;
  let loginFlag: boolean | null = null;
  let privateInputs = true;
  let publicForms = true;
  let publicOfferings = true;
  let enableFixtureExtension = false;
  let replayWindowSeconds = 86400;
  let maxPageSize = 50;
  let maxRequestBytes = 65536;
  let operationTimeoutSeconds = 600;
  let execDelayMs = 50;
  let tokensSpec = DEFAULT_TOKENS;
  let corsOrigins: string[] = [];
  let postgresUrl: string | null = process.env.TAKOSERVER_HARNESS_POSTGRES_URL ?? null;

  const nextVal = (i: number, flag: string): string => {
    const val = argv[i + 1];
    if (val === undefined) throw new Error(`Missing value for ${flag}`);
    return val;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    switch (arg) {
      case "--host":
        host = nextVal(i, arg);
        i += 1;
        break;
      case "--port":
        port = parseIntFlag(nextVal(i, arg), arg, 0);
        i += 1;
        break;
      case "--admin-port":
        adminPort = parseIntFlag(nextVal(i, arg), arg, 0);
        i += 1;
        break;
      case "--state":
      case "--state-dir":
        stateDir = nextVal(i, arg);
        i += 1;
        break;
      case "--settlement":
      case "--enable-settlement":
        settlement = parseBool(nextVal(i, arg), arg);
        i += 1;
        break;
      case "--login":
        loginFlag = parseBool(nextVal(i, arg), arg);
        i += 1;
        break;
      case "--private-inputs":
        privateInputs = parseBool(nextVal(i, arg), arg);
        i += 1;
        break;
      case "--public-forms":
        publicForms = parseBool(nextVal(i, arg), arg);
        i += 1;
        break;
      case "--public-offerings":
        publicOfferings = parseBool(nextVal(i, arg), arg);
        i += 1;
        break;
      case "--enable-fixture-extension":
        enableFixtureExtension = parseBool(nextVal(i, arg), arg);
        i += 1;
        break;
      case "--replay-window":
        replayWindowSeconds = parseIntFlag(nextVal(i, arg), arg, 1);
        i += 1;
        break;
      case "--max-page-size":
        maxPageSize = parseIntFlag(nextVal(i, arg), arg, 1);
        i += 1;
        break;
      case "--max-request-bytes":
        maxRequestBytes = parseIntFlag(nextVal(i, arg), arg, 1);
        i += 1;
        break;
      case "--operation-timeout":
        operationTimeoutSeconds = parseIntFlag(nextVal(i, arg), arg, 1);
        i += 1;
        break;
      case "--exec-delay-ms":
        execDelayMs = parseIntFlag(nextVal(i, arg), arg, 0);
        i += 1;
        break;
      case "--tokens":
        tokensSpec = nextVal(i, arg);
        i += 1;
        break;
      case "--auth-mode": {
        const mode = nextVal(i, arg);
        if (mode === "none" || mode === "loopback") {
          tokensSpec = "";
        } else if (mode !== "bearer" && mode !== "tokens") {
          throw new Error(`Unsupported --auth-mode: ${mode}`);
        }
        i += 1;
        break;
      }
      case "--cors-origins":
      case "--cors-origin":
        corsOrigins = nextVal(i, arg)
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        i += 1;
        break;
      case "--postgres-url":
        postgresUrl = nextVal(i, arg);
        i += 1;
        break;
      default:
        throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  if (host !== "127.0.0.1") {
    throw new Error(`Conformance harness must bind only to 127.0.0.1 (got ${host})`);
  }
  if (replayWindowSeconds !== FIXED_REPLAY_WINDOW_SECONDS) {
    throw new Error(
      `--replay-window override (${replayWindowSeconds}) is not supported by takoserver-next-v1 (fixed at ${FIXED_REPLAY_WINDOW_SECONDS})`,
    );
  }
  if (maxPageSize !== FIXED_MAX_PAGE_SIZE) {
    throw new Error(
      `--max-page-size override (${maxPageSize}) is not supported by takoserver-next-v1 (fixed at ${FIXED_MAX_PAGE_SIZE})`,
    );
  }
  if (maxRequestBytes !== FIXED_MAX_REQUEST_BYTES) {
    throw new Error(
      `--max-request-bytes override (${maxRequestBytes}) is not supported by takoserver-next-v1 (fixed at ${FIXED_MAX_REQUEST_BYTES})`,
    );
  }
  if (enableFixtureExtension) {
    throw new Error("--enable-fixture-extension is not supported by takoserver-next-v1");
  }

  const ownsStateDir = stateDir === null;
  const resolvedStateDir =
    stateDir !== null
      ? path.resolve(stateDir)
      : fs.mkdtempSync(path.join(os.tmpdir(), "takoserver-conformance-"));
  fs.mkdirSync(resolvedStateDir, { recursive: true });

  const hasTokens = tokensSpec.trim().length > 0;
  const login = loginFlag !== null ? loginFlag : hasTokens;

  return {
    host,
    port,
    adminPort,
    stateDir: resolvedStateDir,
    ownsStateDir,
    settlement,
    login,
    privateInputs,
    publicForms,
    publicOfferings,
    enableFixtureExtension,
    replayWindowSeconds,
    maxPageSize,
    maxRequestBytes,
    operationTimeoutSeconds,
    execDelayMs,
    tokensSpec,
    corsOrigins,
    postgresUrl,
  };
}

// ---------------------------------------------------------------------------
// Atomic File Persistence Helpers (write + fsync + rename)
// ---------------------------------------------------------------------------

let tmpCounter = 0;

function writeJsonAtomicSync(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${++tmpCounter}`;
  const content = JSON.stringify(data);
  const fd = fs.openSync(tmpPath, "w", 0o600);
  try {
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, filePath);
  try {
    const dirFd = fs.openSync(dir, "r");
    try {
      fs.fsyncSync(dirFd);
    } finally {
      fs.closeSync(dirFd);
    }
  } catch {
    // Best-effort directory fsync on platforms/filesystems that support it.
  }
}

function readJsonIfExists<T>(filePath: string): T | null {
  if (!fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
}

// ---------------------------------------------------------------------------
// Durable Harness Meta, File-Backed Store, Target State, and Rail State
// ---------------------------------------------------------------------------

type PermissionRule = {
  read?: boolean;
  write?: boolean;
  fund?: boolean;
  reference?: boolean;
};

type BrowserSessionRecord = {
  id: string;
  username: string;
  principal: string;
  actor: string;
  createdAt: string;
};

type CsrfTokenRecord = {
  token: string;
  browserSessionId: string;
  loginId: string;
  used: boolean;
};

type LoginAdminEntry = {
  id: string;
  userCode: string;
  clientName: string | null;
  expiresAt: string;
};

type ExportOutage = {
  organization: string;
  allowanceId: string;
  generation: number;
  startedAt: string;
};

type ReceiptDocument = {
  id: string;
  principal: string;
  kind: "funding" | "invoice" | "credit_note";
  allowanceId: string;
  issuedAt: string;
  asset: string;
  subtotal: string;
  taxAmount: string;
  total: string;
};

type DrainState = {
  forcedStoppedAt: string | null;
  ackedStoppedAt: string | null;
};

type TaxState = {
  rate: string;
  cumulativeTaxScaled: string;
  cycleSeq: number;
};

type UsageReplayMeta = {
  allowanceId: string | null;
};

type HarnessMeta = {
  keys: { comparisonHex: string; encryptionHex: string; csrfHex?: string };
  clockMs: number;
  delistedForms: string[];
  catalogOfferings: Offering[];
  activeOfferings: OfferingRef[];
  offeringRevCounters: Record<string, number>;
  orgLabels: Record<string, string>;
  includedEntitlement: Record<string, boolean>;
  permissions: Record<string, PermissionRule>;
  provisionedMembers: Record<string, boolean>;
  knownOrgs: string[];
  browserSessions: Record<string, BrowserSessionRecord>;
  csrfTokens: Record<string, CsrfTokenRecord>;
  loginAdminIndex: Record<string, LoginAdminEntry>;
  pendingCheckoutExpiry: Record<
    string,
    { organization: string; allowanceId: string; expiresAt: string }
  >;
  exportUnavailable: string[];
  exportOutages: Record<string, ExportOutage>;
};

type HostStateDisk = {
  version: 1;
  meta: HarnessMeta;
  store: Record<string, Record<string, Record<string, string>>>;
};

type StoredTargetReceipt = Extract<Evidence, { status: "succeeded" | "failed" }>;

type TargetEntity = {
  organization: string;
  form: string;
  generation: number;
  spec: Document;
  output: Document;
  observed: Document;
};

type TargetStateDisk = {
  entities: Record<string, TargetEntity>;
  generationByUid: Record<string, number>;
  receipts: Record<string, StoredTargetReceipt>;
  fenced: string[];
  uncertain: Record<string, { job: Job; inputs: Record<string, string> }>;
};

type RailMovement = {
  key: string;
  kind: string;
  method: string;
  amount: string;
  asset: string;
  at: string;
};

type RailStateDisk = {
  movements: RailMovement[];
  wallets: Record<string, string>;
};

function defaultOfferings(): Offering[] {
  const allMethods = [
    METHOD_CORP_INVOICE,
    METHOD_POSTPAID_STANDARD,
    METHOD_POSTPAID_CHECKOUT,
    METHOD_POSTPAID_FINITE,
  ];
  return [
    {
      id: "kv-standard",
      revision: "r1",
      form: FORM_KV,
      pricing: "metered",
      asset: "USD",
      taxMode: "exclusive",
      billingPrecision: 6,
      components: [
        { id: "create-fee", kind: "action", action: "create", price: "0.01" },
        { id: "update-fee", kind: "action", action: "update", price: "0.005" },
        {
          id: "storage",
          kind: "metered",
          meter: METER_STORAGE,
          unitQuantity: "1000",
          unitPrice: "0.000007",
        },
      ],
      exitGraceSeconds: 86400,
      acceptedMethods: allMethods,
      termsUrl: `${TERMS_ROOT}/offerings/kv-standard`,
    },
    {
      id: "kv-metered-only",
      revision: "r1",
      form: FORM_KV,
      pricing: "metered",
      asset: "USD",
      taxMode: "exclusive",
      billingPrecision: 6,
      components: [
        {
          id: "storage",
          kind: "metered",
          meter: METER_STORAGE,
          unitQuantity: "1000",
          unitPrice: "0.000007",
        },
      ],
      exitGraceSeconds: 86400,
      acceptedMethods: allMethods,
      termsUrl: `${TERMS_ROOT}/offerings/kv-metered-only`,
    },
    {
      id: "note-standard",
      revision: "r1",
      form: FORM_NOTE,
      pricing: "metered",
      asset: "USD",
      taxMode: "exclusive",
      billingPrecision: 6,
      components: [{ id: "create-fee", kind: "action", action: "create", price: "0.01" }],
      exitGraceSeconds: 86400,
      acceptedMethods: allMethods,
      termsUrl: `${TERMS_ROOT}/offerings/note-standard`,
    },
    {
      id: "note-free",
      revision: "r1",
      form: FORM_NOTE,
      pricing: "free",
      asset: "USD",
      taxMode: "exclusive",
      billingPrecision: 6,
      components: [],
      exitGraceSeconds: 86400,
      acceptedMethods: [],
      termsUrl: `${TERMS_ROOT}/offerings/note-free`,
    },
    {
      id: "note-included",
      revision: "r1",
      form: FORM_NOTE,
      pricing: "included",
      asset: "USD",
      taxMode: "exclusive",
      billingPrecision: 6,
      components: [],
      exitGraceSeconds: 86400,
      acceptedMethods: [METHOD_CORP_INVOICE],
      termsUrl: `${TERMS_ROOT}/offerings/note-included`,
    },
    {
      id: "greeting-standard",
      revision: "r1",
      form: FORM_GREETING,
      pricing: "metered",
      asset: "USD",
      taxMode: "exclusive",
      billingPrecision: 6,
      components: [{ id: "create-fee", kind: "action", action: "create", price: "0.02" }],
      exitGraceSeconds: 86400,
      acceptedMethods: allMethods,
      termsUrl: `${TERMS_ROOT}/offerings/greeting-standard`,
    },
    {
      id: "node-standard",
      revision: "r1",
      form: FORM_LINK_NODE,
      pricing: "metered",
      asset: "USD",
      taxMode: "exclusive",
      billingPrecision: 6,
      components: [{ id: "create-fee", kind: "action", action: "create", price: "0.01" }],
      exitGraceSeconds: 86400,
      acceptedMethods: allMethods,
      termsUrl: `${TERMS_ROOT}/offerings/node-standard`,
    },
  ];
}

function defaultPaymentMethods(): PaymentMethod[] {
  return [
    {
      method: METHOD_CORP_INVOICE,
      asset: "USD",
      billingModel: "postpaid",
      minAmount: "0",
      maxAmount: "1000.00",
      supportsStanding: true,
      maxWindowSeconds: null,
      supportsTopUp: true,
      refundPolicy: "none",
      autonomous: true,
    },
    {
      method: METHOD_POSTPAID_STANDARD,
      asset: "USD",
      billingModel: "postpaid",
      minAmount: "0.10",
      maxAmount: "1000.00",
      supportsStanding: true,
      maxWindowSeconds: null,
      supportsTopUp: true,
      refundPolicy: "none",
      autonomous: true,
    },
    {
      method: METHOD_POSTPAID_CHECKOUT,
      asset: "USD",
      billingModel: "postpaid",
      minAmount: "1.00",
      maxAmount: "1000.00",
      supportsStanding: true,
      maxWindowSeconds: null,
      supportsTopUp: true,
      refundPolicy: "none",
      autonomous: false,
    },
    {
      method: METHOD_POSTPAID_FINITE,
      asset: "USD",
      billingModel: "postpaid",
      minAmount: "1.00",
      maxAmount: "1000.00",
      supportsStanding: false,
      maxWindowSeconds: 432000,
      supportsTopUp: false,
      refundPolicy: "none",
      autonomous: true,
    },
  ];
}

function createInitialMeta(): HarnessMeta {
  const offerings = defaultOfferings();
  const nowSec = Math.floor(Date.now() / 1000) * 1000;
  return {
    keys: {
      comparisonHex: randomBytes(32).toString("hex"),
      encryptionHex: randomBytes(32).toString("hex"),
      csrfHex: randomBytes(32).toString("hex"),
    },
    clockMs: nowSec,
    delistedForms: [],
    catalogOfferings: offerings,
    activeOfferings: offerings.map(({ id, revision }) => ({ id, revision })),
    offeringRevCounters: Object.fromEntries(offerings.map((o) => [o.id, 1])),
    orgLabels: {
      "principal-a": "Principal A",
      "principal-b": "Principal B",
    },
    includedEntitlement: {
      "principal-a": true,
      "principal-b": false,
    },
    permissions: {},
    provisionedMembers: {},
    knownOrgs: ["principal-a", "principal-b"],
    browserSessions: {},
    csrfTokens: {},
    loginAdminIndex: {},
    pendingCheckoutExpiry: {},
    exportUnavailable: [],
    exportOutages: {},
  };
}

function createEmptyOrgBuckets(): Record<string, Record<string, string>> {
  return Object.create(null) as Record<string, Record<string, string>>;
}

function cloneOrgBuckets(
  source: Record<string, Record<string, string>>,
): Record<string, Record<string, string>> {
  const out = createEmptyOrgBuckets();
  for (const bucketName of Object.keys(source)) {
    const srcBucket = source[bucketName];
    if (!srcBucket) continue;
    const dstBucket = Object.create(null) as Record<string, string>;
    for (const k of Object.keys(srcBucket)) {
      dstBucket[k] = srcBucket[k] as string;
    }
    out[bucketName] = dstBucket;
  }
  return out;
}

function normalizeStoreMap(
  raw: Record<string, Record<string, Record<string, string>>> | undefined,
): Record<string, Record<string, Record<string, string>>> {
  const out = Object.create(null) as Record<string, Record<string, Record<string, string>>>;
  if (!raw || typeof raw !== "object") return out;
  for (const org of Object.keys(raw)) {
    const orgBuckets = raw[org];
    if (orgBuckets && typeof orgBuckets === "object") {
      out[org] = cloneOrgBuckets(orgBuckets);
    }
  }
  return out;
}

export class DurableHostState {
  readonly hostStatePath: string;
  private data: HostStateDisk;
  private txChain: Promise<unknown> = Promise.resolve();

  constructor(stateDir: string) {
    this.hostStatePath = path.join(stateDir, "host-state.json");
    const existing = readJsonIfExists<HostStateDisk>(this.hostStatePath);
    if (existing && existing.version === 1) {
      this.data = {
        version: 1,
        meta: existing.meta,
        store: normalizeStoreMap(existing.store),
      };
    } else {
      this.data = {
        version: 1,
        meta: createInitialMeta(),
        store: Object.create(null) as Record<string, Record<string, Record<string, string>>>,
      };
      this.flush();
    }
  }

  get meta(): HarnessMeta {
    return this.data.meta;
  }

  flush(): void {
    writeJsonAtomicSync(this.hostStatePath, this.data);
  }

  rememberOrg(org: string): void {
    if (org === "__takoserver_login__") return;
    if (!this.data.meta.knownOrgs.includes(org)) {
      this.data.meta.knownOrgs.push(org);
    }
  }

  listOrganizations(): string[] {
    const orgs = new Set<string>(this.data.meta.knownOrgs);
    for (const org of Object.keys(this.data.store)) {
      if (org !== "__takoserver_login__") orgs.add(org);
    }
    return [...orgs];
  }

  /** Serialized copy-on-write Store backed by atomic fsync+rename JSON on mutating commits. */
  createFileStore(): Store {
    return {
      transact: <T>(organization: string, run: () => Transaction<T>): Promise<T> => {
        const exec = async (): Promise<T> => {
          const isNewOrg =
            organization !== "__takoserver_login__" &&
            !this.data.meta.knownOrgs.includes(organization);
          const orgBuckets = Object.hasOwn(this.data.store, organization)
            ? (this.data.store[organization] as Record<string, Record<string, string>>)
            : createEmptyOrgBuckets();
          let working: Record<string, Record<string, string>> | null = null;
          let mutated = false;
          const ensureWorking = (): Record<string, Record<string, string>> => {
            if (!working) working = cloneOrgBuckets(orgBuckets);
            return working;
          };
          const tx = run();
          let step = tx.next();
          while (!step.done) {
            const q: Query = step.value;
            const keysToCheck = q.op === "scan" ? [q.prefix || null, q.after] : [q.key];
            for (const item of [q.bucket, ...keysToCheck]) {
              if (item !== null && !/^[\x21-\x7e]+$/.test(item)) {
                throw new Error("Invalid Store key");
              }
            }
            const source = working ?? orgBuckets;
            switch (q.op) {
              case "put": {
                const w = ensureWorking();
                const bucket = Object.hasOwn(w, q.bucket)
                  ? (w[q.bucket] as Record<string, string>)
                  : (Object.create(null) as Record<string, string>);
                w[q.bucket] = bucket;
                bucket[q.key] = q.value;
                mutated = true;
                step = tx.next([]);
                break;
              }
              case "remove": {
                const w = ensureWorking();
                const bucket = Object.hasOwn(w, q.bucket) ? w[q.bucket] : undefined;
                if (bucket && Object.hasOwn(bucket, q.key)) {
                  delete bucket[q.key];
                  mutated = true;
                }
                step = tx.next([]);
                break;
              }
              case "get": {
                const bucket = Object.hasOwn(source, q.bucket) ? source[q.bucket] : undefined;
                const value = bucket && Object.hasOwn(bucket, q.key) ? bucket[q.key] : undefined;
                step = tx.next(value === undefined ? [] : [{ key: q.key, value }]);
                break;
              }
              case "scan": {
                const bucket = Object.hasOwn(source, q.bucket) ? source[q.bucket] : undefined;
                const rows: Row[] = bucket
                  ? Object.keys(bucket)
                      .filter((k) => k.startsWith(q.prefix) && (q.after === null || k > q.after))
                      .sort()
                      .slice(0, q.limit)
                      .map((key) => ({ key, value: bucket[key] as string }))
                  : [];
                step = tx.next(rows);
                break;
              }
            }
          }
          if (mutated && working) {
            if (isNewOrg) this.rememberOrg(organization);
            this.data.store[organization] = working;
            this.flush();
          }
          return step.value;
        };
        const next = this.txChain.then(exec, exec);
        this.txChain = next.then(
          () => undefined,
          () => undefined,
        );
        return next;
      },
    };
  }
}

class ExternalTargetStore {
  readonly filePath: string;
  private state: TargetStateDisk;

  constructor(stateDir: string) {
    this.filePath = path.join(stateDir, "target-state.json");
    const existing = readJsonIfExists<TargetStateDisk>(this.filePath);
    if (existing && typeof existing === "object") {
      this.state = {
        entities: existing.entities ?? {},
        generationByUid: existing.generationByUid ?? {},
        receipts: existing.receipts ?? {},
        fenced: existing.fenced ?? [],
        uncertain: existing.uncertain ?? {},
      };
    } else {
      this.state = {
        entities: {},
        generationByUid: {},
        receipts: {},
        fenced: [],
        uncertain: {},
      };
      this.flush();
    }
  }

  flush(): void {
    writeJsonAtomicSync(this.filePath, this.state);
  }

  getReceipt(operationId: string): StoredTargetReceipt | null {
    return Object.hasOwn(this.state.receipts, operationId)
      ? (this.state.receipts[operationId] ?? null)
      : null;
  }

  isFenced(operationId: string): boolean {
    return this.state.fenced.includes(operationId);
  }

  getGeneration(uid: string): number {
    return Object.hasOwn(this.state.generationByUid, uid)
      ? (this.state.generationByUid[uid] ?? 0)
      : 0;
  }

  getEntity(uid: string): TargetEntity | null {
    return Object.hasOwn(this.state.entities, uid) ? (this.state.entities[uid] ?? null) : null;
  }

  removeEntity(uid: string): boolean {
    const existed = Object.hasOwn(this.state.entities, uid);
    delete this.state.entities[uid];
    this.flush();
    return existed;
  }

  saveUncertain(job: Job, inputs: Record<string, string>): void {
    this.state.uncertain[job.operationId] = {
      job: structuredClone(job),
      inputs: { ...inputs },
    };
    this.flush();
  }

  getUncertain(operationId: string): { job: Job; inputs: Record<string, string> } | null {
    return Object.hasOwn(this.state.uncertain, operationId)
      ? (this.state.uncertain[operationId] ?? null)
      : null;
  }

  clearUncertain(operationId: string): void {
    delete this.state.uncertain[operationId];
    this.flush();
  }

  fenceAndFail(
    job: Job,
    effect: "none" | "partial" | "unknown" = "none",
    code?: TargetFailureCode | "private_inputs_expired",
  ): StoredTargetReceipt {
    if (!this.state.fenced.includes(job.operationId)) {
      this.state.fenced.push(job.operationId);
    }
    this.state.generationByUid[job.resourceUid] = Math.max(
      this.getGeneration(job.resourceUid),
      job.generation,
    );
    const failed: StoredTargetReceipt = code
      ? { status: "failed", effect, fenced: true, code }
      : { status: "failed", effect, fenced: true };
    this.state.receipts[job.operationId] = failed;
    delete this.state.uncertain[job.operationId];
    this.flush();
    return failed;
  }

  async applyJob(
    job: Job,
    inputs: Record<string, string>,
    nowIso: string,
  ): Promise<StoredTargetReceipt> {
    const existing = this.getReceipt(job.operationId);
    if (existing) return existing;
    if (this.isFenced(job.operationId)) return { status: "failed", effect: "none", fenced: true };
    if (job.generation <= this.getGeneration(job.resourceUid)) {
      return this.fenceAndFail(job, "none");
    }

    const mkObservation = (observed: Document, output: Document): Observation => ({
      observed,
      output,
      observedAt: nowIso,
    });

    let receipt: StoredTargetReceipt;
    if (job.action === "delete") {
      delete this.state.entities[job.resourceUid];
      this.state.generationByUid[job.resourceUid] = job.generation;
      receipt = { status: "succeeded", observation: mkObservation({}, {}) };
    } else {
      let output: Document;
      let observed: Document;
      switch (job.form) {
        case FORM_KV:
          for (const [otherUid, ent] of Object.entries(this.state.entities)) {
            if (
              otherUid !== job.resourceUid &&
              ent.form === FORM_KV &&
              ent.organization === job.organization &&
              ent.spec.key === job.spec.key
            ) {
              return this.fenceAndFail(job, "none", KEY_CONFLICT_CODE);
            }
          }
          output = { key: job.spec.key, value: job.spec.value };
          observed = { entryExists: true, value: job.spec.value };
          break;
        case FORM_NOTE:
          output = { text: job.spec.text };
          observed = { text: job.spec.text };
          break;
        case FORM_GREETING: {
          const sourceRef = job.spec.source;
          if (!isRefObject(sourceRef)) return this.fenceAndFail(job, "none");
          const source = this.getEntity(sourceRef.resourceUid);
          if (!source || source.form !== FORM_KV || typeof source.spec.value !== "string") {
            return this.fenceAndFail(job, "none");
          }
          let noteText = "";
          const noteRef = job.spec.note;
          if (noteRef !== undefined) {
            if (!isRefObject(noteRef)) return this.fenceAndFail(job, "none");
            const note = this.getEntity(noteRef.resourceUid);
            if (!note || note.form !== FORM_NOTE || typeof note.spec.text !== "string") {
              return this.fenceAndFail(job, "none");
            }
            noteText = note.spec.text;
          }
          const prefix = typeof job.spec.prefix === "string" ? job.spec.prefix : "";
          const text = `${prefix}${source.spec.value}${noteText ? ` ${noteText}` : ""}`;
          output = { text };
          if (job.spec.signed === true) {
            if (typeof inputs.signingKey !== "string") return this.fenceAndFail(job, "none");
            output.signature = await hmacHex(text, inputs.signingKey);
          }
          observed = { text };
          break;
        }
        case FORM_LINK_NODE:
          output = { label: job.spec.label };
          observed = { label: job.spec.label };
          break;
        default:
          return this.fenceAndFail(job, "none");
      }
      const savedOutput = structuredClone(output);
      const savedObserved = structuredClone(observed);
      this.state.entities[job.resourceUid] = {
        organization: job.organization,
        form: job.form,
        generation: job.generation,
        spec: structuredClone(job.spec),
        output: savedOutput,
        observed: savedObserved,
      };
      this.state.generationByUid[job.resourceUid] = job.generation;
      receipt = {
        status: "succeeded",
        observation: mkObservation(savedObserved, savedOutput),
      };
    }

    this.state.receipts[job.operationId] = receipt;
    delete this.state.uncertain[job.operationId];
    this.flush();
    return receipt;
  }
}

class ExternalRailStore {
  readonly filePath: string;
  private state: RailStateDisk;

  constructor(stateDir: string) {
    this.filePath = path.join(stateDir, "rail-state.json");
    const existing = readJsonIfExists<RailStateDisk>(this.filePath);
    if (existing && typeof existing === "object") {
      this.state = {
        movements: Array.isArray(existing.movements) ? existing.movements : [],
        wallets: existing.wallets ?? {},
      };
    } else {
      this.state = {
        movements: [],
        wallets: {
          "principal-a": String(50n * SCALE),
          "principal-b": String(50n * SCALE),
        },
      };
      this.flush();
    }
  }

  flush(): void {
    writeJsonAtomicSync(this.filePath, this.state);
  }

  getWalletScaled(principal: string): bigint {
    const raw = Object.hasOwn(this.state.wallets, principal)
      ? this.state.wallets[principal]
      : undefined;
    if (raw === undefined) return 50n * SCALE;
    return BigInt(raw);
  }

  setWallet(principal: string, balanceDecimal: string): string {
    const scaled = amount(balanceDecimal);
    this.state.wallets[principal] = String(scaled);
    this.flush();
    return decimal(scaled);
  }

  recordMovementOnce(movement: RailMovement): boolean {
    if (this.state.movements.some((m) => m.key === movement.key)) return false;
    this.state.movements.push(movement);
    this.flush();
    return true;
  }

  listMovements(): RailMovement[] {
    return structuredClone(this.state.movements);
  }
}

// ---------------------------------------------------------------------------
// Utility Helpers
// ---------------------------------------------------------------------------

function isPlainObj(value: unknown): value is Document {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function exactKeys(value: Document, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function isRefObject(value: unknown): value is { resourceUid: string } {
  return (
    isPlainObj(value) && Object.keys(value).length === 1 && typeof value.resourceUid === "string"
  );
}

function assertImmutable(prior: Document | null, field: string, value: unknown): void {
  if (prior && canonical(prior[field]) !== canonical(value)) invalidSpec();
}

async function hmacHex(text: string, key: string): Promise<string> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(text)),
  );
  return Array.from(signature, (b) => b.toString(16).padStart(2, "0")).join("");
}

function sha256Buf(text: string): Buffer {
  return createHash("sha256").update(text, "utf8").digest();
}

function constantTimeEquals(a: string, b: string): boolean {
  return timingSafeEqual(sha256Buf(a), sha256Buf(b));
}

function parseHex32(hex: string): Uint8Array<ArrayBuffer> {
  const buf = new ArrayBuffer(32);
  const out = new Uint8Array(buf);
  for (let i = 0; i < 32; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c,
  );
}

function permKey(principal: string, actor: string | null): string {
  return `${principal}\u0000${actor ?? ""}`;
}

function parseTokensSpec(spec: string): Map<string, { principal: string; actor: string | null }> {
  const map = new Map<string, { principal: string; actor: string | null }>();
  if (spec.trim().length === 0) return map;
  for (const part of spec.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) throw new Error(`Invalid --tokens entry: ${trimmed}`);
    const tok = trimmed.slice(0, eqIdx).trim();
    const target = trimmed.slice(eqIdx + 1).trim();
    const colonIdx = target.indexOf(":");
    if (colonIdx === -1) {
      map.set(tok, { principal: target, actor: null });
    } else {
      map.set(tok, {
        principal: target.slice(0, colonIdx),
        actor: target.slice(colonIdx + 1),
      });
    }
  }
  return map;
}

function computeTaxScaled(subtotalScaled: bigint, taxRateScaled: bigint): bigint | null {
  const num = subtotalScaled * taxRateScaled + SCALE / 2n;
  const tax = num / SCALE;
  if (tax > MAX_CAP || subtotalScaled + tax > MAX_CAP) return null;
  return tax;
}

function invertedTimestampKey(iso: string, id: string): string {
  return `${String(999_999_999_999_999 - Date.parse(iso)).padStart(15, "0")}:${id}`;
}

export type UsagePartitionInput = {
  periodStart: string;
  periodEnd: string;
  active: boolean;
};

/**
 * Largest-remainder apportionment of an exact integer quantity across contiguous
 * sub-intervals. Guarantees every part is non-negative, parts sum strictly to
 * `totalQty`, and when `totalQty > 0n` every non-zero-duration active part receives
 * at least `1n` whenever a donor exists.
 */
export function partitionUsageParts(
  subIntervals: readonly UsagePartitionInput[],
  totalQty: bigint,
): { periodStart: string; periodEnd: string; quantity: string }[] {
  const n = subIntervals.length;
  if (n === 0) return [];
  const durations = subIntervals.map((s) =>
    BigInt(Date.parse(s.periodEnd) - Date.parse(s.periodStart)),
  );
  const totalMs = durations.reduce((acc, d) => acc + d, 0n);

  const qtys: bigint[] = new Array<bigint>(n).fill(0n);
  if (totalQty > 0n && totalMs > 0n) {
    const remainders: { idx: number; rem: bigint; active: boolean; dur: bigint }[] = [];
    let assigned = 0n;
    for (let i = 0; i < n; i += 1) {
      const dur = durations[i] as bigint;
      const prod = totalQty * dur;
      const base = prod / totalMs;
      const rem = prod % totalMs;
      qtys[i] = base;
      assigned += base;
      remainders.push({
        idx: i,
        rem,
        active: Boolean(subIntervals[i]?.active),
        dur,
      });
    }
    let leftover = totalQty - assigned;
    remainders.sort((a, b) => {
      if (a.rem !== b.rem) return a.rem > b.rem ? -1 : 1;
      if (a.active !== b.active) return a.active ? -1 : 1;
      if (a.dur !== b.dur) return a.dur > b.dur ? -1 : 1;
      return a.idx - b.idx;
    });
    for (let k = 0; k < remainders.length && leftover > 0n; k += 1) {
      const entry = remainders[k];
      if (!entry) break;
      qtys[entry.idx] = (qtys[entry.idx] ?? 0n) + 1n;
      leftover -= 1n;
    }

    // Ensure every non-zero-duration active sub-interval gets >= 1n by borrowing
    // from an inactive part (>= 1n) or the largest active part (> 1n).
    for (let i = 0; i < n; i += 1) {
      if (!subIntervals[i]?.active || (durations[i] ?? 0n) <= 0n || (qtys[i] ?? 0n) > 0n) continue;
      let donor = -1;
      for (let j = 0; j < n; j += 1) {
        if (j === i || subIntervals[j]?.active) continue;
        if ((qtys[j] ?? 0n) >= 1n && (donor === -1 || (qtys[j] ?? 0n) > (qtys[donor] ?? 0n))) {
          donor = j;
        }
      }
      if (donor === -1) {
        for (let j = 0; j < n; j += 1) {
          if (j === i || !subIntervals[j]?.active) continue;
          if ((qtys[j] ?? 0n) > 1n && (donor === -1 || (qtys[j] ?? 0n) > (qtys[donor] ?? 0n))) {
            donor = j;
          }
        }
      }
      if (donor !== -1) {
        qtys[donor] = (qtys[donor] ?? 0n) - 1n;
        qtys[i] = (qtys[i] ?? 0n) + 1n;
      }
    }
  } else if (totalQty > 0n && totalMs === 0n) {
    qtys[0] = totalQty;
  }

  return subIntervals.map((seg, i) => ({
    periodStart: seg.periodStart,
    periodEnd: seg.periodEnd,
    quantity: (qtys[i] ?? 0n).toString(),
  }));
}

// ---------------------------------------------------------------------------
// Forms Catalog (HARNESS.md §3)
// ---------------------------------------------------------------------------

function buildForms(privateInputsEnabled: boolean, delistedForms: Set<string>): Form[] {
  const kvForm: Form = {
    form: FORM_KV,
    update: true,
    privateInputs: false,
    interfaces: [IFACE_KV_READER],
    listed: !delistedForms.has(FORM_KV),
    failureCodes: [KEY_CONFLICT_CODE],
    validate(spec, privateNames, prior) {
      if (
        !exactKeys(spec, ["key", "value"]) ||
        typeof spec.key !== "string" ||
        spec.key.length < 1 ||
        spec.key.length > 128 ||
        typeof spec.value !== "string" ||
        spec.value.length > 4096 ||
        privateNames.length > 0
      ) {
        invalidSpec();
      }
      assertImmutable(prior, "key", spec.key);
      return { spec: { key: spec.key, value: spec.value }, references: [] };
    },
  };

  const noteForm: Form = {
    form: FORM_NOTE,
    update: false,
    privateInputs: false,
    interfaces: [],
    listed: !delistedForms.has(FORM_NOTE),
    validate(spec, privateNames) {
      if (
        !exactKeys(spec, ["text"]) ||
        typeof spec.text !== "string" ||
        spec.text.length < 1 ||
        spec.text.length > 256 ||
        privateNames.length > 0
      ) {
        invalidSpec();
      }
      return { spec: { text: spec.text }, references: [] };
    },
  };

  const greetingForm: Form = {
    form: FORM_GREETING,
    update: true,
    privateInputs: privateInputsEnabled,
    interfaces: [],
    listed: !delistedForms.has(FORM_GREETING),
    validate(spec, privateNames, prior) {
      if (
        !exactKeys(spec, ["source", "note", "prefix", "signed"]) ||
        !isRefObject(spec.source) ||
        (spec.note !== undefined && !isRefObject(spec.note)) ||
        (spec.prefix !== undefined &&
          (typeof spec.prefix !== "string" || spec.prefix.length > 128)) ||
        (spec.signed !== undefined && typeof spec.signed !== "boolean")
      ) {
        invalidSpec();
      }
      const prefix = spec.prefix ?? "";
      const signed = spec.signed ?? false;
      if (
        privateNames.some((name) => name !== "signingKey") ||
        (signed && (!privateInputsEnabled || !privateNames.includes("signingKey"))) ||
        (!signed && privateNames.length > 0)
      ) {
        invalidSpec();
      }
      assertImmutable(prior, "source", spec.source);
      assertImmutable(prior, "signed", signed);
      const normalized: Document = { source: spec.source, prefix, signed };
      const references: Reference[] = [
        { uid: spec.source.resourceUid, interface: IFACE_KV_READER },
      ];
      if (spec.note !== undefined) {
        normalized.note = spec.note;
        references.push({ uid: spec.note.resourceUid, forms: [FORM_NOTE] });
      }
      return { spec: normalized, references };
    },
  };

  const linkForm: Form = {
    form: FORM_LINK_NODE,
    update: true,
    privateInputs: false,
    interfaces: [IFACE_LINK_NODE],
    listed: !delistedForms.has(FORM_LINK_NODE),
    validate(spec, privateNames) {
      if (
        !exactKeys(spec, ["label", "next"]) ||
        typeof spec.label !== "string" ||
        spec.label.length < 1 ||
        spec.label.length > 64 ||
        (spec.next !== undefined && !isRefObject(spec.next)) ||
        privateNames.length > 0
      ) {
        invalidSpec();
      }
      const normalized: Document = { label: spec.label };
      const references: Reference[] = [];
      if (spec.next !== undefined) {
        normalized.next = spec.next;
        references.push({ uid: spec.next.resourceUid, interface: IFACE_LINK_NODE });
      }
      return { spec: normalized, references };
    },
  };

  return [kvForm, noteForm, greetingForm, linkForm];
}

// ---------------------------------------------------------------------------
// HarnessSettlement (extends real Settlement for close-drain policy & pause)
// ---------------------------------------------------------------------------

type HarnessSettlementHooks = {
  consumeFault: (point: string) => boolean;
  hasMeteredOffering: (ref: OfferingRef) => boolean;
};

class HarnessSettlement extends Settlement {
  constructor(
    config: ConstructorParameters<typeof Settlement>[0],
    private readonly hooks: HarnessSettlementHooks,
  ) {
    super(config);
  }

  override *close(
    billing: boolean,
    key: string,
    digest: string,
    id: string,
    now: string,
    funding = true,
  ): Transaction<Allowance> {
    const before = yield* get<Allowance>("allowance", id);
    const result = yield* super.close(billing, key, digest, id, now, funding);
    if (funding && before && before.status !== "closed" && result.status === "closing") {
      const drainRec = yield* get<DrainState>("harness_drain", id);
      const drainFault = this.hooks.consumeFault("metering-drain-pending");
      if (drainFault && result.stoppedAt) {
        yield* put("harness_drain", id, {
          forcedStoppedAt: result.stoppedAt,
          ackedStoppedAt: drainRec?.ackedStoppedAt ?? null,
        } satisfies DrainState);
      }
      const isForced =
        result.stoppedAt !== null && (drainFault || drainRec?.forcedStoppedAt === result.stoppedAt);
      const drainAcked = result.stoppedAt !== null && drainRec?.ackedStoppedAt === result.stoppedAt;
      const delayElapsed =
        result.stoppedAt !== null &&
        Date.parse(now) >= Date.parse(result.stoppedAt) + this.config.usageDelayLimitSeconds * 1000;
      const hasMetered = yield* this.hasMeteredBinding(id);
      const delta = amount(result.chargedAmount) - amount(result.billedAmount);

      // Only finalize synchronously inside the Store transaction when delta === 0n (zero external
      // rail I/O required). When delta > 0n, leave "closing" so post-commit finalization performs
      // the external rail write outside Store.transact() cleanly.
      if (
        result.heldAmount === "0" &&
        delta === 0n &&
        ((!hasMetered && !isForced) || drainAcked || delayElapsed)
      ) {
        const taxRec = yield* get<TaxState>("harness_tax", id);
        return yield* this.confirmClose(
          id,
          now,
          true,
          true,
          result.billedAmount,
          decimal(BigInt(taxRec?.cumulativeTaxScaled ?? "0")),
          result.receiptUrl,
        );
      }
    }
    return result;
  }

  *hasMeteredBinding(allowanceId: string): Transaction<boolean> {
    let after: string | null = null;
    while (true) {
      const rows: { key: string; value: Binding }[] = yield* scan(
        "settlement_binding",
        "",
        after,
        256,
      );
      for (const row of rows) {
        const b = row.value;
        if (
          b.current.allowanceId === allowanceId &&
          this.hooks.hasMeteredOffering(b.current.offering)
        ) {
          return true;
        }
        for (const seg of b.segments) {
          if (seg.allowanceId === allowanceId && this.hooks.hasMeteredOffering(seg.offering)) {
            return true;
          }
        }
      }
      if (rows.length < 256) break;
      after = rows.at(-1)?.key ?? null;
    }
    return false;
  }
}

// ---------------------------------------------------------------------------
// Main Harness Server Assembly
// ---------------------------------------------------------------------------

async function main() {
  const config = parseCliArgs(process.argv.slice(2));
  const cleanupTempStateDir = () => {
    if (!config.ownsStateDir) return;
    try {
      fs.rmSync(config.stateDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  };

  let pgSql: ReturnType<typeof postgres> | null = null;
  let protocolServerRef: http.Server | null = null;
  let adminServerRef: http.Server | null = null;

  try {
    const durable = new DurableHostState(config.stateDir);
    const targetStore = new ExternalTargetStore(config.stateDir);
    const railStore = new ExternalRailStore(config.stateDir);

    let store: Store;
    if (config.postgresUrl) {
      pgSql = postgres(config.postgresUrl, { max: 4, onnotice: () => {} });
      store = await postgresStore(pgSql);
    } else {
      store = durable.createFileStore();
    }

    async function listAllOrganizations(): Promise<string[]> {
      const orgs = new Set<string>(durable.listOrganizations());
      if (pgSql) {
        const rows = await pgSql<{ organization: string }[]>`
          SELECT DISTINCT organization FROM next_store_rows
          WHERE organization <> '__takoserver_login__'
        `;
        for (const row of rows) {
          if (row.organization) orgs.add(row.organization);
        }
      }
      return [...orgs];
    }

    async function hasLiveSettlementState(): Promise<boolean> {
      for (const org of await listAllOrganizations()) {
        const hasAny = await store.transact(org, function* () {
          const alws = yield* scan("allowance", "", null, 1);
          if (alws.length > 0) return true;
          const bindings = yield* scan("settlement_binding", "", null, 1);
          if (bindings.length > 0) return true;
          let after: string | null = null;
          while (true) {
            const rows: { key: string; value: RecordState }[] = yield* scan(
              "resource",
              "",
              after,
              256,
            );
            for (const row of rows) {
              if (row.value.resource?.settlement !== undefined) return true;
            }
            if (rows.length < 256) break;
            after = rows.at(-1)?.key ?? null;
          }
          return false;
        });
        if (hasAny) return true;
      }
      return false;
    }

    // Enforce HARNESS.md / CORE-DISC-03 Codex H8: refusing --settlement false when live bound data exists.
    if (!config.settlement && (await hasLiveSettlementState())) {
      console.error("Refusing to start with --settlement false while live Settlement state exists");
      if (pgSql) await pgSql.end({ timeout: 3 }).catch(() => undefined);
      cleanupTempStateDir();
      process.exit(1);
    }

    const staticTokens = parseTokensSpec(config.tokensSpec);
    for (const entry of staticTokens.values()) {
      durable.rememberOrg(entry.principal);
    }
    durable.flush();

    const keys = await HostKeys.fromBytes(
      parseHex32(durable.meta.keys.comparisonHex),
      parseHex32(durable.meta.keys.encryptionHex),
    );
    const csrfKey = await crypto.subtle.importKey(
      "raw",
      parseHex32(durable.meta.keys.csrfHex ?? durable.meta.keys.comparisonHex),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign", "verify"],
    );

    const faults = new Map<string, number>();
    const armFault = (point: string, count = 1) => {
      if (count <= 0) faults.delete(point);
      else faults.set(point, count);
    };
    const hasFault = (point: string): boolean => (faults.get(point) ?? 0) > 0;
    const consumeFault = (point: string): boolean => {
      const remaining = faults.get(point) ?? 0;
      if (remaining <= 0) return false;
      if (remaining === 1) faults.delete(point);
      else faults.set(point, remaining - 1);
      return true;
    };

    let transientClockOverrideMs: number | null = null;
    const clock = () => transientClockOverrideMs ?? durable.meta.clockMs;
    const nowIso = () => new Date(clock()).toISOString();

    // Default browser UI accounts (HARNESS.md §2)
    const browserAccounts = new Map<
      string,
      { passwordHash: string; principal: string; actor: string }
    >([
      [
        "alice",
        {
          passwordHash: sha256Buf("alice-pass").toString("hex"),
          principal: "principal-a",
          actor: "alice",
        },
      ],
      [
        "bob",
        {
          passwordHash: sha256Buf("bob-pass").toString("hex"),
          principal: "principal-b",
          actor: "bob",
        },
      ],
    ]);
    const loginSessionFailures = new Map<string, number>();
    const confirmCodeFailures = new Map<string, number>();
    const confirmGetCodeFailures = new Map<string, number>();
    const verifyCodeAttempts = new Map<string, number>();

    let hostOrigin = "";
    let baseUrl = "";
    let identity: ReturnType<typeof createIdentity> | undefined;
    let settlementDomain: HarnessSettlement | undefined;
    let apiInstance!: ReturnType<typeof createApi>;
    let forms: Form[] = [];
    const pendingTimers = new Set<ReturnType<typeof setTimeout>>();

    const receiptUrlFor = (receiptId: string): string | null =>
      config.login ? `${hostOrigin}/receipts/${receiptId}` : null;

    const isMeteredOffering = (ref: OfferingRef): boolean => {
      const found = durable.meta.catalogOfferings.find(
        (o) => o.id === ref.id && o.revision === ref.revision,
      );
      return Boolean(found?.components.some((c) => c.kind === "metered"));
    };

    /**
     * Pure transactional close invoice builder. Reads and mutates ONLY Store buckets
     * inside `organization`'s partition — never touches durable.meta, railStore, or SIGKILL.
     */
    function* finalizePostpaidAllowanceTx(
      organization: string,
      allowance: Allowance,
      now: string,
    ): Transaction<{
      billedAmount: string;
      taxAmount: string;
      receiptUrl: string | null;
      movement: RailMovement | null;
    }> {
      const charged = amount(allowance.chargedAmount);
      const alreadyBilled = amount(allowance.billedAmount);
      const delta = charged - alreadyBilled;
      const taxRec = (yield* get<TaxState>("harness_tax", allowance.id)) ?? {
        rate: "0",
        cumulativeTaxScaled: "0",
        cycleSeq: 0,
      };
      const prevTaxScaled = BigInt(taxRec.cumulativeTaxScaled);
      if (delta <= 0n) {
        return {
          billedAmount: allowance.billedAmount,
          taxAmount: decimal(prevTaxScaled),
          receiptUrl: allowance.receiptUrl,
          movement: null,
        };
      }
      const taxRateScaled = amount(taxRec.rate);
      const deltaTax = computeTaxScaled(delta, taxRateScaled) ?? 0n;
      const total = delta + deltaTax;
      const cumulativeTax = prevTaxScaled + deltaTax;
      const receiptId = `rcpt_close_${allowance.id}`;
      const url = receiptUrlFor(receiptId);

      const receiptSummary: ReceiptSummary = {
        id: receiptId,
        kind: "invoice",
        issuedAt: now,
        asset: allowance.asset,
        subtotal: decimal(delta),
        taxAmount: decimal(deltaTax),
        total: decimal(total),
        url,
      };
      yield* put("settlement_receipt", invertedTimestampKey(now, receiptId), receiptSummary);
      const receiptDoc: ReceiptDocument = {
        id: receiptId,
        principal: organization,
        kind: "invoice",
        allowanceId: allowance.id,
        issuedAt: now,
        asset: allowance.asset,
        subtotal: decimal(delta),
        taxAmount: decimal(deltaTax),
        total: decimal(total),
      };
      yield* put("harness_receipt", receiptId, receiptDoc);
      yield* put("harness_tax", allowance.id, {
        rate: taxRec.rate,
        cumulativeTaxScaled: String(cumulativeTax),
        cycleSeq: taxRec.cycleSeq,
      } satisfies TaxState);

      return {
        billedAmount: allowance.chargedAmount,
        taxAmount: decimal(cumulativeTax),
        receiptUrl: url,
        movement: {
          key: `close-invoice:${allowance.id}`,
          kind: "invoice",
          method: allowance.method,
          amount: decimal(total),
          asset: allowance.asset,
          at: now,
        },
      };
    }

    const target: Target = {
      async execute(job, inputs): Promise<Evidence> {
        const prior = targetStore.getReceipt(job.operationId);
        if (prior) return prior;
        if (targetStore.isFenced(job.operationId)) {
          return { status: "failed", effect: "none", fenced: true };
        }

        if (consumeFault("crash-during-execution")) {
          targetStore.saveUncertain(job, inputs);
          process.kill(process.pid, "SIGKILL");
        }
        if (consumeFault("execution-uncertain")) {
          targetStore.saveUncertain(job, inputs);
          return { status: "unknown" };
        }
        if (consumeFault("private-inputs-expired")) {
          return targetStore.fenceAndFail(job, "none", "private_inputs_expired");
        }
        if (consumeFault("execution-fail-none")) {
          return targetStore.fenceAndFail(job, "none");
        }
        if (consumeFault("execution-fail-partial")) {
          return targetStore.fenceAndFail(job, "partial");
        }

        const receipt = await targetStore.applyJob(job, inputs, nowIso());
        if (consumeFault("crash-after-target-effect")) {
          process.kill(process.pid, "SIGKILL");
        }
        return receipt;
      },

      async reconcile(job): Promise<Evidence> {
        const prior = targetStore.getReceipt(job.operationId);
        if (prior) return prior;
        if (targetStore.isFenced(job.operationId)) {
          return { status: "failed", effect: "none", fenced: true };
        }
        // Stay reconciling:true / effect:"unknown" until admin /target/resolve or operationTimeoutSeconds.
        return { status: "unknown" };
      },

      async fence(job): Promise<Evidence> {
        const prior = targetStore.getReceipt(job.operationId);
        if (prior) return prior;
        return targetStore.fenceAndFail(job, "unknown");
      },

      async observe(organization, resource): Promise<Observation> {
        if (consumeFault("target-unreachable")) {
          throw new Error("Target temporarily unreachable");
        }
        if (durable.meta.exportUnavailable.includes(resource.uid)) {
          if (
            resource.settlement?.allowanceId &&
            resource.settlement.exitDeadline &&
            !durable.meta.exportOutages[resource.uid]
          ) {
            durable.meta.exportOutages[resource.uid] = {
              organization,
              allowanceId: resource.settlement.allowanceId,
              generation: resource.generation,
              startedAt: nowIso(),
            };
            durable.flush();
          }
          throw new Error("Export temporarily unavailable");
        }
        const entity = targetStore.getEntity(resource.uid);
        if (!entity) {
          return { observed: { entryExists: false }, output: {}, observedAt: nowIso() };
        }
        return {
          observed: structuredClone(entity.observed),
          output: structuredClone(entity.output),
          observedAt: nowIso(),
        };
      },
    };

    function resolveGrantsFor(principal: Principal): Grants {
      const specific = durable.meta.permissions[permKey(principal.organization, principal.actor)];
      const orgWide = durable.meta.permissions[permKey(principal.organization, null)];

      if (specific?.read === false || orgWide?.read === false) {
        throw new Problem(403, "forbidden");
      }

      const isDefaultReadOnly = principal.actor === "member-ro";
      const write =
        specific?.write ?? specific?.fund ?? orgWide?.write ?? orgWide?.fund ?? !isDefaultReadOnly;
      const billing = specific?.read ?? orgWide?.read ?? true;
      return { write, billing };
    }

    function* authorizePrincipal(p: Principal): Transaction<Grants> {
      if (p.sessionId !== null && identity) {
        const idGrants = yield* identity.authorize(p);
        const specific = durable.meta.permissions[permKey(p.organization, p.actor)];
        const orgWide = durable.meta.permissions[permKey(p.organization, null)];
        if (specific?.read === false || orgWide?.read === false) {
          throw new Problem(403, "forbidden");
        }
        return {
          write: specific?.write ?? orgWide?.write ?? idGrants.write,
          billing: idGrants.billing,
        };
      }
      return resolveGrantsFor(p);
    }

    async function authenticateRequest(request: Request): Promise<Principal> {
      let resolved: Principal;
      if (staticTokens.size === 0 && !config.login) {
        resolved = { organization: "loopback", actor: "local", sessionId: null };
      } else {
        const auth = request.headers.get("Authorization");
        const match = auth ? /^Bearer ([^\s,]+)$/i.exec(auth) : null;
        const token = match?.[1];
        if (!token) throw new Problem(401, "unauthenticated");

        const staticEntry = staticTokens.get(token);
        if (staticEntry) {
          resolved = {
            organization: staticEntry.principal,
            actor: staticEntry.actor ?? "owner",
            sessionId: null,
          };
        } else if (identity) {
          resolved = await identity.authenticateBearer(token, new Date(clock()));
        } else {
          throw new Problem(401, "unauthenticated");
        }
      }
      const method = request.method.toUpperCase();
      if (
        (method === "POST" || method === "PUT" || method === "DELETE") &&
        consumeFault("rate-limited")
      ) {
        throw new Problem(429, "rate-limited");
      }
      return resolved;
    }

    async function maintainAll(organization: string): Promise<void> {
      let iterations = 0;
      while (iterations < 1000) {
        const res = await apiInstance.host.maintain(organization, 256);
        iterations += 1;
        if (!res.more) break;
      }
    }

    async function listAllPending(organization: string): Promise<string[]> {
      const all: string[] = [];
      let after: string | null = null;
      while (true) {
        const page = await apiInstance.host.pending(organization, after, 256);
        all.push(...page);
        if (page.length < 256) break;
        after = page.at(-1) ?? null;
      }
      return all;
    }

    async function listAllAllowances(organization: string): Promise<Allowance[]> {
      if (!settlementDomain) return [];
      const domain = settlementDomain;
      return store.transact(organization, function* () {
        const all: Allowance[] = [];
        let after: string | null = null;
        while (true) {
          const page: Allowance[] = yield* domain.allowances(true, after, 256);
          all.push(...page);
          if (page.length < 256) break;
          after = page.at(-1)?.id ?? null;
        }
        return all;
      });
    }

    async function dispatchAndFinalize(organization: string, operationId: string): Promise<void> {
      const settled = await apiInstance.host.dispatch(organization, operationId, target);
      if (settled && settled.status !== "pending" && settlementDomain) {
        await maybeFinalizeClosingAllowances(organization);
      }
    }

    async function maybeFinalizeClosingAllowances(organization: string): Promise<void> {
      if (!settlementDomain) return;
      const domain = settlementDomain;
      const now = nowIso();
      const allowances = await listAllAllowances(organization);
      for (const a of allowances) {
        if (a.status !== "closing" || a.heldAmount !== "0") continue;

        // Phase 1: read-only check whether this closing allowance can finalize now.
        const plan = await store.transact(organization, function* () {
          const cur = yield* get<Allowance>("allowance", a.id);
          if (cur?.status !== "closing" || cur.heldAmount !== "0") return null;
          const drainRec = yield* get<DrainState>("harness_drain", a.id);
          const stoppedAt = cur.stoppedAt;
          const isForced = stoppedAt !== null && drainRec?.forcedStoppedAt === stoppedAt;
          const drainAcked = stoppedAt !== null && drainRec?.ackedStoppedAt === stoppedAt;
          const delayElapsed =
            stoppedAt !== null &&
            Date.parse(now) >= Date.parse(stoppedAt) + domain.config.usageDelayLimitSeconds * 1000;
          const hasMetered = yield* domain.hasMeteredBinding(a.id);
          if (!((!hasMetered && !isForced) || drainAcked || delayElapsed)) return null;

          const delta = amount(cur.chargedAmount) - amount(cur.billedAmount);
          const taxRec = yield* get<TaxState>("harness_tax", a.id);
          const taxRateScaled = amount(taxRec?.rate ?? "0");
          const deltaTax = delta > 0n ? (computeTaxScaled(delta, taxRateScaled) ?? 0n) : 0n;
          return { cur, delta, deltaTax };
        });
        if (!plan) continue;

        // Phase 2: external write-ahead rail movement OUTSIDE Store.transact().
        if (plan.delta > 0n) {
          railStore.recordMovementOnce({
            key: `close-invoice:${a.id}`,
            kind: "invoice",
            method: plan.cur.method,
            amount: decimal(plan.delta + plan.deltaTax),
            asset: plan.cur.asset,
            at: now,
          });
          if (consumeFault("crash-after-rail-effect")) {
            process.kill(process.pid, "SIGKILL");
          }
        }

        // Phase 3: pure Store transaction committing receipts, tax state, and closed status.
        const committedMovement = await store.transact(organization, function* () {
          const cur = yield* get<Allowance>("allowance", a.id);
          if (cur?.status !== "closing" || cur.heldAmount !== "0") return null;
          const finalized = yield* finalizePostpaidAllowanceTx(organization, cur, now);
          yield* domain.confirmClose(
            a.id,
            now,
            true,
            true,
            finalized.billedAmount,
            finalized.taxAmount,
            finalized.receiptUrl,
          );
          return finalized.movement;
        });

        // Phase 4: idempotent post-commit rail reconciliation if committed delta needed a movement.
        if (committedMovement) {
          railStore.recordMovementOnce(committedMovement);
        }
      }
    }

    async function pauseComputeOnStoppedAllowances(organization: string): Promise<void> {
      if (!settlementDomain) return;
      await store.transact(organization, function* () {
        let after: string | null = null;
        while (true) {
          const rows: { key: string; value: Binding }[] = yield* scan(
            "settlement_binding",
            "",
            after,
            256,
          );
          for (const row of rows) {
            const b = row.value;
            if (!b.current.allowanceId || !b.current.exitDeadline || b.current.paused) continue;
            if (b.current.offering.id === "greeting-standard") {
              const a = yield* get<Allowance>("allowance", b.current.allowanceId);
              if (a && a.stoppedAt !== null) {
                b.current.paused = true;
                yield* put("settlement_binding", row.key, b);
              }
            }
          }
          if (rows.length < 256) break;
          after = rows.at(-1)?.key ?? null;
        }
      });
    }

    async function expirePendingCheckouts(now: string): Promise<void> {
      if (!settlementDomain) return;
      const nowMs = Date.parse(now);
      const domain = settlementDomain;
      for (const [attemptId, entry] of Object.entries(durable.meta.pendingCheckoutExpiry)) {
        if (Date.parse(entry.expiresAt) > nowMs) continue;
        const attempt = await store.transact(entry.organization, () =>
          get<FundingAttempt>("settlement_funding", attemptId),
        );
        if (attempt && attempt.status === "pending") {
          await confirmFunding(domain, store, entry.organization, {
            principal: entry.organization,
            allowanceId: entry.allowanceId,
            attemptId,
            amount: attempt.amount,
            asset: attempt.asset,
            outcome: "failed",
            detail: "Checkout session expired",
            at: now,
          });
        }
        delete durable.meta.pendingCheckoutExpiry[attemptId];
        durable.flush();
      }
    }

    async function ensureMember(principal: string, actor: string): Promise<void> {
      if (!identity) return;
      const key = permKey(principal, actor);
      if (durable.meta.provisionedMembers[key]) return;
      await identity.setMembership(principal, { actor, write: true, billing: true });
      durable.meta.provisionedMembers[key] = true;
      durable.flush();
    }

    function rebuildApi(): void {
      const delisted = new Set(durable.meta.delistedForms);
      forms = buildForms(config.privateInputs, delisted);

      if (config.settlement) {
        settlementDomain = new HarnessSettlement(
          {
            currency: "USD",
            offerings: durable.meta.catalogOfferings,
            active: durable.meta.activeOfferings,
            methods: defaultPaymentMethods(),
            taxMode: "exclusive",
            publicOfferings: config.publicOfferings,
            reconcileLimitSeconds: 600,
            usageDelayLimitSeconds: 300,
            includedEligible: (org) => durable.meta.includedEntitlement[org] ?? false,
          },
          {
            consumeFault,
            hasMeteredOffering: isMeteredOffering,
          },
        );
      } else {
        settlementDomain = undefined;
      }

      const schemes = staticTokens.size === 0 && !config.login ? [] : ["Bearer"];

      apiInstance = createApi({
        baseUrl,
        keys,
        store,
        forms,
        capacity: 1000,
        clock,
        operationTimeoutSeconds: config.operationTimeoutSeconds,
        dispatchLeaseMs: 1,
        publicForms: config.publicForms,
        authenticationSchemes: schemes,
        origins: [hostOrigin, ...config.corsOrigins],
        identity,
        ...(identity
          ? {
              verification: {
                csrfKey,
                authenticate: async (request) => {
                  const sess = getBrowserSessionFromCookieHeader(request.headers.get("cookie"));
                  if (!sess || !identity) return null;
                  await identity.setOrganization(
                    sess.principal,
                    durable.meta.orgLabels[sess.principal] ?? null,
                  );
                  await ensureMember(sess.principal, sess.actor);
                  return {
                    proof: { trustedActor: sess.actor },
                    sessionBinding: sess.id,
                    organizations: [
                      {
                        id: sess.principal,
                        label: durable.meta.orgLabels[sess.principal] ?? sess.principal,
                      },
                    ],
                  };
                },
                allowCodeAttempt: async (_request, attemptId, sessionBinding) => {
                  const attemptKey = `${sessionBinding}\u0000${attemptId}`;
                  const next = (verifyCodeAttempts.get(attemptKey) ?? 0) + 1;
                  verifyCodeAttempts.set(attemptKey, next);
                  if (next > 10) return { allowed: false, retryAfterSeconds: 60 };
                  return { allowed: true };
                },
              },
            }
          : {}),
        authenticate: authenticateRequest,
        authorize: authorizePrincipal,
        target,
        ...(settlementDomain
          ? {
              settlement: {
                domain: settlementDomain,
                termsUrl: TERMS_ROOT,
                verifyPostpaid: async (_p, _method, _asset, _cap) => {
                  if (consumeFault("payment-decline")) return false;
                  return true;
                },
                funding: async (request) => {
                  if (consumeFault("payment-decline")) {
                    return { status: "declined", detail: "Payment declined by test fault" };
                  }
                  const expiresAt = new Date(clock() + CHECKOUT_TTL_MS).toISOString();
                  durable.meta.pendingCheckoutExpiry[request.attemptId] = {
                    organization: request.organization,
                    allowanceId: request.allowanceId,
                    expiresAt,
                  };
                  durable.flush();
                  return {
                    status: "pending",
                    nextAction: {
                      kind: "redirect",
                      url: `https://checkout.host.example/checkout/${request.attemptId}`,
                      instructions: "Complete payment checkout to confirm this allowance.",
                    },
                  };
                },
              },
            }
          : {}),
        notify: async (organization, operationId) => {
          if (consumeFault("crash-after-accept")) {
            process.kill(process.pid, "SIGKILL");
          }
          const immediateCrash =
            hasFault("crash-during-execution") || hasFault("crash-after-target-effect");
          if (config.execDelayMs === 0 || immediateCrash) {
            await dispatchAndFinalize(organization, operationId);
          } else {
            const timer = setTimeout(() => {
              pendingTimers.delete(timer);
              void dispatchAndFinalize(organization, operationId).catch(() => undefined);
            }, config.execDelayMs);
            pendingTimers.add(timer);
          }
        },
      });
    }

    // -------------------------------------------------------------------------
    // Browser Direct-Login & Receipt Routes (HARNESS.md §2, outside {root})
    // -------------------------------------------------------------------------

    function parseCookie(header: string | null, name: string): string | null {
      if (!header) return null;
      const matches = header
        .split(";")
        .map((part) => part.trim())
        .filter((part) => part.startsWith(`${name}=`));
      return matches.length === 1 ? (matches[0]?.slice(name.length + 1) ?? null) : null;
    }

    function getBrowserSessionFromCookieHeader(header: string | null): BrowserSessionRecord | null {
      const cookieVal = parseCookie(header, "takoform_browser_session");
      if (!cookieVal) return null;
      return Object.hasOwn(durable.meta.browserSessions, cookieVal)
        ? (durable.meta.browserSessions[cookieVal] ?? null)
        : null;
    }

    function getBrowserSession(req: http.IncomingMessage): BrowserSessionRecord | null {
      return getBrowserSessionFromCookieHeader(req.headers.cookie ?? null);
    }

    async function readNodeBody(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > maxBytes) throw new Problem(413, "content-too-large");
        chunks.push(buf);
      }
      return Buffer.concat(chunks);
    }

    function sendJson(
      res: http.ServerResponse,
      status: number,
      body: unknown,
      extraHeaders: Record<string, string> = {},
    ): void {
      const payload = Buffer.from(JSON.stringify(body), "utf8");
      res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Length": String(payload.length),
        ...extraHeaders,
      });
      res.end(payload);
    }

    function sendProblemJson(
      res: http.ServerResponse,
      status: number,
      body: unknown,
      extraHeaders: Record<string, string> = {},
    ): void {
      const payload = Buffer.from(JSON.stringify(body), "utf8");
      res.writeHead(status, {
        "Content-Type": "application/problem+json",
        "Cache-Control": "no-store",
        "Content-Length": String(payload.length),
        ...extraHeaders,
      });
      res.end(payload);
    }

    function sendHtml(
      res: http.ServerResponse,
      status: number,
      html: string,
      extraHeaders: Record<string, string> = {},
    ): void {
      const payload = Buffer.from(html, "utf8");
      res.writeHead(status, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Length": String(payload.length),
        ...extraHeaders,
      });
      res.end(payload);
    }

    function rawHeaderValues(req: http.IncomingMessage, nameLower: string): string[] {
      const values: string[] = [];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        if ((req.rawHeaders[i] ?? "").toLowerCase() === nameLower) {
          values.push(req.rawHeaders[i + 1] ?? "");
        }
      }
      return values;
    }

    function validateLoopbackBrowserHeaders(
      req: http.IncomingMessage,
      res: http.ServerResponse,
    ): boolean {
      const expectedHost = new URL(hostOrigin).host;
      const hostValues = rawHeaderValues(req, "host");
      if (hostValues.length !== 1 || hostValues[0] !== expectedHost) {
        sendJson(res, 400, { error: "invalid host header" });
        return false;
      }
      const originValues = rawHeaderValues(req, "origin");
      if (originValues.length > 1) {
        sendJson(res, 403, { error: "repeated origin header" });
        return false;
      }
      if (originValues.length === 1) {
        const origin = originValues[0] ?? "";
        if (origin !== hostOrigin) {
          sendJson(res, 403, { error: "disallowed origin" });
          return false;
        }
      }
      const sfsValues = rawHeaderValues(req, "sec-fetch-site");
      if (sfsValues.length > 1) {
        sendJson(res, 403, { error: "repeated sec-fetch-site header" });
        return false;
      }
      if (sfsValues.length === 1) {
        const sfs = (sfsValues[0] ?? "").trim().toLowerCase();
        if (sfs !== "same-origin" && sfs !== "none") {
          sendJson(res, 403, { error: "disallowed sec-fetch-site" });
          return false;
        }
      }
      return true;
    }

    async function handleBrowserRoute(
      req: http.IncomingMessage,
      res: http.ServerResponse,
      rawUrl: string,
    ): Promise<boolean> {
      // Only handle external browser routes outside /takoform/v1/*.
      // Never intercept /takoform/v1/* (including /takoform/v1/login/verify/*), so
      // transport.ts raw-path validation and createApi({ verification }) own all API paths.
      const qIdx = rawUrl.indexOf("?");
      const rawPathPart = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
      const isExternalBrowserPath =
        rawPathPart === "/login-session" ||
        rawPathPart === "/login-confirm" ||
        rawPathPart.startsWith("/receipts/");
      if (!isExternalBrowserPath) return false;

      const validatedPath = validatedRawPath(`${hostOrigin}${rawUrl}`);
      if (validatedPath === null || rawUrl.includes("#")) {
        sendJson(res, 400, { error: "invalid request path" });
        return true;
      }
      if (!validateLoopbackBrowserHeaders(req, res)) return true;

      const pathname = validatedPath;
      const rawQuery = qIdx === -1 ? "" : rawUrl.slice(qIdx + 1);
      if (rawQuery.length > 0) {
        for (const component of rawQuery.split("&")) {
          try {
            decodeURIComponent(component.replace(/\+/g, " "));
          } catch {
            sendJson(res, 400, { error: "invalid query encoding" });
            return true;
          }
        }
      }
      const searchParams = new URLSearchParams(rawQuery);

      if (pathname === "/login-session") {
        if (!config.login) {
          sendJson(res, 404, { error: "login disabled" });
          return true;
        }
        if (req.method !== "POST") {
          sendJson(res, 405, { error: "method not allowed" });
          return true;
        }
        const raw = await readNodeBody(req, 16384);
        let body: Record<string, unknown>;
        try {
          body = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
        } catch {
          sendJson(res, 400, { error: "invalid json" });
          return true;
        }
        const username = typeof body.username === "string" ? body.username : "";
        const password = typeof body.password === "string" ? body.password : "";
        const failCount = loginSessionFailures.get(username) ?? 0;
        if (failCount >= 10) {
          sendJson(res, 429, { error: "rate limited" }, { "Retry-After": "60" });
          return true;
        }
        const acct = browserAccounts.get(username);
        const candidateHash = sha256Buf(password).toString("hex");
        const valid =
          acct !== undefined &&
          timingSafeEqual(Buffer.from(acct.passwordHash, "hex"), Buffer.from(candidateHash, "hex"));
        if (!valid || !acct) {
          loginSessionFailures.set(username, failCount + 1);
          sendJson(res, 401, { error: "invalid credentials" });
          return true;
        }
        loginSessionFailures.delete(username);
        const sessionId = randomBytes(24).toString("hex");
        durable.meta.browserSessions[sessionId] = {
          id: sessionId,
          username,
          principal: acct.principal,
          actor: acct.actor,
          createdAt: nowIso(),
        };
        durable.flush();
        sendJson(
          res,
          200,
          { authenticated: true, principal: acct.principal, username },
          {
            "Set-Cookie": `takoform_browser_session=${sessionId}; HttpOnly; SameSite=Lax; Path=/`,
          },
        );
        return true;
      }

      if (pathname === "/login-confirm") {
        if (!config.login || !identity) {
          sendJson(res, 404, { error: "login disabled" });
          return true;
        }
        // Never accept API Bearer tokens on browser confirmation routes.
        const browserSess = getBrowserSession(req);
        if (!browserSess) {
          sendJson(res, 401, { error: "browser session required" });
          return true;
        }

        if (req.method === "GET") {
          const codeParam = searchParams.get("code");
          let matchedEntry: LoginAdminEntry | null = null;
          if (codeParam) {
            const getFails = confirmGetCodeFailures.get(browserSess.id) ?? 0;
            if (getFails >= 10) {
              sendJson(res, 429, { error: "rate limited" }, { "Retry-After": "60" });
              return true;
            }
            for (const entry of Object.values(durable.meta.loginAdminIndex)) {
              if (constantTimeEquals(entry.userCode, codeParam)) {
                const live = await identity.describeLogin(entry.id, new Date(clock()));
                if (live) {
                  matchedEntry = entry;
                }
                break;
              }
            }
            if (!matchedEntry) {
              confirmGetCodeFailures.set(browserSess.id, getFails + 1);
            } else {
              confirmGetCodeFailures.delete(browserSess.id);
            }
          }

          let csrfToken: string | null = null;
          if (matchedEntry) {
            csrfToken = randomBytes(24).toString("hex");
            durable.meta.csrfTokens[csrfToken] = {
              token: csrfToken,
              browserSessionId: browserSess.id,
              loginId: matchedEntry.id,
              used: false,
            };
            durable.flush();
          }

          const accept = String(req.headers.accept ?? "");
          if (accept.includes("application/json")) {
            sendJson(res, 200, {
              clientName: matchedEntry?.clientName ?? null,
              csrfToken,
            });
          } else {
            const clientLabel = escapeHtml(matchedEntry?.clientName ?? "");
            const hiddenCsrf = csrfToken
              ? `<input type="hidden" name="csrfToken" value="${escapeHtml(csrfToken)}">`
              : "";
            sendHtml(
              res,
              200,
              `<!doctype html><html><body><h1>Confirm Login</h1><p>${clientLabel}</p><form method="POST" action="/login-confirm">${hiddenCsrf}<input name="userCode" value="${escapeHtml(codeParam ?? "")}"><button type="submit" name="decision" value="approve">Approve</button><button type="submit" name="decision" value="deny">Deny</button></form></body></html>`,
            );
          }
          return true;
        }

        if (req.method === "POST") {
          const raw = await readNodeBody(req, 16384);
          const contentType = String(req.headers["content-type"] ?? "").toLowerCase();
          let csrfToken = "";
          let userCode = "";
          let decision = "";
          if (contentType.includes("application/x-www-form-urlencoded")) {
            const params = new URLSearchParams(raw.toString("utf8"));
            csrfToken = params.get("csrfToken") ?? "";
            userCode = params.get("userCode") ?? "";
            decision = params.get("decision") ?? "";
          } else if (contentType.includes("application/json")) {
            try {
              const parsed = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
              csrfToken = typeof parsed.csrfToken === "string" ? parsed.csrfToken : "";
              userCode = typeof parsed.userCode === "string" ? parsed.userCode : "";
              decision = typeof parsed.decision === "string" ? parsed.decision : "";
            } catch {
              sendJson(res, 400, { error: "invalid json" });
              return true;
            }
          } else {
            sendJson(res, 415, { error: "unsupported media type" });
            return true;
          }

          if (!csrfToken) {
            sendJson(res, 403, { error: "missing csrfToken" });
            return true;
          }
          const csrfRec = Object.hasOwn(durable.meta.csrfTokens, csrfToken)
            ? durable.meta.csrfTokens[csrfToken]
            : undefined;
          if (!csrfRec || csrfRec.used || csrfRec.browserSessionId !== browserSess.id) {
            sendJson(res, 403, { error: "invalid csrfToken" });
            return true;
          }

          const attempts = confirmCodeFailures.get(browserSess.id) ?? 0;
          if (attempts >= 10) {
            sendJson(res, 429, { error: "rate limited" }, { "Retry-After": "60" });
            return true;
          }

          // Burn single-use CSRF token BEFORE validating userCode/decision so failed guesses
          // can never replay the same CSRF token.
          csrfRec.used = true;
          durable.flush();

          const entry = Object.hasOwn(durable.meta.loginAdminIndex, csrfRec.loginId)
            ? durable.meta.loginAdminIndex[csrfRec.loginId]
            : undefined;
          if (!entry || !constantTimeEquals(entry.userCode, userCode)) {
            confirmCodeFailures.set(browserSess.id, attempts + 1);
            sendJson(res, 400, { error: "invalid userCode" });
            return true;
          }

          if (decision !== "approve" && decision !== "deny") {
            sendJson(res, 400, { error: "invalid decision" });
            return true;
          }

          try {
            if (decision === "approve") {
              await identity.setOrganization(
                browserSess.principal,
                durable.meta.orgLabels[browserSess.principal] ?? null,
              );
              await ensureMember(browserSess.principal, browserSess.actor);
              await identity.approveLogin(
                {
                  id: entry.id,
                  userCode,
                  proof: { trustedActor: browserSess.actor },
                  organization: browserSess.principal,
                },
                new Date(clock()),
              );
            } else {
              await identity.denyLogin(
                {
                  id: entry.id,
                  userCode,
                  proof: { trustedActor: browserSess.actor },
                },
                new Date(clock()),
              );
            }
            sendJson(res, 200, { status: decision === "approve" ? "approved" : "denied" });
          } catch (error) {
            const status = error instanceof Problem ? error.status : 500;
            sendJson(res, status, { error: error instanceof Error ? error.message : "failed" });
          }
          return true;
        }
        sendJson(res, 405, { error: "method not allowed" });
        return true;
      }

      if (pathname.startsWith("/receipts/")) {
        if (!config.login) {
          sendJson(res, 404, { error: "not found" });
          return true;
        }
        if (req.method !== "GET") {
          sendJson(res, 405, { error: "method not allowed" });
          return true;
        }
        const receiptId = pathname.slice("/receipts/".length);
        if (!IDENTIFIER_RE.test(receiptId)) {
          sendJson(res, 400, { error: "invalid receipt id" });
          return true;
        }
        const browserSess = getBrowserSession(req);
        if (!browserSess) {
          sendJson(res, 401, { error: "browser session required" });
          return true;
        }
        try {
          resolveGrantsFor({
            organization: browserSess.principal,
            actor: browserSess.actor,
            sessionId: null,
          });
        } catch (error) {
          const status = error instanceof Problem ? error.status : 403;
          sendJson(res, status, { error: "forbidden" });
          return true;
        }
        const doc = await store.transact(browserSess.principal, () =>
          get<ReceiptDocument>("harness_receipt", receiptId),
        );
        if (!doc || doc.principal !== browserSess.principal) {
          sendJson(res, 404, { error: "not found" });
          return true;
        }
        sendJson(res, 200, doc);
        return true;
      }

      return false;
    }

    // -------------------------------------------------------------------------
    // Protocol HTTP Server (preserves exact raw wire URL, headers, and bytes)
    // -------------------------------------------------------------------------

    const protocolServer = http.createServer(async (req, res) => {
      try {
        const rawUrl = req.url ?? "/";
        if (await handleBrowserRoute(req, res, rawUrl)) return;

        const method = (req.method ?? "GET").toUpperCase();
        const headers = new Headers();
        for (let i = 0; i < req.rawHeaders.length; i += 2) {
          const key = req.rawHeaders[i] ?? "";
          const value = req.rawHeaders[i + 1] ?? "";
          if (!key) continue;
          headers.append(key, value);
        }

        let rawBody: Buffer | undefined;
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        let bufferedBytes = 0;
        const readLimit = config.maxRequestBytes + 1;
        for await (const chunk of req) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += buf.length;
          if (bufferedBytes < readLimit) {
            const take = Math.min(buf.length, readLimit - bufferedBytes);
            chunks.push(take === buf.length ? buf : buf.subarray(0, take));
            bufferedBytes += take;
          }
        }
        if (totalBytes > 0) {
          rawBody = Buffer.concat(chunks);
          if (!headers.has("Content-Length")) {
            headers.set("Content-Length", String(totalBytes));
          }
        }

        const canAttachBody = method !== "GET" && method !== "HEAD" && rawBody !== undefined;
        const webRequest = new Request(`${hostOrigin}/placeholder`, {
          method,
          headers,
          ...(canAttachBody ? { body: new Uint8Array(rawBody as Buffer) } : {}),
        });
        Object.defineProperty(webRequest, "url", {
          value: `${hostOrigin}${rawUrl}`,
          configurable: true,
        });

        const webResponse = await apiInstance.fetch(webRequest);
        const responseBuf = Buffer.from(await webResponse.arrayBuffer());

        // Observe POST {root}/login responses purely for test-harness admin index (userCode -> id).
        if (
          config.login &&
          method === "POST" &&
          rawUrl === "/takoform/v1/login" &&
          webResponse.status === 202
        ) {
          try {
            const parsed = JSON.parse(responseBuf.toString("utf8")) as {
              id?: string;
              userCode?: string;
              expiresAt?: string;
            };
            if (typeof parsed.id === "string" && typeof parsed.userCode === "string") {
              let clientName: string | null = null;
              if (rawBody && rawBody.length > 0) {
                try {
                  const reqJson = JSON.parse(rawBody.toString("utf8")) as { clientName?: unknown };
                  if (typeof reqJson.clientName === "string") clientName = reqJson.clientName;
                } catch {
                  // ignore
                }
              }
              durable.meta.loginAdminIndex[parsed.id] = {
                id: parsed.id,
                userCode: parsed.userCode,
                clientName,
                expiresAt: parsed.expiresAt ?? nowIso(),
              };
              durable.flush();
            }
          } catch {
            // ignore
          }
        }

        // After POST {root}/allowances/{id}/close commits outside Store.transact(), pause
        // compute bindings on stopped allowances and finalize any delta > 0n close via
        // external write-ahead rail settlement.
        if (
          config.settlement &&
          method === "POST" &&
          (webResponse.status === 200 || webResponse.status === 202)
        ) {
          const closeMatch =
            /^\/takoform\/v1\/allowances\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/close$/.exec(rawUrl);
          if (closeMatch?.[1]) {
            const closeOrg = await findAllowanceOrg(closeMatch[1]);
            if (closeOrg) {
              await pauseComputeOnStoppedAllowances(closeOrg);
              await maybeFinalizeClosingAllowances(closeOrg);
            }
          }
        }

        const outHeaders: Record<string, string | string[]> = {};
        webResponse.headers.forEach((value, key) => {
          const lower = key.toLowerCase();
          if (lower === "content-length" || lower === "set-cookie") return;
          outHeaders[key] = value;
        });
        const setCookies =
          typeof webResponse.headers.getSetCookie === "function"
            ? webResponse.headers.getSetCookie()
            : [];
        if (setCookies.length > 0) {
          outHeaders["set-cookie"] = setCookies;
        }
        if (method !== "HEAD") {
          outHeaders["content-length"] = String(responseBuf.length);
        }
        res.writeHead(webResponse.status, outHeaders);
        res.end(method === "HEAD" ? undefined : responseBuf);
      } catch (error) {
        if (!res.headersSent) {
          const status = error instanceof Problem ? error.status : 500;
          sendProblemJson(res, status, {
            type:
              error instanceof Problem
                ? `https://takoform.com/v1/problems/${error.code}`
                : "about:blank",
            title: error instanceof Error ? error.message : "Internal error",
            status,
          });
        } else if (!res.writableEnded) {
          res.end();
        }
      }
    });
    protocolServerRef = protocolServer;

    // -------------------------------------------------------------------------
    // Admin HTTP Server (HARNESS.md §5)
    // -------------------------------------------------------------------------

    async function findOperationOrg(operationId: string): Promise<string | null> {
      for (const org of await listAllOrganizations()) {
        const found = await store.transact(org, () => get("operation", operationId));
        if (found) return org;
      }
      return null;
    }

    async function findAllowanceOrg(allowanceId: string): Promise<string | null> {
      for (const org of await listAllOrganizations()) {
        const found = await store.transact(org, () => get("allowance", allowanceId));
        if (found) return org;
      }
      return null;
    }

    async function findResourceOrg(resourceUid: string): Promise<string | null> {
      for (const org of await listAllOrganizations()) {
        const found = await store.transact(org, function* () {
          const res = yield* get("resource", resourceUid);
          if (res) return true;
          const bind = yield* get("settlement_binding", resourceUid);
          return bind !== null;
        });
        if (found) return org;
      }
      return null;
    }

    async function findAttemptOrg(
      attemptId: string,
    ): Promise<{ org: string; attempt: FundingAttempt } | null> {
      for (const org of await listAllOrganizations()) {
        const attempt = await store.transact(org, () =>
          get<FundingAttempt>("settlement_funding", attemptId),
        );
        if (attempt) return { org, attempt };
      }
      return null;
    }

    async function handleAdminUsage(body: Record<string, unknown>): Promise<unknown> {
      if (!settlementDomain) throw new Problem(404, "not-found");
      const domain = settlementDomain;

      if (typeof body.measurementId !== "string" || body.measurementId.length === 0) {
        throw new Problem(400, "invalid-request");
      }
      if (
        typeof body.resourceUid !== "string" ||
        typeof body.componentId !== "string" ||
        typeof body.quantity !== "string" ||
        typeof body.periodStart !== "string" ||
        typeof body.periodEnd !== "string"
      ) {
        throw new Problem(400, "invalid-request");
      }
      let suppliedAllowanceId: string | null = null;
      if (body.allowanceId !== undefined) {
        if (typeof body.allowanceId !== "string" || !IDENTIFIER_RE.test(body.allowanceId)) {
          throw new Problem(400, "invalid-request");
        }
        suppliedAllowanceId = body.allowanceId;
      }
      const startParsed = parseTimestamp(body.periodStart);
      const endParsed = parseTimestamp(body.periodEnd);
      if (!startParsed || !endParsed || !/^(0|[1-9][0-9]{0,17})$/.test(body.quantity)) {
        throw new Problem(400, "invalid-request");
      }
      const now = nowIso();
      if (endParsed.canonical > now || startParsed.canonical > endParsed.canonical) {
        throw new Problem(400, "invalid-request");
      }

      const org = await findResourceOrg(body.resourceUid);
      if (!org) throw new Problem(404, "not-found");

      const reading = {
        measurementId: body.measurementId,
        resourceUid: body.resourceUid,
        componentId: body.componentId,
        quantity: body.quantity,
        periodStart: startParsed.canonical,
        periodEnd: endParsed.canonical,
        recordedAt: now,
      };

      const result = await store.transact(org, function* () {
        const binding = yield* get<Binding>("settlement_binding", reading.resourceUid);
        if (!binding) invalidSpec();

        // Check idempotent replay first (both single and parts), including optional allowanceId.
        const prior = yield* get<{
          kind?: "single" | "parts";
          reading: typeof reading;
          records?: unknown[];
        }>("settlement_measurement", reading.measurementId);
        if (prior) {
          const priorMeta = yield* get<UsageReplayMeta>(
            "harness_usage_meta",
            reading.measurementId,
          );
          const sameCore =
            prior.reading.resourceUid === reading.resourceUid &&
            prior.reading.componentId === reading.componentId &&
            prior.reading.quantity === reading.quantity &&
            prior.reading.periodStart === reading.periodStart &&
            prior.reading.periodEnd === reading.periodEnd &&
            (priorMeta?.allowanceId ?? null) === suppliedAllowanceId;
          if (!sameCore) throw new Problem(409, "idempotency-conflict");
          return { replayed: true };
        }

        if (suppliedAllowanceId !== null) {
          const alw = yield* get<Allowance>("allowance", suppliedAllowanceId);
          if (!alw) throw new Problem(404, "not-found");
          const matchesBinding = binding.segments.some((s) => {
            if (s.allowanceId !== suppliedAllowanceId) return false;
            if (reading.periodStart === reading.periodEnd) {
              return s.at <= reading.periodStart && (!s.end || reading.periodStart < s.end);
            }
            return s.at < reading.periodEnd && (!s.end || s.end > reading.periodStart);
          });
          if (!matchesBinding) invalidSpec();
        }

        // Collect boundary timestamps (segment switches, delete intervals, window expiries, stop intervals).
        const boundaries = new Set<string>([reading.periodStart, reading.periodEnd]);
        const addBound = (at: string | null | undefined) => {
          if (at && at > reading.periodStart && at < reading.periodEnd) boundaries.add(at);
        };
        for (const seg of binding.segments) {
          addBound(seg.at);
          addBound(seg.end);
        }
        const deleteGaps = binding.deleteIntervals ?? [];
        for (const gap of deleteGaps) {
          addBound(gap.start);
          addBound(gap.end);
        }
        const stoppedByAllowance = new Map<string, { start: string; end: string | null }[]>();
        for (const allowanceId of new Set(
          binding.segments.map((s) => s.allowanceId).filter((v): v is string => v !== null),
        )) {
          const a = yield* get<Allowance>("allowance", allowanceId);
          const rel = binding.segments.filter((s) => s.allowanceId === allowanceId);
          const addScoped = (at: string | null | undefined) => {
            if (at && rel.some((s) => at >= s.at && (!s.end || at <= s.end))) addBound(at);
          };
          addScoped(a?.windowExpiresAt);
          const ranges: { start: string; end: string | null }[] = [];
          let after: string | null = null;
          while (true) {
            const rows: { key: string; value: { start: string; end: string | null } }[] =
              yield* scan("settlement_stop", `${allowanceId}:`, after, 256);
            for (const row of rows) {
              ranges.push(row.value);
              addScoped(row.value.start);
              addScoped(row.value.end);
            }
            if (rows.length < 256) break;
            after = rows.at(-1)?.key ?? null;
          }
          stoppedByAllowance.set(allowanceId, ranges);
        }

        const edges = [...boundaries].sort();
        if (edges.length <= 2) {
          const rec = yield* domain.recordMetered(reading, now);
          yield* put("harness_usage_meta", reading.measurementId, {
            allowanceId: suppliedAllowanceId,
          } satisfies UsageReplayMeta);
          return { records: rec ? [rec] : [] };
        }

        // Largest-remainder apportionment across contiguous sub-intervals, ensuring every
        // non-zero-duration active sub-interval is non-negative and parts sum strictly to totalQty.
        const subIntervals: UsagePartitionInput[] = [];
        for (let i = 0; i < edges.length - 1; i += 1) {
          const pStart = edges[i] as string;
          const pEnd = edges[i + 1] as string;
          const seg = binding.segments.find((s) => s.at <= pStart && (!s.end || pStart < s.end));
          const gaps = [
            ...deleteGaps,
            ...(seg?.allowanceId ? (stoppedByAllowance.get(seg.allowanceId) ?? []) : []),
          ];
          const skipped =
            !seg ||
            gaps.some((g) =>
              pStart === pEnd
                ? pStart >= g.start && pStart < (g.end ?? "9999-12-31T23:59:59.999Z")
                : pStart >= g.start && pEnd <= (g.end ?? "9999-12-31T23:59:59.999Z"),
            );
          subIntervals.push({ periodStart: pStart, periodEnd: pEnd, active: !skipped });
        }
        const parts = partitionUsageParts(subIntervals, BigInt(reading.quantity));
        const records = yield* domain.recordMeteredParts(reading, parts, now);
        yield* put("harness_usage_meta", reading.measurementId, {
          allowanceId: suppliedAllowanceId,
        } satisfies UsageReplayMeta);
        return { records };
      });

      await pauseComputeOnStoppedAllowances(org);
      return result;
    }

    const adminServer = http.createServer(async (req, res) => {
      try {
        const url = new URL(req.url ?? "/", `http://${config.host}`);
        const pathname = url.pathname;
        const method = (req.method ?? "GET").toUpperCase();

        let body: Record<string, unknown> = {};
        if (method === "POST" || method === "PUT") {
          const raw = await readNodeBody(req, 262144);
          if (raw.length > 0) {
            try {
              body = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
            } catch {
              sendJson(res, 400, { error: "invalid json" });
              return;
            }
          }
        }

        if (method === "GET" && pathname === "/clock") {
          sendJson(res, 200, { now: nowIso() });
          return;
        }

        if (method === "POST" && pathname === "/clock") {
          const advanceSeconds = body.advanceSeconds;
          if (
            typeof advanceSeconds !== "number" ||
            !Number.isFinite(advanceSeconds) ||
            advanceSeconds < 0
          ) {
            sendJson(res, 400, { error: "invalid advanceSeconds" });
            return;
          }
          durable.meta.clockMs += Math.round(advanceSeconds * 1000);
          durable.flush();

          const now = nowIso();
          await expirePendingCheckouts(now);
          for (const org of await listAllOrganizations()) {
            await maintainAll(org);
            const pendingOps = await listAllPending(org);
            for (const opId of pendingOps) {
              const op = await store.transact(org, () =>
                get<{ createdAt: string; status: string }>("operation", opId),
              );
              if (
                op &&
                op.status === "pending" &&
                Date.parse(op.createdAt) + config.operationTimeoutSeconds * 1000 <= clock()
              ) {
                await dispatchAndFinalize(org, opId);
              }
            }
            await pauseComputeOnStoppedAllowances(org);
            await maybeFinalizeClosingAllowances(org);
          }
          sendJson(res, 200, { now });
          return;
        }

        if (method === "POST" && pathname === "/faults") {
          const point = body.point;
          const count = body.count === undefined ? 1 : body.count;
          if (
            typeof point !== "string" ||
            !SUPPORTED_FAULTS.has(point) ||
            typeof count !== "number" ||
            !Number.isInteger(count) ||
            count < 0
          ) {
            sendJson(res, 400, { error: "unsupported or invalid fault specification" });
            return;
          }
          armFault(point, count);
          sendJson(res, 200, { ok: true, point, count });
          return;
        }

        if (method === "POST" && pathname === "/target/resolve") {
          const operationId = body.operationId;
          const outcome = body.outcome;
          if (
            typeof operationId !== "string" ||
            (outcome !== "complete" && outcome !== "none" && outcome !== "partial")
          ) {
            sendJson(res, 400, { error: "invalid resolve payload" });
            return;
          }
          const org = await findOperationOrg(operationId);
          if (!org) {
            sendJson(res, 404, { error: "operation not found" });
            return;
          }

          // If target-state.json already recorded an applied receipt (e.g. crash-after-target-effect),
          // reconcile directly from target-state.json without re-applying.
          if (!targetStore.getReceipt(operationId)) {
            let pending = targetStore.getUncertain(operationId);
            if (!pending) {
              // Reconstruct Job from Host state if SIGKILL happened before uncertain save.
              const loaded = await store.transact(org, function* () {
                const op = yield* get<{
                  id: string;
                  resourceUid: string;
                  generation: number;
                  action: "create" | "update" | "delete";
                }>("operation", operationId);
                if (!op) return null;
                const rec = yield* get<RecordState>("resource", op.resourceUid);
                if (!rec) return null;
                return { op, rec };
              });
              if (loaded) {
                const inputs =
                  loaded.op.action !== "delete" && loaded.rec.staged
                    ? await keys.open(org, loaded.rec.resource.uid, loaded.rec.staged)
                    : {};
                pending = {
                  job: {
                    organization: org,
                    operationId: loaded.op.id,
                    resourceUid: loaded.rec.resource.uid,
                    resourceName: loaded.rec.resource.name,
                    generation: loaded.op.generation,
                    form: loaded.rec.resource.form,
                    action: loaded.op.action,
                    spec: loaded.rec.resource.spec,
                  },
                  inputs,
                };
              }
            }
            if (pending) {
              if (outcome === "complete") {
                await targetStore.applyJob(pending.job, pending.inputs, nowIso());
              } else {
                targetStore.fenceAndFail(pending.job, outcome);
              }
            }
          }

          // Ensure expired leases are released before reconciling via real Host.dispatch.
          await maintainAll(org);
          await dispatchAndFinalize(org, operationId);
          sendJson(res, 200, { ok: true, operationId, outcome });
          return;
        }

        if (method === "POST" && pathname === "/target/remove") {
          const resourceUid = body.resourceUid;
          if (typeof resourceUid !== "string") {
            sendJson(res, 400, { error: "missing resourceUid" });
            return;
          }
          const removed = targetStore.removeEntity(resourceUid);
          sendJson(res, 200, { ok: true, resourceUid, removed });
          return;
        }

        if (method === "POST" && pathname === "/target/export-unavailable") {
          const resourceUid = body.resourceUid;
          const unavailable = Boolean(body.unavailable);
          if (typeof resourceUid !== "string") {
            sendJson(res, 400, { error: "missing resourceUid" });
            return;
          }
          const set = new Set(durable.meta.exportUnavailable);
          if (unavailable) {
            set.add(resourceUid);
          } else {
            set.delete(resourceUid);
            const outage = durable.meta.exportOutages[resourceUid];
            if (outage && settlementDomain) {
              const domain = settlementDomain;
              await store.transact(outage.organization, () =>
                domain.extendHostDelay(
                  resourceUid,
                  outage.allowanceId,
                  outage.generation,
                  outage.startedAt,
                  nowIso(),
                ),
              );
              delete durable.meta.exportOutages[resourceUid];
            }
          }
          durable.meta.exportUnavailable = [...set];
          durable.flush();
          sendJson(res, 200, { ok: true, resourceUid, unavailable });
          return;
        }

        if (method === "POST" && pathname === "/forms/delist") {
          const formUrl = body.form;
          if (typeof formUrl !== "string") {
            sendJson(res, 400, { error: "missing form" });
            return;
          }
          if (!durable.meta.delistedForms.includes(formUrl)) {
            durable.meta.delistedForms.push(formUrl);
          }
          durable.meta.activeOfferings = durable.meta.activeOfferings.filter((ref) => {
            const off = durable.meta.catalogOfferings.find(
              (o) => o.id === ref.id && o.revision === ref.revision,
            );
            return off?.form !== formUrl;
          });
          durable.flush();
          rebuildApi();
          sendJson(res, 200, { ok: true, form: formUrl });
          return;
        }

        if (method === "POST" && pathname === "/offering/bump") {
          const offeringId = body.offeringId;
          const unitPrice = body.unitPrice;
          if (typeof offeringId !== "string") {
            sendJson(res, 400, { error: "missing offeringId" });
            return;
          }
          const activeIdx = durable.meta.activeOfferings.findIndex((r) => r.id === offeringId);
          if (activeIdx === -1) {
            sendJson(res, 404, { error: "offering not found" });
            return;
          }
          const curRef = durable.meta.activeOfferings[activeIdx] as OfferingRef;
          const curOff = durable.meta.catalogOfferings.find(
            (o) => o.id === curRef.id && o.revision === curRef.revision,
          );
          if (!curOff) {
            sendJson(res, 404, { error: "offering revision missing" });
            return;
          }
          const nextNum = (durable.meta.offeringRevCounters[offeringId] ?? 1) + 1;
          const nextRev = `r${nextNum}`;
          const nextOff: Offering = structuredClone(curOff);
          nextOff.revision = nextRev;
          if (typeof unitPrice === "string") {
            amount(unitPrice);
            const targetComp =
              nextOff.components.find((c) => c.kind === "metered") ?? nextOff.components[0];
            if (targetComp) {
              if (targetComp.kind === "metered") targetComp.unitPrice = unitPrice;
              else targetComp.price = unitPrice;
            }
          }
          durable.meta.offeringRevCounters[offeringId] = nextNum;
          durable.meta.catalogOfferings.push(nextOff);
          durable.meta.activeOfferings[activeIdx] = { id: offeringId, revision: nextRev };
          durable.flush();
          rebuildApi();
          sendJson(res, 200, { id: offeringId, revision: nextRev });
          return;
        }

        if (method === "POST" && pathname === "/usage") {
          const resBody = await handleAdminUsage(body);
          sendJson(res, 200, resBody);
          return;
        }

        if (method === "POST" && pathname === "/usage/drain") {
          if (!settlementDomain) {
            sendJson(res, 404, { error: "settlement disabled" });
            return;
          }
          const allowanceId = body.allowanceId;
          if (typeof allowanceId !== "string") {
            sendJson(res, 400, { error: "missing allowanceId" });
            return;
          }
          const org = await findAllowanceOrg(allowanceId);
          if (!org) {
            sendJson(res, 404, { error: "allowance not found" });
            return;
          }
          await store.transact(org, function* () {
            const a = yield* get<Allowance>("allowance", allowanceId);
            if (a?.status !== "closing" || !a.stoppedAt) {
              throw new Problem(409, "allowance-state-conflict");
            }
            const existing = yield* get<DrainState>("harness_drain", allowanceId);
            yield* put("harness_drain", allowanceId, {
              forcedStoppedAt: existing?.forcedStoppedAt ?? null,
              ackedStoppedAt: a.stoppedAt,
            } satisfies DrainState);
          });
          await maybeFinalizeClosingAllowances(org);
          const updated = await store.transact(org, () => get<Allowance>("allowance", allowanceId));
          sendJson(res, 200, updated ?? { ok: true });
          return;
        }

        if (method === "POST" && pathname === "/billing/cycle") {
          if (!settlementDomain) {
            sendJson(res, 404, { error: "settlement disabled" });
            return;
          }
          const allowanceId = body.allowanceId;
          if (typeof allowanceId !== "string") {
            sendJson(res, 400, { error: "missing allowanceId" });
            return;
          }
          let suppliedTaxRate: string | undefined;
          if (body.taxRate !== undefined) {
            if (typeof body.taxRate !== "string") {
              sendJson(res, 400, { error: "invalid taxRate" });
              return;
            }
            try {
              amount(body.taxRate);
            } catch {
              sendJson(res, 400, { error: "invalid taxRate" });
              return;
            }
            suppliedTaxRate = body.taxRate;
          }
          const org = await findAllowanceOrg(allowanceId);
          if (!org) {
            sendJson(res, 404, { error: "allowance not found" });
            return;
          }
          const now = nowIso();

          const committed = await store.transact(org, function* () {
            const cur = yield* get<Allowance>("allowance", allowanceId);
            if (!cur) throw new Problem(404, "not-found");
            if (cur.status !== "active" || cur.billingModel !== "postpaid") {
              throw new Problem(409, "allowance-state-conflict");
            }
            const taxRec = (yield* get<TaxState>("harness_tax", allowanceId)) ?? {
              rate: "0",
              cumulativeTaxScaled: "0",
              cycleSeq: 0,
            };
            const effectiveRateStr = suppliedTaxRate ?? taxRec.rate;
            const taxRateScaled = amount(effectiveRateStr);
            const delta = amount(cur.chargedAmount) - amount(cur.billedAmount);
            const taxScaled = computeTaxScaled(delta, taxRateScaled);
            if (taxScaled === null) {
              throw new Problem(400, "invalid-request");
            }
            const totalScaled = delta + taxScaled;
            let movement: RailMovement | null = null;
            if (delta > 0n) {
              const nextSeq = taxRec.cycleSeq + 1;
              const receiptId = `rcpt_cycle_${allowanceId}_${nextSeq}`;
              const url = receiptUrlFor(receiptId);
              cur.billedAmount = cur.chargedAmount;
              cur.receiptUrl = url;
              const nextCumulativeTax = BigInt(taxRec.cumulativeTaxScaled) + taxScaled;
              yield* put("allowance", allowanceId, cur);
              yield* put("harness_tax", allowanceId, {
                rate: effectiveRateStr,
                cumulativeTaxScaled: String(nextCumulativeTax),
                cycleSeq: nextSeq,
              } satisfies TaxState);
              yield* put("settlement_billed", `${now}:${receiptId}`, {
                issuedAt: now,
                asset: cur.asset,
                amount: decimal(delta),
              });
              const summary: ReceiptSummary = {
                id: receiptId,
                kind: "invoice",
                issuedAt: now,
                asset: cur.asset,
                subtotal: decimal(delta),
                taxAmount: decimal(taxScaled),
                total: decimal(totalScaled),
                url,
              };
              yield* put("settlement_receipt", invertedTimestampKey(now, receiptId), summary);
              const doc: ReceiptDocument = {
                id: receiptId,
                principal: org,
                kind: "invoice",
                allowanceId,
                issuedAt: now,
                asset: cur.asset,
                subtotal: decimal(delta),
                taxAmount: decimal(taxScaled),
                total: decimal(totalScaled),
              };
              yield* put("harness_receipt", receiptId, doc);
              movement = {
                key: `cycle:${allowanceId}:${receiptId}`,
                kind: "invoice",
                method: cur.method,
                amount: decimal(totalScaled),
                asset: cur.asset,
                at: now,
              };
            } else if (suppliedTaxRate !== undefined) {
              yield* put("harness_tax", allowanceId, {
                rate: effectiveRateStr,
                cumulativeTaxScaled: taxRec.cumulativeTaxScaled,
                cycleSeq: taxRec.cycleSeq,
              } satisfies TaxState);
            }
            return { allowance: cur, movement };
          });

          if (committed.movement) {
            railStore.recordMovementOnce(committed.movement);
          }
          sendJson(res, 200, committed.allowance);
          return;
        }

        if (method === "POST" && pathname === "/checkout/confirm") {
          if (!settlementDomain) {
            sendJson(res, 404, { error: "settlement disabled" });
            return;
          }
          const allowanceId = body.allowanceId;
          const attemptId = body.attemptId;
          if (
            typeof allowanceId !== "string" ||
            typeof attemptId !== "string" ||
            attemptId.length === 0
          ) {
            sendJson(res, 400, { error: "allowanceId and attemptId are required" });
            return;
          }
          const found = await findAttemptOrg(attemptId);
          if (!found || found.attempt.allowanceId !== allowanceId) {
            sendJson(res, 404, { error: "funding attempt not found" });
            return;
          }
          const { org, attempt } = found;
          const now = nowIso();
          if (attempt.status === "confirmed") {
            sendJson(res, 200, { ok: true, status: "confirmed", idempotent: true });
            return;
          }
          if (attempt.status === "failed" || attempt.status === "cancelled") {
            // Late arrival for an already expired/cancelled/failed attempt: record one-time void/refund.
            railStore.recordMovementOnce({
              key: `late-void:${attemptId}`,
              kind: "void",
              method: attempt.method,
              amount: attempt.amount,
              asset: attempt.asset,
              at: now,
            });
            sendJson(res, 200, { ok: true, lateArrival: true });
            return;
          }
          const result = await confirmFunding(settlementDomain, store, org, {
            principal: org,
            allowanceId,
            attemptId,
            amount: attempt.amount,
            asset: attempt.asset,
            outcome: "confirmed",
            at: now,
          });
          delete durable.meta.pendingCheckoutExpiry[attemptId];
          durable.flush();
          sendJson(res, 200, result ?? { ok: true });
          return;
        }

        if (method === "POST" && pathname === "/checkout/fail") {
          if (!settlementDomain) {
            sendJson(res, 404, { error: "settlement disabled" });
            return;
          }
          const allowanceId = body.allowanceId;
          const attemptId = body.attemptId;
          if (
            typeof allowanceId !== "string" ||
            typeof attemptId !== "string" ||
            attemptId.length === 0
          ) {
            sendJson(res, 400, { error: "allowanceId and attemptId are required" });
            return;
          }
          const found = await findAttemptOrg(attemptId);
          if (!found || found.attempt.allowanceId !== allowanceId) {
            sendJson(res, 404, { error: "funding attempt not found" });
            return;
          }
          const { org, attempt } = found;
          if (attempt.status !== "pending") {
            sendJson(res, 200, { ok: true, ignored: true });
            return;
          }
          const result = await confirmFunding(settlementDomain, store, org, {
            principal: org,
            allowanceId,
            attemptId,
            amount: attempt.amount,
            asset: attempt.asset,
            outcome: "failed",
            detail: typeof body.message === "string" ? body.message : "Checkout failed",
            at: nowIso(),
          });
          delete durable.meta.pendingCheckoutExpiry[attemptId];
          durable.flush();
          sendJson(res, 200, result ?? { ok: true });
          return;
        }

        if (method === "GET" && pathname === "/wallet") {
          const principal = url.searchParams.get("principal");
          if (!principal) {
            sendJson(res, 400, { error: "missing principal" });
            return;
          }
          sendJson(res, 200, {
            principal,
            balance: decimal(railStore.getWalletScaled(principal)),
          });
          return;
        }

        if (method === "POST" && pathname === "/wallet") {
          const principal = body.principal;
          const balance = body.balance;
          if (typeof principal !== "string" || typeof balance !== "string") {
            sendJson(res, 400, { error: "missing principal or balance" });
            return;
          }
          const formatted = railStore.setWallet(principal, balance);
          sendJson(res, 200, { principal, balance: formatted });
          return;
        }

        if (method === "GET" && pathname === "/rail/movements") {
          sendJson(res, 200, { items: railStore.listMovements() });
          return;
        }

        if (method === "POST" && pathname === "/permissions") {
          const principal = body.principal;
          if (typeof principal !== "string" || principal.length === 0) {
            sendJson(res, 400, { error: "missing principal" });
            return;
          }
          if (body.resourceUid !== undefined) {
            sendJson(res, 501, {
              error:
                "per-resource permissions (resourceUid) are not supported by takoserver-next-v1",
            });
            return;
          }
          if (body.owner !== undefined) {
            sendJson(res, 501, {
              error: "cross-tenant owner grants are not supported by takoserver-next-v1",
            });
            return;
          }
          durable.rememberOrg(principal);
          const actor = typeof body.actor === "string" ? body.actor : null;
          if (body.includedEntitlement !== undefined) {
            if (typeof body.includedEntitlement !== "boolean") {
              sendJson(res, 400, { error: "includedEntitlement must be boolean" });
              return;
            }
            durable.meta.includedEntitlement[principal] = body.includedEntitlement;
          }
          const key = permKey(principal, actor);
          const existing = durable.meta.permissions[key] ?? {};
          for (const field of ["read", "write", "fund", "reference"] as const) {
            if (body[field] !== undefined) {
              if (typeof body[field] !== "boolean") {
                sendJson(res, 400, { error: `${field} must be boolean` });
                return;
              }
              existing[field] = body[field];
            }
          }
          durable.meta.permissions[key] = existing;
          durable.flush();
          sendJson(res, 200, { ok: true });
          return;
        }

        if (method === "POST" && pathname === "/login/approve") {
          if (!config.login || !identity) {
            sendJson(res, 404, { error: "login disabled" });
            return;
          }
          if (body.expiresInSeconds !== undefined) {
            sendJson(res, 501, {
              error: "per-session expiresInSeconds is not supported by takoserver-next-v1",
            });
            return;
          }
          const loginId = body.loginId;
          const principal = body.principal;
          if (typeof loginId !== "string" || typeof principal !== "string") {
            sendJson(res, 400, { error: "missing loginId or principal" });
            return;
          }
          const entry = Object.hasOwn(durable.meta.loginAdminIndex, loginId)
            ? durable.meta.loginAdminIndex[loginId]
            : undefined;
          if (!entry) {
            sendJson(res, 404, { error: "login attempt not found" });
            return;
          }
          durable.rememberOrg(principal);
          const label =
            typeof body.label === "string"
              ? body.label
              : (durable.meta.orgLabels[principal] ?? null);
          if (label !== null) durable.meta.orgLabels[principal] = label;
          const actor = typeof body.actor === "string" ? body.actor : "owner";
          durable.flush();

          await identity.setOrganization(principal, label);
          await ensureMember(principal, actor);
          await identity.approveLogin(
            {
              id: loginId,
              userCode: entry.userCode,
              proof: { trustedActor: actor },
              organization: principal,
            },
            new Date(clock()),
          );
          sendJson(res, 200, { ok: true, loginId, principal, actor });
          return;
        }

        if (method === "POST" && pathname === "/login/deny") {
          if (!config.login || !identity) {
            sendJson(res, 404, { error: "login disabled" });
            return;
          }
          const loginId = body.loginId;
          if (typeof loginId !== "string") {
            sendJson(res, 400, { error: "missing loginId" });
            return;
          }
          const entry = Object.hasOwn(durable.meta.loginAdminIndex, loginId)
            ? durable.meta.loginAdminIndex[loginId]
            : undefined;
          if (!entry) {
            sendJson(res, 404, { error: "login attempt not found" });
            return;
          }
          await identity.denyLogin(
            {
              id: loginId,
              userCode: entry.userCode,
              proof: { trustedActor: "admin" },
            },
            new Date(clock()),
          );
          sendJson(res, 200, { ok: true, loginId });
          return;
        }

        sendJson(res, 404, { error: `Unknown admin route: ${method} ${pathname}` });
      } catch (error) {
        const status = error instanceof Problem ? error.status : 500;
        sendJson(res, status, {
          error: error instanceof Error ? error.message : String(error),
          ...(error instanceof Problem ? { code: error.code } : {}),
        });
      }
    });
    adminServerRef = adminServer;

    // Listen on both servers first so we know exact actual ports for baseUrl.
    await new Promise<void>((resolve, reject) => {
      protocolServer.once("error", reject);
      protocolServer.listen(config.port, config.host, () => resolve());
    });
    await new Promise<void>((resolve, reject) => {
      adminServer.once("error", reject);
      adminServer.listen(config.adminPort, config.host, () => resolve());
    });

    const protoAddr = protocolServer.address();
    const adminAddr = adminServer.address();
    if (
      !protoAddr ||
      typeof protoAddr === "string" ||
      !adminAddr ||
      typeof adminAddr === "string"
    ) {
      throw new Error("Failed to bind TCP loopback sockets");
    }

    hostOrigin = `http://${config.host}:${protoAddr.port}`;
    baseUrl = `${hostOrigin}/takoform/v1`;
    const adminOrigin = `http://${config.host}:${adminAddr.port}`;

    if (config.login) {
      const rawIdentity = createIdentity(store, {
        baseUrl,
        clock,
        loginLifetimeMs: LOGIN_LIFETIME_MS,
        verifyIdentity: async (proof) => {
          if (
            proof &&
            typeof proof === "object" &&
            "trustedActor" in proof &&
            typeof (proof as { trustedActor: unknown }).trustedActor === "string"
          ) {
            return { actor: (proof as { trustedActor: string }).trustedActor };
          }
          throw new Problem(403, "forbidden");
        },
      });
      identity = {
        ...rawIdentity,
        startLogin: async (input, now) => {
          if (consumeFault("rate-limited")) throw new Problem(429, "rate-limited");
          return rawIdentity.startLogin(input, now);
        },
        pollLogin: async (input, now) => {
          if (consumeFault("rate-limited")) throw new Problem(429, "rate-limited");
          return rawIdentity.pollLogin(input, now);
        },
      };
      for (const [org, label] of Object.entries(durable.meta.orgLabels)) {
        await identity.setOrganization(org, label);
      }
    }

    rebuildApi();

    // Recovery after prior crash: paginate all abandoned outbox leases from a dead process
    // without mutating persisted durable.meta.clockMs, release leases using a transient
    // maintenance timestamp, and dispatch unclaimed (crash-after-accept) operations cleanly.
    for (const org of await listAllOrganizations()) {
      const { maxLease, unclaimed } = await store.transact(org, function* () {
        let maxLeaseSeen = 0;
        const unclaimedIds: string[] = [];
        let after: string | null = null;
        while (true) {
          const rows: { key: string; value: Pending }[] = yield* scan("outbox", "", after, 256);
          for (const row of rows) {
            if (row.value.leaseUntil && row.value.leaseUntil > maxLeaseSeen) {
              maxLeaseSeen = row.value.leaseUntil;
            }
            if (!row.value.claimed) {
              unclaimedIds.push(row.key);
            }
          }
          if (rows.length < 256) break;
          after = rows.at(-1)?.key ?? null;
        }
        return { maxLease: maxLeaseSeen, unclaimed: unclaimedIds };
      });

      if (maxLease > durable.meta.clockMs) {
        transientClockOverrideMs = maxLease;
        try {
          await maintainAll(org);
        } finally {
          transientClockOverrideMs = null;
        }
      } else {
        await maintainAll(org);
      }
      for (const opId of unclaimed) {
        await dispatchAndFinalize(org, opId);
      }
      await maybeFinalizeClosingAllowances(org);
    }

    // Graceful shutdown on SIGTERM / SIGINT.
    let shuttingDown = false;
    const shutdown = async () => {
      if (shuttingDown) return;
      shuttingDown = true;
      for (const timer of pendingTimers) clearTimeout(timer);
      pendingTimers.clear();
      await Promise.allSettled([
        new Promise<void>((resolve) => {
          protocolServer.close(() => resolve());
          protocolServer.closeAllConnections?.();
        }),
        new Promise<void>((resolve) => {
          adminServer.close(() => resolve());
          adminServer.closeAllConnections?.();
        }),
        ...(pgSql ? [pgSql.end({ timeout: 3 })] : []),
      ]);
      cleanupTempStateDir();
      process.exit(0);
    };
    process.on("SIGTERM", () => void shutdown());
    process.on("SIGINT", () => void shutdown());

    // HARNESS.md §2 READY line!
    process.stdout.write(`READY ${hostOrigin} ${adminOrigin}\n`);
  } catch (error) {
    await Promise.allSettled([
      ...(protocolServerRef?.listening
        ? [
            new Promise<void>((resolve) => {
              protocolServerRef?.close(() => resolve());
              protocolServerRef?.closeAllConnections?.();
            }),
          ]
        : []),
      ...(adminServerRef?.listening
        ? [
            new Promise<void>((resolve) => {
              adminServerRef?.close(() => resolve());
              adminServerRef?.closeAllConnections?.();
            }),
          ]
        : []),
      ...(pgSql ? [pgSql.end({ timeout: 3 })] : []),
    ]);
    cleanupTempStateDir();
    throw error;
  }
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
