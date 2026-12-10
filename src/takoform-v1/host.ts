import { type Accounts, type Actor, AuthError, grants } from "../auth.ts";
import type { Ledger } from "../ledger.ts";
import type { OrgBilling } from "../org-billing.ts";
import type { Clock, ObjectStore, Sql } from "../ports.ts";
import { requestAuthorization } from "../request-authorization.ts";
import type { V2Backend } from "../takoform-v2/types.ts";
import { createTakoformV1CoreEngine, type TakoformV1CoreEngineOptions } from "./core-engine.ts";
import { EDGE_FORM_URLS, type EdgeFormKind } from "./edge-catalog.ts";
import {
  adaptV2BackendToV1,
  buildTakoserverEdgeOfferings,
  createSimulatedEdgeBackend,
  listEdgeFormDefinitions,
  type SimulatedEdgeBackendOptions,
  type TakoformV1EdgeFormSpec,
} from "./edge-forms.ts";
import {
  createTakoformV1FederatedLoginHandler,
  type FederatedLoginFetch,
  type FederatedLoginIssuerConfig,
} from "./federated-login.ts";
import { createTakoformV1LoginApproval } from "./login-approval.ts";
import { createTakoserverOrgWalletRailDeps } from "./org-wallet-bridge.ts";
import {
  createOrgWalletPaymentRailAdapter,
  createStripeCheckoutPaymentRailAdapter,
  type OrgWalletRailDependencies,
  type StripeCheckoutRailDependencies,
  TAKOFORM_V1_PAYMENT_METHODS,
} from "./payment-rails.ts";
import { forbidden, temporarilyUnavailable } from "./problem.ts";
import type { TakoformV1ResourceQuotas } from "./resource-quotas.ts";
import { createTakoformV1Routes } from "./routes.ts";
import {
  createTakoformV1SettlementEngine,
  type TakoformV1SettlementEngineOptions,
} from "./settlement-engine.ts";
import { createTakoformV1Store } from "./store.ts";
import type {
  Discovery,
  Offering,
  PrincipalInfo,
  TakoformV1FormBackend,
  TakoformV1PaymentRailAdapter,
  TakoformV1PrincipalAuth,
} from "./types.ts";
import { parseBaseUrl } from "./validation.ts";

const OPERATION_IDLE_SWEEP_MS = 60_000;

type AccountAccess = Pick<Accounts, "authenticate" | "requireOwner"> &
  Partial<Pick<Accounts, "organizations" | "principal" | "createPersonalOrganization">>;
type OrgBillingBridge = {
  readonly billing: Pick<OrgBilling, "hold" | "readHold" | "capture" | "release">;
  readonly ledger: Pick<Ledger, "fund"> & Partial<Pick<Ledger, "hasFunding">>;
  readonly pricingRevision: string;
  readonly settlementBufferSeconds?: number;
};
type PricingConfig = Parameters<typeof buildTakoserverEdgeOfferings>[0];
type BackendRegistry =
  | ReadonlyMap<string, V2Backend>
  | Readonly<Record<string, V2Backend | undefined>>;

