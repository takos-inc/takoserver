import type { Clock, JsonObject, JsonValue, ObjectStore, Row, Sql, SqlParam } from "../ports.ts";
import { extractOrganizationIdFromV1Principal, readEffectiveSuspension } from "../suspension.ts";
import { listEdgeFormDefinitions, type TakoformV1EdgeFormSpec } from "./edge-forms.ts";
import { admitLoginStart, recordFailedLoginPoll } from "./login-guard.ts";
import {
  dependencyConflict,
  forbidden,
  generationMismatch,
  idempotencyConflict,
  invalidRequest,
  invalidSpec,
  notFound,
  referenceNotFound,
  resourceBusy,
  TakoformV1Error,
  temporarilyUnavailable,
  unauthenticated,
} from "./problem.ts";
import {
  type NormalizedTakoformV1ResourceQuotas,
  normalizeTakoformV1ResourceQuotas,
  type TakoformV1ResourceQuotas,
} from "./resource-quotas.ts";
import { checkResourceSpecSize, maxSpecBytes, resourceSnapshotFits } from "./resource-size.ts";
import type { TakoformV1SettlementEngine } from "./settlement-engine.ts";
import {
  type IdempotencyRecord,
  inFlight,
  projectOperation,
  projectResource,
  type RequestFingerprint,
  resourceSelect,
  type StoredResource,
  type TakoformV1Store,
} from "./store.ts";
import type {
  Discovery,
  FormSupport,
  LoginPending,
  LoginPollResponse,
  LoginSession,
  Operation,
  Page,
  PrincipalInfo,
  Resource,
  TakoformV1AuthAction,
  TakoformV1BackendResult,
  TakoformV1FormBackend,
} from "./types.ts";
import {
  type CursorContext,
  canonicalDeterministicJson,
  decodeCursor,
  encodeCursor,
  hmacSha256Hex,
  isExactUrl,
  isIdempotencyKey,
  isIdentifier,
  isPlainObject,
  isSafeBrowserUrl,
  isWithinYear9999,
  ownGet,
  parseBaseUrl,
  parseExpectedGeneration,
  privateInputsDigest,
  sha256Hex,
} from "./validation.ts";

type Authorize = (
  principal: PrincipalInfo,
  action: TakoformV1AuthAction,
) => boolean | Promise<boolean>;
type Secrets = Readonly<Record<string, string>>;
type OperationResponse = { status: 200 | 202; operation: Operation };
type MutationResponse = OperationResponse | { status: 204 };
const MAX_OPERATION_PASSES = 16;
const CORE_ERROR_CODES = new Set(["execution_failed", "private_inputs_expired"]);
const PENDING_EXECUTION_ERROR = {
  code: "execution_failed",
  message: "The execution result is pending.",
};
function safeFailureError(
  code: string,
  form: TakoformV1EdgeFormSpec | undefined,
  expiredUnknown: boolean,
): { code: string; message: string } {
  if (expiredUnknown) {
    return {
      code: "execution_failed",
      message: "The timed-out operation was fenced at the target.",
    };
  }
  const declared = CORE_ERROR_CODES.has(code) || (form?.errorCodes?.includes(code) ?? false);
  const safeCode = declared ? code : "execution_failed";
  if (safeCode === "private_inputs_expired") {
    return { code: safeCode, message: "Private inputs expired or are unavailable." };
  }
  if (safeCode === "backend_unavailable") {
    return { code: safeCode, message: "The backend is unavailable." };
  }
  return { code: safeCode, message: "The execution target reported failure." };
}
export interface CoreMutationOptions {
  idempotencyKey: string;
  requestFingerprint?: RequestFingerprint;
  expectedGeneration?: number | string;
}
export interface TakoformV1CoreEngineOptions {
  store: TakoformV1Store;
  sql: Sql;
  objects: ObjectStore;
  backend: TakoformV1FormBackend;
  /** Durable identity of the adapter selected for each accepted Form. */
  backendId?: string | ((form: string) => string);
  forms?: readonly TakoformV1EdgeFormSpec[];
  /** Previously advertised definitions still needed by live Resources. */
  retiredForms?: readonly TakoformV1EdgeFormSpec[];
  authorize: Authorize;
  clock?: Clock;
  cursorKey: Uint8Array;
  settlement?: TakoformV1SettlementEngine;
  baseUrl: string;
  name?: string;
  documentation?: string;
  authentication?: Discovery["authentication"];
  publicForms?: boolean;
  privateInputs?: boolean;
  login?: boolean;
  allowLoopbackHttp?: boolean;
  verificationUrl?: string;
  loginTtlSeconds?: number;
  pollIntervalSeconds?: number;
  limits?: Partial<Discovery["limits"]>;
  privateInputsTtlSeconds?: number;
  leaseMs?: number;
  /**
   * Optional soft wall-clock budget (ms) for one multi-pass operation run or drain.
   * When reached between cooperative `partial` passes, the claim is released immediately
   * (`lease_until_ms = finishMs`) so a fresh worker wake can resume before platform timeouts.
   */
  maxRunWallClockMs?: number;
  autoExecute?: boolean;
  /** Pass the Worker's waitUntil to keep the execution driver alive after acceptance. */
  scheduleExecution?: (work: Promise<void>) => void;
  /** Install a recovery wake before a new operation becomes durable. */
  beforeOperation?: () => Promise<void>;
  /** Optional operator-configured per-Principal resource creation caps. */
  resourceQuotas?: TakoformV1ResourceQuotas;
}
function object(input: unknown, allowed: readonly string[]): JsonObject {
  if (!isPlainObject(input) || Object.keys(input).some((k) => !allowed.includes(k)))
    throw invalidRequest();
  return input as JsonObject;
}
function shortText(value: unknown, required = false): value is string {
  return (
    typeof value === "string" &&
    (!required || value.length > 0) &&
    value.length <= 256 &&
    Array.from(value).length <= 128 &&
    !/[\uD800-\uDFFF]/u.test(value)
  );
}
function extensions(input: unknown) {
  if (input === undefined) return;
  if (!isPlainObject(input) || !Object.keys(input).every(isExactUrl)) throw invalidRequest();
  if (Object.keys(input).length) throw invalidSpec();
}
function privateMap(body: JsonObject): Secrets | undefined {
  const value = ownGet(body, "privateInputs");
  if (value === undefined) return;
  if (!isPlainObject(value) || Object.values(value).some((v) => typeof v !== "string"))
    throw invalidRequest();
  return value as Secrets;
}
/** Adapters must return public observation data, even when a provider echoes its input. */
function checkPublicSnapshot(
  spec: JsonObject,
  confirmedSpec: JsonObject,
  observed: JsonObject,
  output: JsonObject,
  ...maps: (Secrets | null)[]
) {
  if (
    !isPlainObject(observed) ||
    !isPlainObject(output) ||
    !resourceSnapshotFits(spec, confirmedSpec, observed, output)
  )
    throw temporarilyUnavailable();
  const secrets = [...new Set(maps.flatMap((map) => Object.values(map ?? {}).filter(Boolean)))];
  const containsPrivateInput = (text: string) => secrets.some((secret) => text.includes(secret));
  function check(value: JsonValue): void {
    if (typeof value === "string") {
      if (containsPrivateInput(value)) throw temporarilyUnavailable();
    } else if (value !== null && typeof value === "object") {
      for (const [key, item] of Object.entries(value)) {
        if (key === "privateInputs") throw temporarilyUnavailable();
        check(item);
      }
    }
  }
  check(observed);
  check(output);
}
function positive(value: number) {
  return Number.isSafeInteger(value) && value >= 1;
}
function randomHex(bytes: number) {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}
function operationResponse(operation: Operation): OperationResponse {
  return { status: operation.status === "pending" ? 202 : 200, operation };
}
function id(value: unknown): string {
  if (!isIdentifier(value)) throw invalidRequest();
  return value;
}
function requiredGeneration(options: CoreMutationOptions) {
  const gen = parseExpectedGeneration(String(options.expectedGeneration));
  if (gen === null) throw invalidRequest();
  return gen;
}
function checkGeneration(target: StoredResource, generation: number) {
  if (target.resource.generation !== generation) throw generationMismatch();
  if (target.busyOperation) throw resourceBusy({ operationId: target.busyOperation });
}