/** Host-owned choices. Schema creation, provider custody, and account recovery stay with the embedder. */
export interface TakoformV1HostOptions {
  readonly sql: Sql;
  readonly objects: ObjectStore;
  readonly cursorKey: Uint8Array;
  readonly privateInputsSealKey?: Uint8Array;
  readonly clock?: Clock;
  /** Exact canonical root. Alternatively supply publicOrigin and basePath. */
  readonly baseUrl?: string;
  readonly publicOrigin?: string;
  readonly basePath?: string;
  readonly allowLoopbackHttp?: boolean;
  /** A caller credential authority and durable action policy. */
  readonly auth?: TakoformV1PrincipalAuth;
  /** Takoserver's organization account authority, when no custom auth is supplied. */
  readonly accounts?: AccountAccess;
  /** Stable identity for an explicitly credential-free loopback Host; defaults to `local`. */
  readonly unauthenticatedPrincipal?: PrincipalInfo;
  readonly consoleOrigin?: string;
  readonly backend?: TakoformV1FormBackend;
  /** Keyed by Edge Form URL or its catalog kind; all advertised Forms need a real backend. */
  readonly v2Backends?: BackendRegistry;
  /** Live native observations, keyed like v2Backends. Required for refresh on real adapters. */
  readonly v2Observers?: Readonly<Record<string, TakoformV1FormBackend["observe"] | undefined>>;
  /** Rehearsal only. Never an implicit substitute for a missing provider adapter. */
  readonly simulateMissingBackends?: true;
  readonly simulation?: SimulatedEdgeBackendOptions;
  readonly forms?: readonly TakoformV1EdgeFormSpec[];
  readonly retiredForms?: readonly TakoformV1EdgeFormSpec[];
  readonly backendId?: string;
  readonly pricingConfig?: PricingConfig;
  readonly offerings?: readonly Offering[];
  readonly historicalOfferings?: readonly Offering[];
  readonly paymentRails?: readonly TakoformV1PaymentRailAdapter[];
  readonly retiredPaymentRails?: readonly TakoformV1PaymentRailAdapter[];
  readonly orgBilling?: OrgWalletRailDependencies | OrgBillingBridge;
  readonly stripeCheckout?: StripeCheckoutRailDependencies;
  readonly enableSettlement?: boolean;
  readonly publicOfferings?: boolean;
  readonly termsUrl?: string;
  readonly taxMode?: Offering["taxMode"];
  readonly taxRate?: string;
  readonly taxPrecision?: number;
  readonly exitGraceSeconds?: number;
  readonly reconcileLimitSeconds?: number;
  readonly usageDelayLimitSeconds?: number;
  readonly isIncludedEligible?: TakoformV1SettlementEngineOptions["isIncludedEligible"];
  readonly meteringDrained?: TakoformV1SettlementEngineOptions["meteringDrained"];
  readonly refundAfterRailFees?: TakoformV1SettlementEngineOptions["refundAfterRailFees"];
  readonly freeTierMonthlyRollover?: TakoformV1SettlementEngineOptions["freeTierMonthlyRollover"];
  readonly name?: string;
  readonly documentation?: string;
  readonly authentication?: Discovery["authentication"];
  readonly publicForms?: boolean;
  readonly privateInputs?: boolean;
  readonly login?: boolean;
  /** Serve the built-in approval page when the Host owns the verification URL. */
  readonly loginApproval?: boolean;
  readonly verificationUrl?: string;
  /** Optional relative same-origin sign-in path for unauthenticated GET redirect (303). */
  readonly signInPath?: string;
  /** Verified interactive human authority, including a stable sessionId for the approval screen. */
  readonly authenticateBrowser?: (request: Request) => Promise<PrincipalInfo | null>;
  readonly loginTtlSeconds?: number;
  readonly pollIntervalSeconds?: number;
  /** Optional operator-allowlisted trusted OIDC issuers for `POST {basePath}/login/federated`. */
  readonly federatedLoginIssuers?: readonly FederatedLoginIssuerConfig[];
  /** Optional fetch implementation for federated OIDC JWKS retrieval (primarily for tests). */
  readonly federatedLoginFetch?: FederatedLoginFetch;
  readonly limits?: Partial<Discovery["limits"]>;
  readonly maxPageSize?: number;
  readonly maxRequestBytes?: number;
  readonly replayWindowSeconds?: number;
  readonly operationTimeoutSeconds?: number;
  readonly privateInputsTtlSeconds?: number;
  readonly leaseMs?: number;
  readonly maxRunWallClockMs?: number;
  readonly allowedOrigins?: readonly string[];
  /** Optional operator-configured per-Principal resource creation caps. */
  readonly resourceQuotas?: TakoformV1ResourceQuotas;
  /** Default true. Worker embedders may pass ctx.waitUntil here. */
  readonly autoExecute?: boolean;
  readonly waitUntil?: (work: Promise<void>) => void;
  /** Durably deliver host.alarm() at or before this Unix millisecond deadline.
   * Concurrent calls retain the earliest wake. A rejected alarm delivery must be retried.
   */
  readonly ensureOperationAlarm?: (deadlineMs: number) => Promise<void>;
  readonly onBackgroundError?: (error: unknown) => void;
}

function baseUrlFrom(options: TakoformV1HostOptions): string {
  if (options.baseUrl !== undefined) {
    if (options.publicOrigin !== undefined || options.basePath !== undefined)
      throw new TypeError("baseUrl cannot be combined with publicOrigin or basePath");
    return options.baseUrl;
  }
  if (!options.publicOrigin) throw new TypeError("baseUrl or publicOrigin is required");
  const origin = new URL(options.publicOrigin);
  if (origin.origin !== options.publicOrigin || origin.pathname !== "/")
    throw new TypeError("publicOrigin must be an exact origin");
  const path = options.basePath ?? "/apis/takoform.com/v1";
  if (path !== "" && (!path.startsWith("/") || path.endsWith("/") || path.includes("//")))
    throw new TypeError("Invalid Takoform v1 basePath");
  return `${options.publicOrigin}${path}`;
}

function registryGet(registry: BackendRegistry, key: string): V2Backend | undefined {
  return registry instanceof Map
    ? registry.get(key)
    : Object.hasOwn(registry, key)
      ? (registry as Readonly<Record<string, V2Backend | undefined>>)[key]
      : undefined;
}

function registeredBackend(registry: BackendRegistry, form: string) {
  const kind = (Object.entries(EDGE_FORM_URLS) as [EdgeFormKind, string][]).find(
    ([, url]) => url === form,
  )?.[0];
  return {
    kind,
    backend: registryGet(registry, form) ?? (kind ? registryGet(registry, kind) : undefined),
  };
}

function backendFrom(options: TakoformV1HostOptions, forms: readonly TakoformV1EdgeFormSpec[]) {
  if (options.backend && (options.v2Backends || options.simulateMissingBackends))
    throw new TypeError("Select one backend strategy");
  if (options.backend) {
    if (typeof options.backend.observe !== "function")
      throw new TypeError("A real Takoform v1 backend requires a live observer");
    return options.backend;
  }
  const simulated = options.simulateMissingBackends
    ? createSimulatedEdgeBackend(options.simulation)
    : undefined;
  const byForm = new Map<string, TakoformV1FormBackend>();
  for (const form of forms) {
    const selection = options.v2Backends && registeredBackend(options.v2Backends, form.form);
    const kind = selection?.kind;
    const v2 = selection?.backend;
    const liveObserve =
      options.v2Observers &&
      (options.v2Observers[form.form] || (kind && options.v2Observers[kind]));
    if (v2) {
      if (typeof liveObserve !== "function")
        throw new TypeError(`Missing live Takoform v1 observer for ${form.form}`);
      byForm.set(form.form, adaptV2BackendToV1(v2, { observe: liveObserve }));
    } else if (simulated) {
      byForm.set(form.form, simulated);
    } else {
      throw new TypeError(`Missing real Takoform v1 backend for ${form.form}`);
    }
  }
  const select = (form: string): TakoformV1FormBackend => {
    const backend = byForm.get(form);
    if (!backend) throw new TypeError("No backend for retained Resource Form");
    return backend;
  };
  const supportsTargetFencing =
    forms.length > 0 &&
    forms.every((form) => byForm.get(form.form)?.supportsTargetFencing === true);
  return {
    ...(supportsTargetFencing && { supportsTargetFencing: true }),
    create: (context) => select(context.resource.form).create(context),
    update: (context) => select(context.resource.form).update(context),
    delete: (context) => select(context.resource.form).delete(context),
    reconcile: (context) => select(context.resource.form).reconcile(context),
    observe: (context) => select(context.resource.form).observe(context),
  } satisfies TakoformV1FormBackend;
}