interface LookupOptions {
  store: TakoformV1Store;
  sql: Sql;
  authorize: Authorize;
}
/** All mutation routes share a Principal keyspace, including results from other profiles. */
export async function checkVisibleIdempotency(
  deps: LookupOptions,
  principal: PrincipalInfo,
  key: string,
  fingerprint: RequestFingerprint,
  nowMs: number,
) {
  const { store, sql, authorize } = deps;
  const checked = await store.checkIdempotency(principal.principal, key, fingerprint, nowMs);
  if (checked.kind === "miss") return checked;
  // The store deliberately omits target details from its conflict return.
  const row =
    checked.kind === "hit"
      ? { kind: checked.record.responseKind, target: checked.record.targetId }
      : (
          await sql.query(
            "SELECT response_kind AS kind,target_id AS target FROM tf_v1_idempotency WHERE principal=? AND key=?",
            [principal.principal, key],
          )
        )[0];
  if (!row || typeof row.target !== "string") throw notFound();
  const { kind, target } = row;
  if (kind === "operation") {
    const op = await store.getOperation(principal.principal, target, nowMs, {
      ignoreRetention: true,
    });
    if (!op || !(await authorize(principal, { kind: "operation.read", operation: op })))
      throw notFound();
    if (checked.kind === "conflict") throw idempotencyConflict({ operationId: op.id });
  } else if (kind === "no_content" || kind === "resource_billing") {
    const res = await store.getResource(principal.principal, target);
    if (!res || !(await authorize(principal, { kind: "resource.read", resource: res.resource })))
      throw notFound();
  } else {
    const allowanceId =
      kind === "allowance_funding"
        ? (
            await sql.query(
              "SELECT allowance_id FROM tf_v1_allowance_fundings WHERE principal=? AND attempt_id=?",
              [principal.principal, target],
            )
          )[0]?.allowance_id
        : target;
    const allowance =
      typeof allowanceId === "string"
        ? await store.getAllowance(principal.principal, allowanceId)
        : null;
    if (!allowance || !(await authorize(principal, { kind: "allowance.read", allowance })))
      throw notFound();
  }
  if (checked.kind === "conflict") throw idempotencyConflict();
  return checked;
}