/** The request principal object carries current key scopes; direct sessions recheck owner status. */
export function createTakoformV1AccountAccess(
  accounts: AccountAccess,
  consoleOrigin?: string,
  publicOrigin?: string,
): TakoformV1PrincipalAuth {
  const actorsByRequest = new WeakMap<PrincipalInfo, Actor>();
  return {
    async authenticate(request) {
      let actor: Awaited<ReturnType<AccountAccess["authenticate"]>>;
      try {
        actor = await accounts.authenticate(
          requestAuthorization(request, consoleOrigin, publicOrigin),
        );
      } catch (error) {
        if (
          error instanceof AuthError &&
          (error.code === "account_suspended" || error.code === "organization_suspended")
        ) {
          throw forbidden({ detail: error.code });
        }
        throw error;
      }
      if (!actor) return null;
      let organizationId: string;
      if (actor.kind === "api_key") {
        if (!actor.organizationId) return null;
        if (
          ![
            "resources:read",
            "resources:write",
            "wallet:read",
            "wallet:write",
            "payments:write",
            "usage:read",
          ].some((scope) => grants(actor.scopes, scope as (typeof actor.scopes)[number]))
        )
          return null;
        organizationId = actor.organizationId;
      } else {
        const selected = request.headers.get("takoform-organization");
        if (!selected) return null;
        try {
          await accounts.requireOwner(actor, selected);
        } catch (error) {
          if (error instanceof AuthError) {
            if (error.code === "not_found") return null;
            if (error.code === "account_suspended" || error.code === "organization_suspended") {
              throw forbidden({ detail: error.code });
            }
          }
          throw error;
        }
        organizationId = selected;
      }
      const principal: PrincipalInfo = {
        principal: `org:${organizationId}`,
        label: null,
        actor: actor.kind === "api_key" ? actor.hostPrincipalId : actor.principalId,
      };
      actorsByRequest.set(principal, actor);
      return principal;
    },
    async authorize(principal, action) {
      if (!principal.principal.startsWith("org:")) return false;
      const organizationId = principal.principal.slice(4);
      if (!organizationId) return false;
      const actor = actorsByRequest.get(principal);
      if (!actor) {
        if (!principal.sessionId || !principal.actor) return false;
        try {
          await accounts.requireOwner(
            {
              principalId: principal.actor,
              hostPrincipalId: principal.actor,
              kind: "session",
              scopes: [],
            },
            organizationId,
          );
        } catch (error) {
          if (error instanceof AuthError) {
            if (error.code === "not_found") return false;
            if (error.code === "account_suspended" || error.code === "organization_suspended") {
              throw forbidden({ detail: error.code });
            }
          }
          throw error;
        }
        return true;
      }
      if (actor.kind === "session") return true;
      const has = (scope: (typeof actor.scopes)[number]) => grants(actor.scopes, scope);
      const canWriteMethod = (method: string | undefined) => {
        if (method === TAKOFORM_V1_PAYMENT_METHODS.orgWallet) return has("wallet:write");
        if (method === TAKOFORM_V1_PAYMENT_METHODS.stripeCheckout) return has("payments:write");
        return has("wallet:write") && has("payments:write");
      };
      switch (action.kind) {
        case "resource.read":
        case "operation.read":
          return has("resources:read");
        case "resource.reference":
          return has(action.mutatesTarget ? "resources:write" : "resources:read");
        case "resource.create":
        case "resource.update":
        case "resource.delete":
          return has("resources:write");
        case "allowance.read":
          return has("wallet:read") || canWriteMethod(action.allowance.method);
        case "billing.read":
          return has("wallet:read");
        case "allowance.create":
          return canWriteMethod(action.method);
        case "allowance.fund":
        case "allowance.close":
          return canWriteMethod(action.allowance.method);
        case "allowance.charge":
          return has("wallet:write");
        case "session.list":
        case "session.revoke":
          return false;
      }
    },
  };
}

/** Builds one durable v1 authority and its HTTP transport. The caller applies its schema separately. */
export function createTakoformV1Host(options: TakoformV1HostOptions) {
  const baseUrl = baseUrlFrom(options);
  if (!parseBaseUrl(baseUrl, { allowLoopbackHttp: options.allowLoopbackHttp === true }))
    throw new TypeError("Invalid Takoform v1 baseUrl");
  if (options.privateInputs === true && !options.privateInputsSealKey)
    throw new TypeError("Private inputs require a durable seal key");
  if (options.auth && options.accounts) throw new TypeError("Select auth or accounts");
  const noAuth = options.authentication?.schemes.length === 0;
  if (options.unauthenticatedPrincipal && !noAuth)
    throw new TypeError("unauthenticatedPrincipal requires empty authentication schemes");
  const localPrincipal = options.unauthenticatedPrincipal ?? { principal: "local", label: null };
  const host = new URL(baseUrl).hostname;
  const localOnly = host === "localhost" || host === "127.0.0.1" || host === "[::1]";
  if (noAuth && !options.auth && !options.accounts && !localOnly)
    throw new TypeError("Credential-free Host requires a loopback origin");
  if (noAuth && (!localPrincipal.principal || localPrincipal.sessionId))
    throw new TypeError("Invalid credential-free Principal");
  const callerAuth =
    options.auth ??
    (options.accounts &&
      createTakoformV1AccountAccess(
        options.accounts,
        options.consoleOrigin,
        new URL(baseUrl).origin,
      )) ??
    (noAuth
      ? ({
          authenticate: async () => localPrincipal,
          authorize: async () => true,
        } satisfies TakoformV1PrincipalAuth)
      : undefined);
  if (!callerAuth) throw new TypeError("Takoform v1 requires a caller authentication authority");
  const registry = options.v2Backends;
  const forms =
    options.forms ??
    listEdgeFormDefinitions().filter(
      ({ form }) =>
        options.backend ||
        options.simulateMissingBackends ||
        (registry && registeredBackend(registry, form).backend),
    );
  const allForms = [...forms, ...(options.retiredForms ?? [])];
  const backend = backendFrom(options, allForms);
  let hasRealBackend = options.backend !== undefined;
  const identityByForm = new Map<string, string>();
  if (registry)
    for (const form of allForms) {
      const { backend: selected } = registeredBackend(registry, form.form);
      if (selected && (!selected.id || !selected.targetKey))
        throw new TypeError(`Invalid v2 backend identity for ${form.form}`);
      if (selected) hasRealBackend = true;
      identityByForm.set(
        form.form,
        selected ? JSON.stringify(["v2", selected.id, selected.targetKey]) : "simulated:edge-v1",
      );
    }
  if (
    hasRealBackend &&
    options.autoExecute !== false &&
    typeof options.ensureOperationAlarm !== "function"
  )
    throw new TypeError("An automatically executing Host requires ensureOperationAlarm");
  const backendId =
    options.backendId ??
    (registry
      ? (form: string) => identityByForm.get(form) ?? "unavailable:form"
      : options.simulateMissingBackends
        ? "simulated:edge-v1"
        : "default");
  const clock = options.clock;
  const store = createTakoformV1Store({
    sql: options.sql,
    cursorKey: options.cursorKey,
    useDbClock: clock === undefined,
    ...(options.privateInputsSealKey && { privateInputsSealKey: options.privateInputsSealKey }),
    ...(clock && { nowMs: () => clock().getTime() }),
  });
  const limits = {
    ...options.limits,
    ...(options.maxPageSize !== undefined && { maxPageSize: options.maxPageSize }),
    ...(options.maxRequestBytes !== undefined && { maxRequestBytes: options.maxRequestBytes }),
    ...(options.replayWindowSeconds !== undefined && {
      replayWindowSeconds: options.replayWindowSeconds,
    }),
    ...(options.operationTimeoutSeconds !== undefined && {
      operationTimeoutSeconds: options.operationTimeoutSeconds,
    }),
  };
  const usageDelayLimitSeconds = options.usageDelayLimitSeconds ?? 3600;
  const reconcileLimitSeconds = options.reconcileLimitSeconds ?? 300;
  const orgBilling =
    options.orgBilling && "ledger" in options.orgBilling
      ? createTakoserverOrgWalletRailDeps({
          sql: options.sql,
          ...(clock && { clock }),
          orgBilling: options.orgBilling.billing,
          ledger: options.orgBilling.ledger,
          pricingRevision: options.orgBilling.pricingRevision,
          ...(options.orgBilling.settlementBufferSeconds !== undefined && {
            settlementBufferSeconds: options.orgBilling.settlementBufferSeconds,
          }),
        })
      : options.orgBilling;
  const walletBuffer = orgBilling?.settlementBufferSeconds ?? 0;
  if (!Number.isSafeInteger(walletBuffer) || walletBuffer < 0)
    throw new RangeError("Wallet settlementBufferSeconds must be a nonnegative integer.");
  const rails = [
    ...(options.paymentRails ?? []),
    ...(orgBilling
      ? [
          createOrgWalletPaymentRailAdapter({
            ...orgBilling,
            settlementBufferSeconds: Math.max(
              walletBuffer,
              usageDelayLimitSeconds,
              reconcileLimitSeconds,
            ),
          }),
        ]
      : []),
    ...(options.stripeCheckout
      ? [createStripeCheckoutPaymentRailAdapter(options.stripeCheckout)]
      : []),
  ];
  const settlementEnabled =
    options.enableSettlement ??
    (options.pricingConfig !== undefined || options.offerings !== undefined || rails.length > 0);
  if (!settlementEnabled && (options.pricingConfig || options.offerings || rails.length))
    throw new TypeError("Settlement inputs require enableSettlement");
  if (options.pricingConfig && options.offerings)
    throw new TypeError("Choose pricingConfig or explicit offerings");
  if (settlementEnabled && !options.termsUrl)
    throw new TypeError("Settlement requires a public termsUrl");
  const termsUrl = options.termsUrl;
  const offerings =
    options.offerings ??
    (options.pricingConfig
      ? buildTakoserverEdgeOfferings(options.pricingConfig, {
          termsUrl: termsUrl ?? "",
          acceptedMethods: rails.map((rail) => rail.support.method),
          ...(options.exitGraceSeconds !== undefined && {
            exitGraceSeconds: options.exitGraceSeconds,
          }),
        })
          .filter((offering) => forms.some((form) => form.form === offering.form))
          .map((offering) => ({ ...offering, taxMode: options.taxMode ?? offering.taxMode }))
      : []);
  const settlement = settlementEnabled
    ? createTakoformV1SettlementEngine({
        store,
        sql: options.sql,
        cursorKey: options.cursorKey,
        auth: callerAuth,
        ...(options.clock && { clock: options.clock }),
        offerings,
        ...(options.historicalOfferings && { historicalOfferings: options.historicalOfferings }),
        paymentRails: rails,
        ...(options.retiredPaymentRails && { retiredPaymentRails: options.retiredPaymentRails }),
        forms,
        publicOfferings: options.publicOfferings ?? true,
        termsUrl: termsUrl ?? "",
        taxMode: options.taxMode ?? "exclusive",
        ...(options.taxRate !== undefined && { taxRate: options.taxRate }),
        ...(options.taxPrecision !== undefined && { taxPrecision: options.taxPrecision }),
        reconcileLimitSeconds,
        usageDelayLimitSeconds,
        ...(limits.maxPageSize !== undefined && { maxPageSize: limits.maxPageSize }),
        ...(limits.replayWindowSeconds !== undefined && {
          replayWindowSeconds: limits.replayWindowSeconds,
        }),
        ...(options.isIncludedEligible && { isIncludedEligible: options.isIncludedEligible }),
        ...(options.meteringDrained && { meteringDrained: options.meteringDrained }),
        ...(options.refundAfterRailFees && { refundAfterRailFees: options.refundAfterRailFees }),
        ...(options.freeTierMonthlyRollover && {
          freeTierMonthlyRollover: options.freeTierMonthlyRollover,
        }),
      })
    : undefined;
  let core!: ReturnType<typeof createTakoformV1CoreEngine>;
  const auth: TakoformV1PrincipalAuth = {
    authenticate: async (request) => {
      const bearer = /^Bearer ([A-Za-z0-9._~+/-]+=*)$/iu.exec(
        request.headers.get("authorization") ?? "",
      );
      if (bearer?.[1]) {
        const direct = await core.authenticateLoginToken(bearer[1]);
        if (direct) {
          if (options.accounts) {
            if (!direct.principal.startsWith("org:") || !direct.actor) return null;
            try {
              await options.accounts.requireOwner(
                {
                  principalId: direct.actor,
                  hostPrincipalId: direct.actor,
                  kind: "session",
                  scopes: [],
                },
                direct.principal.slice(4),
              );
            } catch (error) {
              if (error instanceof AuthError) {
                if (error.code === "not_found") return null;
                if (error.code === "account_suspended" || error.code === "organization_suspended") {
                  throw forbidden({ detail: error.code });
                }
              }
              throw error;
            }
          }
          return direct;
        }
      }
      return callerAuth.authenticate(request);
    },
    authorize: (principal, action) => callerAuth.authorize(principal, action),
  };
  const now = () => clock?.().getTime() ?? Date.now();
  const ensureAlarm = options.ensureOperationAlarm;
  const scheduleAlarm = async (deadline: number) => {
    if (!ensureAlarm) return;
    try {
      await ensureAlarm(deadline);
    } catch (error) {
      options.onBackgroundError?.(error);
      throw temporarilyUnavailable({ retryAfter: 1 });
    }
  };
  core = createTakoformV1CoreEngine({
    store,
    sql: options.sql,
    objects: options.objects,
    backend,
    backendId,
    forms,
    ...(options.retiredForms && { retiredForms: options.retiredForms }),
    authorize: auth.authorize,
    ...(options.clock && { clock: options.clock }),
    cursorKey: options.cursorKey,
    ...(settlement && { settlement }),
    baseUrl,
    ...(options.name !== undefined && { name: options.name }),
    ...(options.documentation !== undefined && { documentation: options.documentation }),
    ...(options.authentication && { authentication: options.authentication }),
    ...(options.publicForms !== undefined && { publicForms: options.publicForms }),
    privateInputs: options.privateInputs ?? Boolean(options.privateInputsSealKey),
    ...(options.login !== undefined && { login: options.login }),
    ...(options.allowLoopbackHttp !== undefined && {
      allowLoopbackHttp: options.allowLoopbackHttp,
    }),
    ...(options.login === true
      ? { verificationUrl: options.verificationUrl ?? `${baseUrl}/login/approve` }
      : options.verificationUrl !== undefined
        ? { verificationUrl: options.verificationUrl }
        : {}),
    ...(options.loginTtlSeconds !== undefined && { loginTtlSeconds: options.loginTtlSeconds }),
    ...(options.pollIntervalSeconds !== undefined && {
      pollIntervalSeconds: options.pollIntervalSeconds,
    }),
    limits,
    ...(options.privateInputsTtlSeconds !== undefined && {
      privateInputsTtlSeconds: options.privateInputsTtlSeconds,
    }),
    ...(options.leaseMs !== undefined && { leaseMs: options.leaseMs }),
    ...(options.maxRunWallClockMs !== undefined && {
      maxRunWallClockMs: options.maxRunWallClockMs,
    }),
    ...(options.resourceQuotas !== undefined && { resourceQuotas: options.resourceQuotas }),
    // Register recovery before the admission commit. Even if a request dies
    // after commit and before its immediate wake, the idle sweep will see it.
    ...(ensureAlarm &&
      options.autoExecute !== false && {
        beforeOperation: () => scheduleAlarm(now() + OPERATION_IDLE_SWEEP_MS),
      }),
    autoExecute: false,
  } satisfies TakoformV1CoreEngineOptions);
  const discovery = core.getDiscovery();
  const federatedLogin =
    discovery.login &&
    options.accounts &&
    options.federatedLoginIssuers &&
    options.federatedLoginIssuers.length > 0
      ? createTakoformV1FederatedLoginHandler({
          issuers: options.federatedLoginIssuers,
          sql: options.sql,
          core,
          accounts: options.accounts,
          ...(settlement && { settlement }),
          ...(clock && { clock }),
          ...(options.federatedLoginFetch && { fetch: options.federatedLoginFetch }),
        })
      : undefined;
  const routes = createTakoformV1Routes({
    core,
    baseUrl,
    auth,
    accountSessionAuth: options.accounts !== undefined,
    ...(settlement && { settlement }),
    ...(federatedLogin && { federatedLogin }),
    ...(options.allowedOrigins && { allowedOrigins: options.allowedOrigins }),
  });
  const approvalUrl = options.verificationUrl ?? `${baseUrl}/login/approve`;
  const approval =
    discovery.login &&
    options.loginApproval !== false &&
    (options.accounts || options.authenticateBrowser) &&
    approvalUrl === `${baseUrl}/login/approve`
      ? createTakoformV1LoginApproval({
          baseUrl,
          cursorKey: options.cursorKey,
          sql: options.sql,
          store,
          core,
          ...(clock && { clock }),
          ...(options.accounts && { accounts: options.accounts }),
          ...(options.authenticateBrowser && { authenticateBrowser: options.authenticateBrowser }),
          ...(options.signInPath !== undefined && { signInPath: options.signInPath }),
        })
      : undefined;
  let inFlight: Promise<number> | null = null;
  const drain = (limit = 100): Promise<number> => {
    if (inFlight) return inFlight;
    const work = core.drainPendingOperations(limit);
    inFlight = work;
    void work
      .finally(() => {
        if (inFlight === work) inFlight = null;
      })
      .catch(() => undefined);
    return work;
  };
  const armNext = async () => {
    if (!ensureAlarm) return;
    // The claim index sorts NULL (undispatched work) before expiring/retry leases.
    const [pending] = await options.sql.query(
      "SELECT lease_until_ms FROM tf_v1_operations WHERE status='pending' ORDER BY lease_until_ms LIMIT 1",
    );
    if (!pending) return;
    const time = now();
    const due = pending.lease_until_ms;
    await scheduleAlarm(typeof due === "number" ? Math.max(time, due) : time);
  };
  const drainAndArm = async (operationLimit: number) => {
    // Bound each durable delivery. The next due row drives the following alarm,
    // including an expired lease left by a different or interrupted isolate.
    const count = await drain(operationLimit);
    await armNext();
    return count;
  };
  const alarm = async (operationLimit = options.ensureOperationAlarm ? 1 : 100) => {
    const [operations, allowances] = await Promise.allSettled([
      drainAndArm(operationLimit),
      settlement?.reconcilePendingAllowances(),
    ]);
    const [gc] = await Promise.allSettled([store.gcExpiredState(now(), 256)]);
    const failures = [operations, allowances, gc].flatMap((result) =>
      result?.status === "rejected" ? [result.reason] : [],
    );
    if (failures.length > 0)
      throw new AggregateError(
        failures,
        "Takoform v1 operation, allowance reconciliation, or GC failed",
      );
    return operations.status === "fulfilled" ? operations.value : 0;
  };
  let pendingWake = false;
  let pump: Promise<void> | null = null;
  const schedule = (): Promise<void> => {
    pendingWake = true;
    if (pump) return pump;
    const work = Promise.resolve().then(async () => {
      while (pendingWake) {
        pendingWake = false;
        if (options.ensureOperationAlarm) await drainAndArm(1);
        else {
          let count: number;
          do {
            count = await drain(100);
          } while (count === 100);
        }
      }
    });
    pump = work.finally(() => {
      pump = null;
    });
    void pump.catch((error) => options.onBackgroundError?.(error));
    return pump;
  };
  const wake = async (waitUntil?: (work: Promise<void>) => void) => {
    if (options.autoExecute === false) return;
    // Before acknowledging acceptance, arrange a wake independent of this isolate.
    // A client can retry with the same key after a scheduler outage.
    await armNext();
    const work = schedule();
    (waitUntil ?? options.waitUntil)?.(work);
  };
  const pathname = new URL(baseUrl).pathname;
  const basePath = pathname === "/" ? "" : pathname;
  const fetchOrNull = async (
    request: Request,
    externalWake?: () => void,
  ): Promise<Response | null> => {
    const path = new URL(request.url).pathname;
    if (path !== "/.well-known/takoform" && path !== basePath && !path.startsWith(`${basePath}/`))
      return null;
    const approvalResponse = await approval?.fetchOrNull(request);
    if (approvalResponse) return approvalResponse;
    // The routes await recovery scheduling before acknowledging a Resource
    // mutation. A request-local wake can then drive the committed work.
    // On an authenticated GET /operations/{id} whose operation is still pending,
    // also trigger externalWake non-blockingly so a cooperatively yielded or
    // crash-recovered operation resumes immediately in a fresh waitUntil slice.
    let pendingOperationPolled = false;
    const response = await routes.fetch(
      request,
      externalWake ? armNext : () => wake(),
      externalWake
        ? {
            onPendingOperationPoll: () => {
              pendingOperationPolled = true;
            },
          }
        : undefined,
    );
    if (
      externalWake &&
      ((response.status === 202 && !["GET", "HEAD", "OPTIONS"].includes(request.method)) ||
        (pendingOperationPolled && response.status === 200 && request.method === "GET"))
    ) {
      try {
        externalWake();
      } catch (error) {
        options.onBackgroundError?.(error);
      }
    }
    return response;
  };
  const activeFormUrls = Object.freeze(forms.map((form) => form.form));
  return {
    basePath,
    forms: activeFormUrls,
    fetchOrNull,
    async fetch(request: Request, context?: unknown) {
      const approvalResponse = await approval?.fetchOrNull(request);
      if (approvalResponse) return approvalResponse;
      const workerContext =
        context &&
        typeof context === "object" &&
        "waitUntil" in context &&
        typeof context.waitUntil === "function"
          ? (context as { waitUntil(work: Promise<void>): void })
          : undefined;
      return routes.fetch(request, () => wake(workerContext?.waitUntil.bind(workerContext)));
    },
    runNext: () => core.runNext(),
    drain,
    alarm,
    discovery,
    core,
    settlement,
    store,
  };
}

/** Concrete application composition for an embedder that supplies durable ports. */
export function createTakoformV1Application(options: TakoformV1HostOptions) {
  if (
    options.login === true &&
    (options.loginApproval === false || (!options.accounts && !options.authenticateBrowser)) &&
    !options.verificationUrl
  )
    throw new TypeError("Direct login requires a browser approval authority or verification URL");
  return createTakoformV1Host(options);
}