export class TakoformV1CoreEngine {
  private readonly clock: Clock;
  private readonly authorize: Authorize;
  private readonly store: TakoformV1Store;
  private readonly forms: Map<string, TakoformV1EdgeFormSpec>;
  private readonly activeForms: readonly TakoformV1EdgeFormSpec[];
  private readonly limits: Discovery["limits"];
  private readonly verificationUrl: string;
  private readonly leaseMs: number;
  private readonly maxRunWallClockMs: number | undefined;
  private readonly resourceQuotas: NormalizedTakoformV1ResourceQuotas | undefined;
  constructor(private readonly options: TakoformV1CoreEngineOptions) {
    const o = options;
    this.clock = o.clock ?? (() => new Date());
    this.store = o.store.withDefaultDbClock(o.clock === undefined);
    this.authorize = o.authorize;
    this.activeForms = o.forms ?? listEdgeFormDefinitions();
    this.forms = new Map([...(o.retiredForms ?? []), ...this.activeForms].map((f) => [f.form, f]));
    this.limits = {
      maxRequestBytes: 524288,
      maxPageSize: 100,
      replayWindowSeconds: 86400,
      operationTimeoutSeconds: 300,
      ...o.limits,
    };
    this.resourceQuotas = normalizeTakoformV1ResourceQuotas(o.resourceQuotas);
    // A public artifact read may take 30 seconds. Keep its first lease alive
    // through that deadline, then renew it while the backend is still working.
    this.leaseMs = o.leaseMs ?? 35000;
    this.maxRunWallClockMs = o.maxRunWallClockMs;
    this.verificationUrl = o.verificationUrl ?? `${o.baseUrl}/login/verify`;
    const base = parseBaseUrl(o.baseUrl, { allowLoopbackHttp: o.allowLoopbackHttp === true });
    const urlPolicy = { allowLoopbackHttp: base?.protocol === "http:" };
    if (
      !base ||
      typeof o.authorize !== "function" ||
      (o.name !== undefined && !shortText(o.name)) ||
      (o.documentation !== undefined && !isSafeBrowserUrl(o.documentation, urlPolicy)) ||
      (o.authentication?.documentation !== undefined &&
        !isSafeBrowserUrl(o.authentication.documentation, urlPolicy)) ||
      !o.cursorKey.length ||
      !Object.values(this.limits).every(positive) ||
      this.limits.maxRequestBytes > maxSpecBytes ||
      !positive(this.leaseMs) ||
      (this.maxRunWallClockMs !== undefined && !positive(this.maxRunWallClockMs)) ||
      !positive(o.loginTtlSeconds ?? 600) ||
      !positive(o.pollIntervalSeconds ?? 2) ||
      !positive(o.privateInputsTtlSeconds ?? 900) ||
      (o.login &&
        (!isSafeBrowserUrl(this.verificationUrl, urlPolicy) ||
          new URL(this.verificationUrl).origin !== base.origin ||
          (o.authentication && !o.authentication.schemes.includes("Bearer"))))
    )
      throw new TypeError("Invalid Core Host configuration");
  }
  getDiscovery(): Discovery {
    const o = this.options;
    const { operationTimeoutSeconds, ...limits } = this.limits;
    return {
      api: "takoform.com/v1",
      baseUrl: o.baseUrl,
      ...(o.name !== undefined && { name: o.name }),
      ...(o.documentation !== undefined && { documentation: o.documentation }),
      authentication: o.authentication ?? { schemes: ["Bearer"] },
      publicForms: o.publicForms ?? true,
      privateInputs: o.privateInputs ?? false,
      login: o.login ?? false,
      ...(o.settlement && { settlement: o.settlement.getSettlementDiscovery() }),
      extensions: {},
      limits: {
        ...limits,
        ...(o.backend.supportsTargetFencing &&
          operationTimeoutSeconds !== undefined && { operationTimeoutSeconds }),
      },
    };
  }
  getMe(principal: PrincipalInfo): PrincipalInfo {
    return {
      principal: principal.principal,
      label: principal.label,
      ...(principal.actor !== undefined && { actor: principal.actor }),
      ...(principal.sessionId !== undefined && { sessionId: principal.sessionId }),
    };
  }
  private now() {
    return this.clock().getTime();
  }
  private backendIdFor(form: string) {
    const configured = this.options.backendId;
    const backendId =
      typeof configured === "function" ? configured(form) : (configured ?? "default");
    if (!backendId) throw temporarilyUnavailable();
    return backendId;
  }
  private async require(principal: PrincipalInfo, action: TakoformV1AuthAction) {
    if (!(await this.authorize(principal, action))) throw forbidden();
  }
  private paging(q: unknown, filterKeys: readonly string[]) {
    const body = object(q, ["limit", "cursor", ...filterKeys]);
    const rawLimit = ownGet(body, "limit");
    const limit =
      rawLimit === undefined
        ? this.limits.maxPageSize
        : typeof rawLimit === "string" && /^[1-9][0-9]{0,15}$/u.test(rawLimit)
          ? Number(rawLimit)
          : rawLimit;
    const cursor = ownGet(body, "cursor");
    if (
      typeof limit !== "number" ||
      !positive(limit) ||
      limit > this.limits.maxPageSize ||
      (cursor !== undefined && typeof cursor !== "string")
    )
      throw invalidRequest();
    const filters: Record<string, string> = Object.create(null);
    for (const k of filterKeys) {
      const v = ownGet(body, k);
      if (v === undefined) continue;
      if (typeof v !== "string") throw invalidRequest();
      filters[k] = v;
    }
    return { limit, cursor, filters };
  }
  private async startCursor(context: CursorContext, cursor: string | undefined) {
    if (cursor === undefined) return null;
    const key = await decodeCursor(this.options.cursorKey, cursor, context, this.now());
    if (key === null) throw invalidRequest();
    return key;
  }
  private cursor(context: CursorContext, key: JsonValue) {
    return encodeCursor(this.options.cursorKey, context, key, this.now() + 3600000);
  }
  async listForms(
    query: {
      principal?: PrincipalInfo;
      form?: string;
      interface?: string;
      limit?: number;
      cursor?: string;
    } = {},
  ): Promise<Page<FormSupport>> {
    object(query, ["principal", "form", "interface", "limit", "cursor"]);
    const { principal: ignored, ...q } = query;
    const principal = Object.hasOwn(query, "principal") ? ignored : undefined;
    const { filters, limit, cursor } = this.paging(q, ["form", "interface"]);
    if (Object.values(filters).some((v) => !isExactUrl(v))) throw invalidRequest();
    const isPublic = this.options.publicForms ?? true;
    if (!isPublic && !principal) throw unauthenticated();
    const context = {
      principal: isPublic ? "public" : (principal?.principal ?? ""),
      route: "/forms",
      sort: "form:asc",
      normalizedFilters: filters,
    };
    const key = await this.startCursor(context, cursor);
    if (key !== null && typeof key !== "string") throw invalidRequest();
    const matches = this.activeForms
      .filter(
        (f) =>
          (key === null || f.form > key) &&
          (!filters.form || f.form === filters.form) &&
          (!filters.interface || f.interfaces.includes(filters.interface)),
      )
      .sort((a, b) => (a.form < b.form ? -1 : a.form > b.form ? 1 : 0));
    const items = matches.slice(0, limit).map((f) => ({
      form: f.form,
      update: f.update,
      privateInputs: f.privateInputs && (this.options.privateInputs ?? false),
      interfaces: [...new Set(f.interfaces)].sort(),
    }));
    const last = items.at(-1);
    return {
      items,
      nextCursor: last && matches.length > limit ? await this.cursor(context, last.form) : null,
    };
  }
  private async visibleResource(p: PrincipalInfo, uid: string) {
    const target = await this.store.getResource(p.principal, id(uid));
    if (!target || !(await this.authorize(p, { kind: "resource.read", resource: target.resource })))
      throw notFound();
    return target;
  }
  async getResource(
    p: PrincipalInfo,
    uid: string,
    query: { refresh?: boolean | string } = {},
  ): Promise<Resource> {
    const q = object(query, ["refresh"]);
    const refresh = ownGet(q, "refresh");
    if (refresh !== undefined && ![true, false, "true", "false"].includes(refresh as string))
      throw invalidRequest();
    let target = await this.visibleResource(p, uid);
    if (target.resource.settlement?.allowanceId && this.options.settlement) {
      await this.options.settlement.reconcileResourceCutoff(
        p,
        target.resource.settlement.allowanceId,
      );
      target = await this.visibleResource(p, uid);
    }
    if (refresh !== true && refresh !== "true") return target.resource;
    if (target.busyOperation) throw resourceBusy({ operationId: target.busyOperation });
    if (
      target.backendId !== this.backendIdFor(target.resource.form) ||
      target.targetKey !== target.resource.uid
    )
      throw temporarilyUnavailable({
        detail: "Retained backend identity differs from the accepted Resource.",
      });
    const started = this.clock().toISOString();
    let observation: { observed: JsonObject; output: JsonObject };
    try {
      observation = await this.options.backend.observe(this.context(p, target.resource));
      checkPublicSnapshot(
        target.resource.spec,
        target.resource.confirmed?.spec ?? {},
        observation.observed,
        observation.output,
        await this.store.getPrivateInputs(p.principal, uid, "confirmed"),
        await this.store.getPrivateInputs(p.principal, uid, "staged"),
      );
    } catch {
      throw temporarilyUnavailable({ retryAfter: 1 });
    }
    // Competing writes at the same clock tick may have advanced the generation or
    // installed a fresher snapshot since this observation started.
    await this.options.sql.run(
      `UPDATE tf_v1_resources SET observed_json=?,output_json=CASE WHEN confirmed_generation IS NULL THEN output_json ELSE ? END,observed_at=?
      WHERE principal=? AND uid=? AND generation=? AND deleted_at IS NULL AND busy_operation IS NULL AND observed_at IS ?
      AND observed_json=? AND (observed_at IS NULL OR observed_at<=?)`,
      [
        JSON.stringify(observation.observed),
        JSON.stringify(observation.output),
        started,
        p.principal,
        uid,
        target.resource.generation,
        target.resource.observedAt,
        JSON.stringify(target.resource.observed),
        started,
      ],
    );
    const current = await this.visibleResource(p, uid);
    if (current.busyOperation) throw resourceBusy({ operationId: current.busyOperation });
    return current.resource;
  }
  private context(principal: PrincipalInfo, resource: Resource) {
    return {
      principal,
      resource,
      clock: this.clock,
      sql: this.options.sql,
      objects: this.options.objects,
    };
  }
  private async references(
    p: PrincipalInfo,
    uid: string,
    form: TakoformV1EdgeFormSpec,
    spec: JsonObject,
  ) {
    const refs = form.extractReferences(spec);
    for (const ref of refs) {
      const target = (await this.store.getResource(p.principal, ref.resourceUid))?.resource;
      if (
        !target ||
        !(await this.authorize(p, { kind: "resource.read", resource: target })) ||
        !(await this.authorize(p, { kind: "resource.reference", target, mutatesTarget: false }))
      )
        throw referenceNotFound();
      if (ref.mutatesTarget)
        await this.require(p, { kind: "resource.reference", target, mutatesTarget: true });
      const decl = form.references.find((d) => d.path === ref.path.replace(/\[\d+\]/gu, "[]"));
      if (
        !ref.allowedForms.includes(target.form) &&
        !(decl?.interface && this.forms.get(target.form)?.interfaces.includes(decl.interface))
      )
        throw invalidSpec();
      if (!target.confirmed || target.phase === "deleting") throw dependencyConflict();
    }
    const uids = refs.map((r) => r.resourceUid);
    if (uids.length && (await this.store.hasReferenceCycle(p.principal, uid, uids)))
      throw invalidSpec();
    return uids;
  }
  private async inputs(
    p: PrincipalInfo,
    form: TakoformV1EdgeFormSpec,
    spec: JsonObject,
    inputs: Secrets | undefined,
    resource?: Resource,
  ) {
    const enabled = (this.options.privateInputs ?? false) && form.privateInputs;
    if (inputs !== undefined && !enabled) throw invalidSpec();
    const confirmed = resource?.confirmed !== null && resource?.confirmed !== undefined;
    const ttlMs = 1000 * (this.options.privateInputsTtlSeconds ?? 900);
    const previous =
      resource && form.privateInputs
        ? ((await this.store.getPrivateInputs(
            p.principal,
            resource.uid,
            confirmed ? "confirmed" : "staged",
            confirmed ? undefined : { nowMs: this.now(), ttlMs },
          )) ?? {})
        : {};
    // Form validators may inspect cleartext. Their diagnostic strings are never forwarded.
    try {
      if (resource && form.validateUpdatePrivateInputs) {
        form.validateUpdatePrivateInputs(spec, previous, inputs, { confirmed });
        const inherited =
          inputs === undefined
            ? (form.inheritedPrivateInputs?.(spec, previous) ??
              (!confirmed && Object.keys(previous).length > 0 ? previous : undefined))
            : undefined;
        if (!enabled && Object.keys(inherited ?? inputs ?? previous).length) throw invalidSpec();
        return inputs ?? inherited;
      }
      form.validatePrivateInputs?.(spec, inputs ?? previous);
      if (!enabled && Object.keys(previous).length) throw invalidSpec();
      return inputs;
    } catch {
      throw invalidSpec();
    }
  }
  private async registration(
    p: PrincipalInfo,
    options: CoreMutationOptions,
    method: string,
    routePath: string,
    body: JsonObject | null,
    inputs: Secrets | undefined,
    targetId: string,
  ): Promise<IdempotencyRecord> {
    if (!isIdempotencyKey(options.idempotencyKey)) throw invalidRequest();
    const publicBody =
      body === null
        ? null
        : Object.fromEntries(Object.entries(body).filter(([k]) => k !== "privateInputs"));
    const expectedGeneration = method === "POST" ? null : String(requiredGeneration(options));
    const fp = {
      method,
      routePath,
      queryCanonical: "",
      expectedGeneration,
      bodyFingerprint: await sha256Hex(canonicalDeterministicJson(publicBody)),
      privateInputsHmac: await privateInputsDigest(this.options.cursorKey, inputs),
    };
    if (
      options.requestFingerprint &&
      (options.requestFingerprint.method !== method ||
        options.requestFingerprint.routePath !== routePath ||
        options.requestFingerprint.expectedGeneration !== expectedGeneration ||
        options.requestFingerprint.queryCanonical !== "")
    )
      throw invalidRequest();
    const now = this.now();
    return {
      ...fp,
      principal: p.principal,
      key: options.idempotencyKey,
      responseKind: "operation",
      targetId,
      statusCode: 202,
      response: null,
      createdAtMs: now,
      retainUntilMs: now + 1000 * this.limits.replayWindowSeconds,
    };
  }
  private async replay(p: PrincipalInfo, r: IdempotencyRecord): Promise<MutationResponse | null> {
    const checked = await checkVisibleIdempotency(
      { store: this.store, sql: this.options.sql, authorize: this.authorize },
      p,
      r.key,
      r,
      this.now(),
    );
    if (checked.kind === "miss") return null;
    if (checked.record.responseKind === "no_content") return { status: 204 };
    if (checked.record.responseKind !== "operation") throw idempotencyConflict();
    const op = await this.getOperation(p, checked.record.targetId);
    return operationResponse(op);
  }
  private async admit<T extends MutationResponse>(
    p: PrincipalInfo,
    record: IdempotencyRecord,
    fn: () => Promise<T>,
  ): Promise<T> {
    const prior = await this.replay(p, record);
    if (prior) return prior as T;
    try {
      return await fn();
    } catch (error) {
      // Another client may have registered this key during authorization or validation.
      if (error instanceof TakoformV1Error && error.status !== 503) {
        const won = await this.replay(p, record);
        if (won) return won as T;
      }
      throw error;
    }
  }
  private accepted(p: PrincipalInfo, operation: Operation): OperationResponse {
    if (this.options.scheduleExecution || this.options.autoExecute) {
      const work = this.drive(p, operation.id);
      if (this.options.scheduleExecution) this.options.scheduleExecution(work);
      else void work.catch(() => undefined);
    }
    return operationResponse(operation);
  }
  private async drive(p: PrincipalInfo, id: string) {
    while (
      (await this.store.getOperation(p.principal, id, this.now(), { ignoreRetention: true }))
        ?.status === "pending"
    ) {
      const result = await this.runNextOperation();
      if (!result || (result.id === id && result.status === "pending"))
        await new Promise<void>((resolve) =>
          setTimeout(resolve, result?.effect === "partial" ? 0 : this.leaseMs),
        );
    }
  }
  async createResource(
    p: PrincipalInfo,
    input: unknown,
    options: CoreMutationOptions,
  ): Promise<OperationResponse> {
    const body = object(input, [
      "form",
      "name",
      "spec",
      "clientReference",
      "privateInputs",
      "extensions",
      ...(this.options.settlement ? ["settlement"] : []),
    ]);
    const inputs = privateMap(body),
      formUrl = ownGet(body, "form"),
      name = id(ownGet(body, "name")),
      clientReference = ownGet(body, "clientReference"),
      rawSpec = ownGet(body, "spec");
    if (!isExactUrl(formUrl)) {
      throw invalidRequest({
        detail: "form must be an exact HTTPS URL matching a Form advertised by GET /forms.",
      });
    }
    if (!isPlainObject(rawSpec) || (clientReference !== undefined && !shortText(clientReference)))
      throw invalidRequest();
    const uid = crypto.randomUUID(),
      operationId = crypto.randomUUID();
    const record = await this.registration(
      p,
      options,
      "POST",
      "/resources",
      body,
      inputs,
      operationId,
    );
    return this.admit(p, record, async () => {
      await this.require(p, { kind: "resource.create", form: formUrl });
      extensions(ownGet(body, "extensions"));
      const form = this.activeForms.find((f) => f.form === formUrl);
      if (!form) {
        throw invalidSpec({
          detail:
            "The requested form URL is not offered by this Host. Query GET /forms for supported exact Form URLs (including any trailing slash).",
        });
      }
      const maxFormResourcesPerPrincipal = this.resourceQuotas?.maxResourcesByForm.get(formUrl);
      const maxTotalResourcesPerPrincipal = this.resourceQuotas?.maxTotalResourcesPerPrincipal;
      if (maxFormResourcesPerPrincipal === 0) {
        throw forbidden({
          detail: `Creating resources of Form ${formUrl} is not permitted under this Host's resource quota.`,
        });
      }
      if (maxTotalResourcesPerPrincipal === 0) {
        throw forbidden({
          detail: "Creating resources is not permitted under this Host's resource quota.",
        });
      }
      const quota =
        maxFormResourcesPerPrincipal !== undefined || maxTotalResourcesPerPrincipal !== undefined
          ? {
              ...(maxFormResourcesPerPrincipal !== undefined && { maxFormResourcesPerPrincipal }),
              ...(maxTotalResourcesPerPrincipal !== undefined && { maxTotalResourcesPerPrincipal }),
            }
          : undefined;
      const spec = form.normalizeSpec(rawSpec as JsonObject);
      checkResourceSpecSize(spec);
      await this.inputs(p, form, spec, inputs);
      const targetUids = await this.references(p, uid, form, spec);
      const binding = await this.options.settlement?.validateCreateBinding(
        p,
        formUrl,
        ownGet(body, "settlement"),
      );
      await this.options.beforeOperation?.();
      const op = await this.store.createResourceAtomic({
        uid,
        operationId,
        principal: p.principal,
        backendId: this.backendIdFor(formUrl),
        targetKey: uid,
        form: formUrl,
        name,
        clientReference: clientReference ?? null,
        spec,
        targetUids,
        ...(inputs !== undefined && { privateInputs: inputs }),
        ...(binding && { billing: binding.billing }),
        ...(binding?.hold && { hold: binding.hold }),
        ...(quota && { quota }),
        nowIso: this.clock().toISOString(),
        retainUntilMs: record.retainUntilMs,
        idempotency: record,
      });
      return this.accepted(p, op);
    });
  }
  private async registerNoop(r: IdempotencyRecord, uid: string, generation: number) {
    // The decision and key registration must observe the same live generation. An
    // expired key can be reused only after its previous asynchronous work finished.
    const wrote = await this.options.sql.run(
      `INSERT INTO tf_v1_idempotency AS i
      (principal,key,method,route_path,query_canonical,expected_generation,body_fingerprint,private_inputs_hmac,response_kind,target_id,status_code,response_json,created_at_ms,retain_until_ms)
      SELECT ?,?,?,?,?,?,?,?,'no_content',?,204,NULL,?,? FROM tf_v1_resources
      WHERE principal=? AND uid=? AND generation=? AND deleted_at IS NULL AND busy_operation IS NULL AND phase='idle'
      ON CONFLICT(principal,key) DO UPDATE SET method=excluded.method,route_path=excluded.route_path,
      query_canonical=excluded.query_canonical,expected_generation=excluded.expected_generation,
      body_fingerprint=excluded.body_fingerprint,private_inputs_hmac=excluded.private_inputs_hmac,
      response_kind='no_content',target_id=excluded.target_id,status_code=204,response_json=NULL,
      created_at_ms=excluded.created_at_ms,retain_until_ms=excluded.retain_until_ms
      WHERE i.retain_until_ms<=excluded.created_at_ms AND NOT ${inFlight}`,
      [
        r.principal,
        r.key,
        r.method,
        r.routePath,
        r.queryCanonical,
        r.expectedGeneration,
        r.bodyFingerprint,
        r.privateInputsHmac,
        uid,
        r.createdAtMs,
        r.retainUntilMs,
        r.principal,
        uid,
        generation,
      ],
    );
    if (!wrote.changes) {
      const target = await this.store.getResource(r.principal, uid);
      if (!target) throw notFound();
      checkGeneration(target, generation);
      throw idempotencyConflict();
    }
  }
  async updateResource(
    p: PrincipalInfo,
    uid: string,
    input: unknown,
    options: CoreMutationOptions,
  ): Promise<MutationResponse> {
    const target = await this.visibleResource(p, uid);
    const body = object(input, ["spec", "privateInputs", "force", "extensions"]);
    const inputs = privateMap(body),
      rawSpec = ownGet(body, "spec"),
      force = ownGet(body, "force");
    if (!isPlainObject(rawSpec) || (force !== undefined && typeof force !== "boolean"))
      throw invalidRequest();
    const operationId = crypto.randomUUID(),
      generation = requiredGeneration(options);
    const record = await this.registration(
      p,
      options,
      "PUT",
      `/resources/${uid}`,
      body,
      inputs,
      operationId,
    );
    return this.admit<MutationResponse>(p, record, async () => {
      const { resource } = target;
      await this.require(p, { kind: "resource.update", resource });
      checkGeneration(target, generation);
      extensions(ownGet(body, "extensions"));
      const form = this.forms.get(resource.form);
      if (!form?.update) throw invalidSpec();
      const spec = form.normalizeSpec(rawSpec as JsonObject);
      checkResourceSpecSize(spec, resource.confirmed?.spec, resource.observed, resource.output);
      form.validateUpdate(resource.confirmed?.spec ?? resource.spec, spec);
      const stage = await this.inputs(p, form, spec, inputs, resource);
      const targetUids = await this.references(p, uid, form, spec);
      if (
        force !== true &&
        inputs === undefined &&
        stage === undefined &&
        resource.phase === "idle" &&
        resource.confirmed &&
        canonicalDeterministicJson(spec) === canonicalDeterministicJson(resource.confirmed.spec) &&
        !(await this.store.getReferenceTargets(p.principal, uid, ["unresolved"])).length
      ) {
        await this.registerNoop(record, uid, generation);
        return { status: 204 };
      }
      const hold = this.options.settlement
        ? await this.options.settlement.validateUpdateHold(
            p,
            await this.store.getResourceBilling(p.principal, uid),
            resource,
          )
        : undefined;
      await this.options.beforeOperation?.();
      const op = await this.store.updateResourceAtomic({
        uid,
        operationId,
        principal: p.principal,
        expectedGeneration: generation,
        spec,
        targetUids,
        ...(stage !== undefined && { privateInputs: stage }),
        ...(hold && { hold }),
        nowIso: this.clock().toISOString(),
        retainUntilMs: record.retainUntilMs,
        idempotency: record,
      });
      return this.accepted(p, op);
    });
  }
  async deleteResource(
    p: PrincipalInfo,
    uid: string,
    options: CoreMutationOptions,
  ): Promise<OperationResponse> {
    const target = await this.store.getResource(p.principal, id(uid));
    if (target) {
      if (!(await this.authorize(p, { kind: "resource.read", resource: target.resource })))
        throw notFound();
    } else {
      // Only a retained DELETE registration for this exact URI may replay through a tombstone.
      const row = (
        await this.options.sql.query(
          "SELECT target_id FROM tf_v1_idempotency WHERE principal=? AND key=? AND method='DELETE' AND route_path=? AND response_kind='operation' AND retain_until_ms>?",
          [p.principal, options.idempotencyKey, `/resources/${uid}`, this.now()],
        )
      )[0];
      if (!row || typeof row.target_id !== "string") throw notFound();
      await this.getOperation(p, row.target_id);
    }
    const generation = requiredGeneration(options),
      operationId = crypto.randomUUID();
    const record = await this.registration(
      p,
      options,
      "DELETE",
      `/resources/${uid}`,
      null,
      undefined,
      operationId,
    );
    return this.admit(p, record, async () => {
      if (!target) throw notFound();
      await this.require(p, { kind: "resource.delete", resource: target.resource });
      checkGeneration(target, generation);
      await this.options.beforeOperation?.();
      const op = await this.store.deleteResourceAtomic({
        uid,
        operationId,
        principal: p.principal,
        expectedGeneration: generation,
        nowIso: this.clock().toISOString(),
        retainUntilMs: record.retainUntilMs,
        idempotency: record,
      });
      return this.accepted(p, op);
    });
  }
  async getOperation(p: PrincipalInfo, operationId: string): Promise<Operation> {
    const op = await this.store.getOperation(p.principal, id(operationId), this.now());
    const current =
      op ??
      (await this.store.getOperation(p.principal, operationId, this.now(), {
        ignoreRetention: true,
      }));
    if (
      !current ||
      (!op && current.status !== "pending") ||
      !(await this.authorize(p, { kind: "operation.read", operation: current }))
    )
      throw notFound();
    return current;
  }
  /** Scan in bounded keyset batches so action-level visibility is applied before counting a page. */
  private async visiblePage<T>(
    context: CursorContext,
    limit: number,
    cursor: string | undefined,
    read: (
      after: readonly string[] | null,
    ) => Promise<readonly { key: readonly string[]; row: Row }[]>,
    visible: (row: Row) => Promise<T | null>,
    width: number,
  ): Promise<Page<T>> {
    const first = await this.startCursor(context, cursor);
    if (
      first !== null &&
      (!Array.isArray(first) || first.length !== width || first.some((x) => typeof x !== "string"))
    )
      throw invalidRequest();
    let after = first as readonly string[] | null;
    const items: T[] = [];
    let last: readonly string[] | null = null;
    for (;;) {
      const rows = await read(after);
      for (const row of rows) {
        const value = await visible(row.row);
        if (value !== null) {
          if (items.length === limit && last)
            return { items, nextCursor: await this.cursor(context, last) };
          items.push(value);
          last = row.key;
        }
        after = row.key;
      }
      if (rows.length < 64) return { items, nextCursor: null };
    }
  }
  async listResources(
    p: PrincipalInfo,
    query: {
      form?: string;
      interface?: string;
      references?: string;
      allowanceId?: string;
      name?: string;
      clientReference?: string;
      phase?: Resource["phase"];
      limit?: number;
      cursor?: string;
    } = {},
  ): Promise<Page<Resource>> {
    const {
      limit,
      cursor,
      filters: f,
    } = this.paging(query, [
      "form",
      "interface",
      "references",
      "name",
      "clientReference",
      "phase",
      ...(this.options.settlement ? ["allowanceId"] : []),
    ]);
    if (
      (f.name !== undefined && !isIdentifier(f.name)) ||
      (f.form !== undefined && !isExactUrl(f.form)) ||
      (f.interface !== undefined && !isExactUrl(f.interface)) ||
      (f.references !== undefined && !isIdentifier(f.references)) ||
      (f.allowanceId !== undefined && !isIdentifier(f.allowanceId)) ||
      (f.phase !== undefined && !["idle", "pending", "deleting", "error"].includes(f.phase)) ||
      (f.clientReference !== undefined && !shortText(f.clientReference))
    )
      throw invalidRequest();
    const conditions = ["r.principal=?", "r.deleted_at IS NULL"];
    const params: SqlParam[] = [p.principal];
    for (const [k, col] of [
      ["form", "r.form_url"],
      ["name", "r.name"],
      ["clientReference", "r.client_reference"],
      ["phase", "r.phase"],
    ] as const) {
      if (f[k] !== undefined) {
        conditions.push(`${col}=?`);
        params.push(f[k]);
      }
    }
    if (f.interface !== undefined) {
      const iface = f.interface;
      conditions.push(
        "r.confirmed_generation IS NOT NULL AND r.form_url IN (SELECT value FROM json_each(?))",
      );
      params.push(
        JSON.stringify(
          [...this.forms.values()]
            .filter((form) => form.interfaces.includes(iface))
            .map((form) => form.form),
        ),
      );
    }
    if (f.references !== undefined) {
      const target = await this.store.getResource(p.principal, f.references);
      if (
        !target ||
        !(await this.authorize(p, { kind: "resource.read", resource: target.resource }))
      )
        conditions.push("0");
      conditions.push(
        "EXISTS (SELECT 1 FROM tf_v1_resource_references e WHERE e.principal=r.principal AND e.source_uid=r.uid AND e.target_uid=?)",
      );
      params.push(f.references);
    }
    if (f.allowanceId !== undefined) {
      const a = await this.store.getAllowance(p.principal, f.allowanceId);
      if (!a || !(await this.authorize(p, { kind: "allowance.read", allowance: a })))
        conditions.push("0");
      conditions.push(
        "EXISTS (SELECT 1 FROM tf_v1_resource_billing b WHERE b.principal=r.principal AND b.resource_uid=r.uid AND b.allowance_id=?)",
      );
      params.push(f.allowanceId);
    }
    const context = {
      route: "/resources",
      principal: JSON.stringify([p.principal, p.actor ?? null]),
      sort: "uid:asc",
      normalizedFilters: f,
    };
    return this.visiblePage(
      context,
      limit,
      cursor,
      async (after) => {
        const rows = await this.options.sql.query(
          `SELECT resources.*, a.state AS allowance_state, a.expires_at AS allowance_expires_at FROM
           (${resourceSelect} WHERE ${conditions.join(" AND ")} ${after ? "AND r.uid COLLATE BINARY > ?" : ""} ORDER BY r.uid COLLATE BINARY LIMIT 64) resources
           LEFT JOIN tf_v1_allowances a ON a.principal=resources.principal AND a.id=resources.allowance_id
           ORDER BY resources.uid COLLATE BINARY`,
          [...params, ...(after ?? [])],
        );
        return rows.map((row) => ({ row, key: [String(row.uid)] }));
      },
      async (row) => {
        let { resource } = projectResource(row);
        const binding = resource.settlement;
        // Window expiry is an effective cutoff, even if the recovery job has not
        // yet recorded it. Project the same deadline without driving payment from a list.
        if (
          resource.confirmed &&
          binding &&
          !binding.exitDeadline &&
          row.allowance_state === "active" &&
          typeof row.allowance_expires_at === "string" &&
          Date.parse(row.allowance_expires_at) <= this.now()
        ) {
          const deadline = Date.parse(row.allowance_expires_at) + 1000 * binding.exitGraceSeconds;
          const exitDeadline = isWithinYear9999(deadline)
            ? new Date(deadline).toISOString()
            : "9999-12-31T23:59:59.999Z";
          resource = { ...resource, settlement: { ...binding, exitDeadline } };
        }
        return (await this.authorize(p, { kind: "resource.read", resource })) ? resource : null;
      },
      1,
    );
  }
  async listOperations(
    p: PrincipalInfo,
    query: {
      resourceUid?: string;
      clientReference?: string;
      status?: Operation["status"];
      limit?: number;
      cursor?: string;
    } = {},
  ): Promise<Page<Operation>> {
    const {
      limit,
      cursor,
      filters: f,
    } = this.paging(query, ["resourceUid", "clientReference", "status"]);
    if (
      (f.resourceUid !== undefined && !isIdentifier(f.resourceUid)) ||
      (f.status !== undefined && !["pending", "failed", "succeeded"].includes(f.status)) ||
      (f.clientReference !== undefined && !shortText(f.clientReference))
    )
      throw invalidRequest();
    const now = this.now();
    const conditions = ["principal=?", "(retain_until_ms>? OR status='pending')"];
    const params: SqlParam[] = [p.principal, now];
    for (const [k, col] of [
      ["resourceUid", "resource_uid"],
      ["status", "status"],
      ["clientReference", "client_reference"],
    ] as const) {
      if (f[k] !== undefined) {
        conditions.push(`${col}=?`);
        params.push(f[k]);
      }
    }
    const context = {
      route: "/operations",
      principal: JSON.stringify([p.principal, p.actor ?? null]),
      sort: "createdAt:desc,id:desc",
      normalizedFilters: f,
    };
    return this.visiblePage(
      context,
      limit,
      cursor,
      async (after) => {
        const rows = await this.options.sql.query(
          `SELECT * FROM tf_v1_operations WHERE ${conditions.join(" AND ")} ${after ? "AND (created_at,id)<(?,?)" : ""} ORDER BY created_at COLLATE BINARY DESC,id COLLATE BINARY DESC LIMIT 64`,
          [...params, ...(after ?? [])],
        );
        return rows.map((r) => ({ row: r, key: [String(r.created_at), String(r.id)] }));
      },
      async (row) => {
        const op = projectOperation(row);
        return (await this.authorize(p, { kind: "operation.read", operation: op })) ? op : null;
      },
      2,
    );
  }
  async runNextOperation(
    excludeIds?: readonly string[],
    runStartMs?: number,
  ): Promise<Operation | null> {
    const now = this.now(),
      wallClockStartMs = runStartMs ?? now,
      leaseToken = crypto.randomUUID();
    const claim = await this.store.claimNextPendingOperation(
      now,
      this.leaseMs,
      leaseToken,
      excludeIds,
    );
    if (!claim) return null;
    const { operation, resource: stored, stagedPrivateInputs, confirmedPrivateInputs } = claim;
    const { error: _previousError, ...operationWithoutError } = operation;
    const { resource } = stored;
    const principal = { principal: claim.principal, label: null };
    if (operation.settlement)
      await this.options.settlement?.releaseExpiredOperationHold(principal, operation, now);
    const ctx = {
      ...this.context(principal, resource),
      operation,
      backendKey: claim.backendKey,
      leaseToken: claim.leaseToken,
    };
    const started = Date.parse(operation.createdAt);
    const timeout = this.limits.operationTimeoutSeconds;
    const staged = (
      await this.options.sql.query(
        "SELECT expires_at_ms,updated_at FROM tf_v1_private_inputs WHERE principal=? AND resource_uid=? AND slot='staged' AND operation_id=?",
        [claim.principal, resource.uid, operation.id],
      )
    )[0];
    const expiresAt =
      typeof staged?.expires_at_ms === "number"
        ? staged.expires_at_ms
        : started + 1000 * (this.options.privateInputsTtlSeconds ?? 900);
    // A stage removed by secret expiry/cleanup must never silently fall back to a
    // different confirmed value. Compare the durable keyed presence marker.
    const accepted = (
      await this.options.sql.query(
        "SELECT private_inputs_hmac,retain_until_ms-created_at_ms AS replay_ms FROM tf_v1_idempotency WHERE principal=? AND response_kind='operation' AND target_id=?",
        [claim.principal, operation.id],
      )
    )[0];
    const form = this.forms.get(resource.form);
    let missingStage = false;
    if ((!staged || !stagedPrivateInputs) && operation.action !== "delete" && form?.privateInputs) {
      missingStage =
        !accepted ||
        accepted.private_inputs_hmac !==
          (await privateInputsDigest(this.options.cursorKey, undefined));
      if (!missingStage && operation.action === "update" && form.validateUpdatePrivateInputs) {
        // An older accepted subset update or a lost derived stage can have an omitted-input fingerprint.
        try {
          const previous = confirmedPrivateInputs ?? {};
          form.validateUpdatePrivateInputs(resource.spec, previous, undefined, {
            confirmed: resource.confirmed !== null,
          });
          missingStage = form.inheritedPrivateInputs?.(resource.spec, previous) !== undefined;
        } catch {
          missingStage = true;
        }
      }
    }
    let result: TakoformV1BackendResult;
    let releaseCooperativeClaim = false;
    let preDispatchFailure = false;
    const dispatchTime = this.now();
    const renewalDeadline =
      timeout === undefined ? Number.POSITIVE_INFINITY : started + 1000 * timeout;
    let expired = dispatchTime >= renewalDeadline;
    if (!claim.dispatchPossible && expired) {
      preDispatchFailure = true;
      result = {
        status: "failed",
        effect: "none",
        error: { code: "execution_failed", message: "Operation timed out before dispatch." },
      };
    } else if (!claim.dispatchPossible && (missingStage || (staged && expiresAt <= dispatchTime))) {
      preDispatchFailure = true;
      result = {
        status: "failed",
        effect: "none",
        error: {
          code: "private_inputs_expired",
          message: "Private inputs expired before dispatch.",
        },
      };
    } else {
      const backend = this.options.backend;
      if (
        stored.backendId !== this.backendIdFor(resource.form) ||
        stored.targetKey !== resource.uid
      )
        throw temporarilyUnavailable({
          detail: "Retained backend identity differs from the accepted Resource.",
        });
      if (
        !claim.dispatchPossible &&
        !(await this.store.markOperationDispatchPossible(
          operation.id,
          leaseToken,
          dispatchTime,
          Boolean(staged),
        ))
      )
        return operation;
      try {
        let active = true;
        let renewalFailed = false;
        let renewal: Promise<void> | null = null;
        const renew = async () => {
          if (!active || renewalFailed || renewal) return;
          const at = this.now();
          // An in-flight backend may cross its first lease, but a hung backend
          // cannot keep the Operation owned beyond its timeout forever.
          if (at >= renewalDeadline) return;
          renewal = (async () => {
            try {
              renewalFailed = !(await this.store.renewOperationLease(
                operation.id,
                leaseToken,
                at + this.leaseMs,
                { nowIso: new Date(at).toISOString() },
              ));
            } catch {
              renewalFailed = true;
            }
          })();
          await renewal;
          renewal = null;
        };
        const heartbeat = setInterval(
          () => void renew(),
          Math.max(10, Math.floor(this.leaseMs / 3)),
        );
        try {
          result = claim.dispatchPossible
            ? await backend.reconcile({ ...ctx, timedOut: expired })
            : await backend[operation.action]({
                ...ctx,
                privateInputs:
                  operation.action === "delete"
                    ? {}
                    : (stagedPrivateInputs ?? confirmedPrivateInputs ?? {}),
              });
          for (
            let passes = 1;
            result.status === "pending" && result.effect === "partial";
            passes++
          ) {
            if (renewal) await renewal;
            if (renewalFailed) return operation;
            const at = this.now();
            if (at >= renewalDeadline) break;
            if (
              result.yieldSlice === true ||
              passes === MAX_OPERATION_PASSES ||
              (this.maxRunWallClockMs !== undefined &&
                at - wallClockStartMs >= this.maxRunWallClockMs)
            ) {
              releaseCooperativeClaim = true;
              break;
            }
            const nowIso = new Date(at).toISOString();
            const error = result.error && PENDING_EXECUTION_ERROR;
            if (
              !(await this.store.renewOperationLease(operation.id, leaseToken, at + this.leaseMs, {
                reconciling: false,
                effect: "partial",
                errorCode: error?.code ?? null,
                errorMessage: error?.message ?? null,
                nowIso,
              }))
            )
              return operation;
            if (renewal) await renewal;
            if (renewalFailed) return operation;
            expired = this.now() >= renewalDeadline;
            if (expired) break;
            result = await backend.reconcile({
              ...ctx,
              operation: {
                ...operationWithoutError,
                status: "pending",
                reconciling: false,
                effect: "partial",
                ...(error && { error }),
                updatedAt: nowIso,
              },
              timedOut: false,
            });
          }
        } finally {
          active = false;
          clearInterval(heartbeat);
          if (renewal) await renewal;
        }
        if (renewalFailed) return operation;
        if (result.status === "succeeded" && missingStage) throw temporarilyUnavailable();
        if (result.status === "succeeded" && operation.action !== "delete")
          checkPublicSnapshot(
            resource.spec,
            resource.spec,
            result.observed,
            result.output,
            stagedPrivateInputs,
            confirmedPrivateInputs,
          );
        if (
          result.status === "failed" &&
          (result.observed !== undefined || result.output !== undefined)
        )
          checkPublicSnapshot(
            resource.spec,
            resource.confirmed?.spec ?? resource.spec,
            result.observed ?? {},
            result.output ?? {},
            stagedPrivateInputs,
            confirmedPrivateInputs,
          );
        // Only the backend's established effect crosses the trust boundary. Its
        // diagnostics can contain raw target bodies or secrets.
        if (result.status === "failed" && result.effect === "unknown" && result.fenced !== true)
          result = { status: "pending", effect: "unknown" };
        else if (result.status === "failed")
          result = {
            status: "failed",
            effect: result.effect,
            ...(result.observed !== undefined && { observed: result.observed }),
            ...(result.output !== undefined && { output: result.output }),
            error: safeFailureError(
              result.error.code,
              form,
              expired && result.effect === "unknown",
            ),
          };
        else if (result.status === "pending" && result.error)
          result = {
            status: "pending",
            effect: result.effect,
            error: PENDING_EXECUTION_ERROR,
          };
      } catch {
        result = {
          status: "pending",
          effect: "unknown",
          error: {
            code: "execution_failed",
            message: "The execution outcome requires reconciliation.",
          },
        };
      }
    }
    // A window can expire while the backend runs. Record that stop before the
    // terminal transaction so it grants the full exit window from confirmation.
    if (result.status !== "pending" && claim.billing?.allowanceId) {
      await this.options.settlement?.reconcileResourceCutoff(principal, claim.billing.allowanceId);
    }
    const finishMs = this.now(),
      nowIso = new Date(finishMs).toISOString();
    if (operation.settlement)
      await this.options.settlement?.releaseExpiredOperationHold(principal, operation, finishMs);
    const common = {
      opId: operation.id,
      leaseToken,
      nowMs: finishMs,
      nowIso,
      replayWindowMs: Math.max(
        1000 * this.limits.replayWindowSeconds,
        Number(accepted?.replay_ms ?? 0),
      ),
    };
    let terminal = false;
    if (result.status === "succeeded") {
      terminal = await this.store.settleOperationSucceeded({
        ...common,
        observed: result.observed,
        output: result.output,
      });
    } else if (result.status === "failed") {
      terminal = await this.store.settleOperationFailed({
        ...common,
        preserveUnconfirmedInputs:
          Boolean(staged) && result.error.code !== "private_inputs_expired" && finishMs < expiresAt,
        stagedExpiresAtMs: expiresAt,
        requiresUndispatched: preDispatchFailure,
        effect: result.effect,
        nextPhase: "error",
        errorCode: result.error.code,
        errorMessage: result.error.message,
        ...(result.observed !== undefined && { observed: result.observed }),
        ...(result.output !== undefined && { output: result.output }),
      });
    } else {
      const release =
        releaseCooperativeClaim && result.effect === "partial" && finishMs < renewalDeadline;
      await this.store.renewOperationLease(
        operation.id,
        leaseToken,
        finishMs + (release ? 0 : this.leaseMs),
        {
          reconciling: result.effect === "unknown",
          effect: result.effect,
          errorCode: result.error?.code ?? null,
          errorMessage: result.error?.message ?? null,
          nowIso,
          release,
        },
      );
    }
    if (terminal)
      await this.options.settlement?.afterOperationSettled(principal, claim.billing?.allowanceId);
    return this.store.getOperation(claim.principal, operation.id, this.now(), {
      ignoreRetention: true,
    });
  }
  runNext() {
    return this.runNextOperation();
  }
  async drainPendingOperations(limit = 100): Promise<number> {
    if (!positive(limit)) throw invalidRequest();
    const drainStartMs = this.now();
    let count = 0;
    const yielded: string[] = [];
    while (count < limit) {
      if (
        count > 0 &&
        this.maxRunWallClockMs !== undefined &&
        this.now() - drainStartMs >= this.maxRunWallClockMs
      ) {
        break;
      }
      const operation = await this.runNextOperation(
        yielded.length ? yielded : undefined,
        drainStartMs,
      );
      if (!operation) break;
      count++;
      // A cooperative release is eligible for the next wake. Exclude it from
      // this drain so one multi-pass operation cannot starve other tenants.
      if (operation.status === "pending" && operation.effect === "partial") {
        yielded.push(operation.id);
      }
    }
    return count;
  }
  private requireLogin() {
    if (!this.options.login) throw notFound();
  }
  async startLogin(input: unknown = {}): Promise<LoginPending> {
    this.requireLogin();
    const body = object(input, ["clientName", "extensions"]);
    const clientName = ownGet(body, "clientName");
    if (clientName !== undefined && !shortText(clientName, true)) throw invalidRequest();
    extensions(ownGet(body, "extensions"));
    const id = randomHex(16),
      pollSecret = randomHex(32),
      userCode = randomHex(6).toUpperCase();
    const now = this.now(),
      expiresAtMs = now + 1000 * (this.options.loginTtlSeconds ?? 600);
    if (!isWithinYear9999(expiresAtMs)) throw invalidRequest();
    await admitLoginStart(this.options.sql, now);
    await this.store.createPendingLogin({
      id,
      userCode,
      clientName: clientName ?? "",
      pollSecretHash: await sha256Hex(pollSecret),
      createdAt: new Date(now).toISOString(),
      expiresAtMs,
    });
    return {
      id,
      status: "pending",
      verificationUrl: this.verificationUrl,
      userCode,
      pollSecret,
      expiresAt: new Date(expiresAtMs).toISOString(),
      pollIntervalSeconds: this.options.pollIntervalSeconds ?? 2,
    };
  }
  // Only the approval seed is staged. This domain-separated PRF requires the
  // Host key outside SQL to reconstruct the credential during one-time delivery.
  private tokenFor(seed: string, sessionId: string) {
    return hmacSha256Hex(
      this.options.cursorKey,
      canonicalDeterministicJson(["takoform-v1:login-token", sessionId, seed]),
    );
  }
  async approveLogin(
    loginId: string,
    approval: {
      principal: string;
      actor?: string | null;
      label?: string | null;
      ttlSeconds?: number;
    },
  ): Promise<boolean> {
    this.requireLogin();
    id(loginId);
    if (
      !approval.principal ||
      (approval.ttlSeconds !== undefined && !positive(approval.ttlSeconds))
    )
      throw invalidRequest();
    const now = this.now(),
      end = approval.ttlSeconds === undefined ? null : now + approval.ttlSeconds * 1000;
    if (end !== null && !isWithinYear9999(end)) throw invalidRequest();
    const sessionId = crypto.randomUUID(),
      seed = randomHex(32),
      token = await this.tokenFor(seed, sessionId),
      nowIso = new Date(now).toISOString();
    return this.store.approvePendingLogin(loginId, {
      principal: approval.principal,
      actor: approval.actor ?? null,
      label: approval.label ?? null,
      sessionId,
      issuedTokenSealed: seed,
      tokenHash: await sha256Hex(token),
      nowIso,
      sessionCreatedAt: nowIso,
      sessionExpiresAt: end === null ? null : new Date(end).toISOString(),
    });
  }
  async issueDirectLoginSession(input: {
    principal: string;
    actor?: string | null;
    label?: string | null;
    clientName?: string | null;
    ttlSeconds?: number;
  }): Promise<{
    readonly session: LoginSession;
    readonly credential: { readonly scheme: "Bearer"; readonly token: string };
  }> {
    this.requireLogin();
    if (!input.principal || (input.ttlSeconds !== undefined && !positive(input.ttlSeconds))) {
      throw invalidRequest();
    }
    const now = this.now(),
      end = input.ttlSeconds === undefined ? null : now + input.ttlSeconds * 1000;
    if (end !== null && !isWithinYear9999(end)) throw invalidRequest();
    const sessionId = crypto.randomUUID(),
      seed = randomHex(32),
      token = await this.tokenFor(seed, sessionId),
      nowIso = new Date(now).toISOString(),
      expiresAt = end === null ? null : new Date(end).toISOString(),
      actor = input.actor ?? null,
      label = input.label ?? null,
      clientName = input.clientName ?? "";
    await this.store.createDirectLoginSession({
      principal: input.principal,
      actor,
      label,
      clientName,
      sessionId,
      tokenHash: await sha256Hex(token),
      sessionCreatedAt: nowIso,
      sessionExpiresAt: expiresAt,
    });
    return {
      session: {
        id: sessionId,
        principal: input.principal,
        label,
        actor,
        clientName: clientName || null,
        createdAt: nowIso,
        lastUsedAt: null,
        expiresAt,
        current: true,
      },
      credential: { scheme: "Bearer", token },
    };
  }
  async denyLogin(loginId: string) {
    this.requireLogin();
    return this.store.denyPendingLogin(id(loginId));
  }
  async pollLogin(loginId: string, input: unknown): Promise<LoginPollResponse> {
    this.requireLogin();
    id(loginId);
    const body = object(input, ["pollSecret"]),
      secret = ownGet(body, "pollSecret");
    if (typeof secret !== "string") throw invalidRequest();
    const hash = await sha256Hex(secret);
    const result = await this.store.collectApprovedLogin(loginId, hash, this.now(), () =>
      recordFailedLoginPoll(this.options.sql, this.now()),
    );
    if (!result) throw notFound();
    if (result.status !== "approved") return result;
    return {
      id: loginId,
      status: "approved",
      session: { ...result.session, clientName: result.session.clientName || null },
      credential: {
        scheme: "Bearer",
        token: await this.tokenFor(result.issuedTokenSealed, result.session.id),
      },
    };
  }
  async authenticateLoginToken(token: string): Promise<PrincipalInfo | null> {
    if (!this.options.login || typeof token !== "string" || !/^[0-9a-f]{64}$/u.test(token))
      return null;
    const now = this.now();
    const session = await this.store.authenticateSession(
      await sha256Hex(token),
      new Date(now).toISOString(),
      now,
    );
    if (!session) return null;
    const suspended = await readEffectiveSuspension(this.options.sql, {
      principalId: session.actor ?? null,
      organizationId: extractOrganizationIdFromV1Principal(session.principal),
    });
    if (suspended) {
      throw forbidden({
        detail:
          suspended.subjectKind === "organization" ? "organization_suspended" : "account_suspended",
      });
    }
    return {
      principal: session.principal,
      label: session.label,
      actor: session.actor ?? null,
      sessionId: session.id,
    };
  }
  async listLoginSessions(
    p: PrincipalInfo,
    query: { limit?: number; cursor?: string } = {},
  ): Promise<Page<LoginSession>> {
    this.requireLogin();
    await this.require(p, { kind: "session.list" });
    const { limit, cursor } = this.paging(query, []);
    const page = await this.store.listSessions(p.principal, {
      limit,
      nowMs: this.now(),
      ...(cursor !== undefined && { cursor }),
      ...(p.actor != null && { actor: p.actor }),
      ...(p.sessionId != null && { currentSessionId: p.sessionId }),
    });
    return { ...page, items: page.items.map((s) => ({ ...s, clientName: s.clientName || null })) };
  }
  async revokeLoginSession(p: PrincipalInfo, sessionId: string): Promise<{ revoked: true }> {
    this.requireLogin();
    id(sessionId);
    const now = this.clock().toISOString();
    const sql = this.options.sql;
    const params = [p.principal, sessionId, now, ...(p.actor != null ? [p.actor] : [])];
    const predicate =
      "principal=? AND id=? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>?)" +
      (p.actor != null ? " AND actor=?" : "");
    const row = (
      await sql.query(
        "SELECT id,principal,actor,label,client_name,created_at,last_used_at,expires_at FROM tf_v1_login_sessions WHERE " +
          predicate,
        params,
      )
    )[0];
    if (!row) throw notFound();
    await this.require(p, { kind: "session.list" });
    const session: LoginSession = {
      id: sessionId,
      principal: p.principal,
      label: row.label as string | null,
      actor: row.actor as string | null,
      clientName: (row.client_name as string) || null,
      createdAt: String(row.created_at),
      lastUsedAt: row.last_used_at as string | null,
      expiresAt: row.expires_at as string | null,
      current: p.sessionId === sessionId,
    };
    if (!(await this.authorize(p, { kind: "session.revoke", session }))) throw notFound();
    const result = await sql.run(
      `UPDATE tf_v1_login_sessions SET revoked_at=? WHERE ${predicate}`,
      [now, ...params],
    );
    if (!result.changes) throw notFound();
    return { revoked: true };
  }
  async revokeAllLoginSessions(p: PrincipalInfo): Promise<{ revokedCount: number }> {
    this.requireLogin();
    await this.require(p, { kind: "session.list" });
    const now = this.clock().toISOString();
    const revokedCount = await this.store.revokeAllSessions(p.principal, now, {
      ...(p.actor != null && { actor: p.actor }),
    });
    return { revokedCount };
  }
}
export function createTakoformV1CoreEngine(options: TakoformV1CoreEngineOptions) {
  return new TakoformV1CoreEngine(options);
}
