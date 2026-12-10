// biome-ignore assist/source/organizeImports: Load the retained Host in its original dependency initialization order.
import { createAccountSsr, type TakoformV1AccountConsole } from "./account-ssr.ts";
import type { AiGateway } from "./ai-port.ts";
import { createAppMaintenanceTick, type TickReport } from "./app-maintenance.ts";
import {
  type ArtifactConsumerProviderReader,
  createArtifactConsumerRepair,
} from "./artifact-consumer-repair.ts";
import { createAttachmentService, createAttachmentStore } from "./attachments.ts";
import {
  createAccounts,
  createApiKeyAdministration,
  createSingleUseCredentials,
  type ExternalIdentityVerifier,
  grants,
  type IdentityProviderDescriptor,
} from "./auth.ts";
import {
  type BillingConfig,
  parseBillingConfig,
  selectCurrentBillingConfig,
} from "./billing-config.ts";
import { createCatalog, type Offering } from "./catalog.ts";
import { CONTAINER_CONTRACT, V2_CONTAINER_F2_FORM } from "./container-contract.ts";
import { type Checkout, createControlRoutes } from "./control.ts";
import { createDataAiRoutes } from "./data-ai.ts";
import type { HostedBrowserBillingRpcSupplier } from "./financial-hosted-browser-rpc.ts";
import {
  assertHostedBillingComposition,
  type HostedBillingComposition,
  type HostedBillingStatus,
  hostedSharedWorkspaceAuthority,
} from "./hosted-billing-composition.ts";
import {
  createIntegrationE2eCredentialAuthority,
  type IntegrationE2eCredentialAuthorityConfig,
  resolveIntegrationE2eCredentialAuthorityConfig,
} from "./integration-e2e-credential-authority.ts";
import {
  createIntegrationOrganizationBootstrap,
  type IntegrationOrganizationBootstrapConfig,
  resolveIntegrationOrganizationBootstrapConfig,
} from "./integration-organization-bootstrap.ts";
import {
  createLedger,
  type FundingSettlementVerifier,
  stripeRefundSource,
  type UsageWarningPreparer,
} from "./ledger.ts";
import { createMetering, type MeteringRates } from "./metering.ts";
import { minorToMicros } from "./money.ts";
import type {
  OperatorAbuseControlVerifier,
  OperatorPaymentsReconcileVerifier,
} from "./operator-credentials.ts";
import {
  clearSuspension,
  readSuspension,
  revokeSubjectCredentials,
  writeSuspension,
} from "./suspension.ts";
import { createOrgBilling, type OrgBilling } from "./org-billing.ts";
import { type MidMonthFreeGrant, orgUsageSummaryReadStatement } from "./org-usage-summary.ts";
import {
  createFundingCredit,
  type FundingReconcileReport,
  type PaymentEventContext,
  type PaymentEvents,
} from "./payment-events.ts";
import type { Clock, ObjectStore, ObjectStoreAccess, Sql } from "./ports.ts";
import { createProviderDriver, createProviderFormAvailability } from "./provider-driver.ts";
import { createProviderMetering } from "./provider-metering.ts";
import type { ProviderPack } from "./provider-pack.ts";
import type { Provider } from "./provider-port.ts";
import { createReseller } from "./reseller.ts";
import type { ResourceDeploymentStore } from "./resource-deployments.ts";
import { createResourceDeploymentStore } from "./resource-deployments.ts";
import {
  createResourceMigrationService,
  createResourceMigrationStore,
} from "./resource-migrations.ts";
import { type CreateRequestRateLimiterOptions, createRequestRateLimiter } from "./rate-limit.ts";
import { createRouter, type Router } from "./router.ts";
import type { RuntimeInputAuthority } from "./runtime-input-preparations.ts";
import { SHARED_AUTH_STAGING_PROFILE } from "./shared-auth-oidc-client.ts";
import type { BillingPortal } from "./stripe-settlement.ts";
import {
  type ArtifactReconciler,
  createTakoformArtifactReconciler,
} from "./takoform/artifacts/reconciler.ts";
import { createTakoformArtifacts } from "./takoform/artifacts/transport.ts";
import { installedBindings } from "./takoform/bindings.ts";
import { createTakoformEngine } from "./takoform/engine.ts";
import { installedForms, sameFormRef } from "./takoform/forms.ts";
import type { RetainedHostPorts } from "./app-retained-host.ts";
import { createAppRetainedHost } from "./app-retained-host.ts";
import type { CreateTakoformHostOptions } from "./takoform/host.ts";
import { createDeferredOperations } from "./takoform/operations.ts";
import { createTakoformRoutes, DEFAULT_TAKOFORM_ROUTES } from "./takoform/routes.ts";
import type { TakoformStore } from "./takoform/store.ts";
import { createTakoformStore } from "./takoform/store.ts";
import type {
  InstalledTakoformBinding,
  InstalledTakoformForm,
  TakoformFormAvailabilityResolver,
  TakoformHost,
  TakoformHostResourceScope,
  TakoformResourceDriver,
} from "./takoform/types.ts";
import { TakoformHostError } from "./takoform/types.ts";
import type { TakoformV1ApplicationConfig } from "./takoform-v1/config.ts";
import { createTakoformV1Application, type TakoformV1HostOptions } from "./takoform-v1/host.ts";
import {
  createTakoserverFreeTierMonthlyRollover,
  createTakoserverStripeCheckoutRailDeps,
} from "./takoform-v1/org-wallet-bridge.ts";
import { TakoformV1Error } from "./takoform-v1/problem.ts";
import { canonicalDeterministicJson, sha256Hex } from "./takoform-v1/validation.ts";
import {
  createTakoformV2Application,
  type V2OperatorArtifactSourceFactory,
  type V2OperatorFormFactory,
  type V2OperatorFormSelectionFactory,
} from "./takoform-v2/application.ts";
import type { V2ApplicationConfig } from "./takoform-v2/config.ts";
import type {
  V2HostAcceptance,
  V2HostAcceptanceContext,
  V2HostAcceptanceScope,
  V2HostDeleteAcceptanceContext,
} from "./takoform-v2/host-acceptance.ts";
import type { V2PrivateInputCustody } from "./takoform-v2/private-inputs.ts";
import type { V2Operation } from "./takoform-v2/types.ts";
import { tenantRunPrincipalId } from "./tenant-run-principal.ts";
import {
  createTokenService,
  type SigningKey,
  type TakoformTenantRunTokenClaims,
  type TenantRunCredentialAdmission,
  type TenantRunCredentialIssuance,
  TokenError,
} from "./token.ts";
import {
  assertSharedOriginCarrier,
  createWorkerEndpointOriginReservations,
  type WorkerEndpointOriginReservations,
} from "./worker-endpoint-origin-reservations.ts";
import {
  createWorkerEndpointOriginV2Acceptance,
  createWorkerEndpointOriginV2FormRouteAcceptance,
} from "./worker-endpoint-origin-v2-acceptance.ts";
import {
  createWorkerRequestConsumers,
  readWorkerRequestConsumers,
  readWorkerRequestFinancialInputs,
  type WorkerRequestAppInputs,
  type WorkerRequestConsumers,
} from "./worker-request-composition.ts";

/**
 * The composition root.
 *
 * This is the only module that knows which concrete pieces the product is made
 * of. Everything below it receives ports; everything above it is an entry that
 * supplies storage and calls `fetch`. Keeping assembly in one place is what
 * lets the same code serve a Cloudflare Worker and a self-hosted server without
 * either of them leaking into the other.
 */

export interface AppPorts extends RetainedHostPorts {
  /** Entry-owned fresh primary request composition; absent preserves ordinary construction. */
  readonly workerRequest?: WorkerRequestAppInputs & {
    /** Original graph opt-in; matching objects and alternate construction inputs are refused. */
    readonly originalConsumers?: WorkerRequestConsumers;
    /** Internal native-qualified Auth port; accepted only with its SAME original graph. */
    readonly financialAuth?: FinancialAuthConsumerPort;
  };
  /** The exact inventory/deployment stores precomposed for native startup. */
  readonly resourceStores?: AppResourceStoreBundle;
  /** Host-only optional data-plane factory, built against these same canonical ledgers. */
  readonly selfhostEndpointIngressFactory?: (context: {
    readonly store: TakoformStore;
    readonly deployments: ResourceDeploymentStore;
  }) => (request: Request) => Promise<Response | null>;
  readonly identity: ExternalIdentityVerifier;
  /** Optional operator cap on total owned organizations per principal (unset = unlimited). */
  readonly maxOrganizationsPerPrincipal?: number;
  readonly settlement: FundingSettlementVerifier;
  /** Frozen operator tariff; absent keeps the Organization billing API disabled. */
  readonly billingConfig?: BillingConfig;
  /** Set only by an entry with validated Hosted pricing and Stripe schema. */
  readonly hostedPaidFreeExclusion?: boolean;
  /** Prequalified local Hosted wallet policy; its missing payment authority is explicit. */
  readonly hostedBilling?: HostedBillingComposition;
  /** Entry-selected Hosted continuation transport; Control retains request/Owner admission. */
  readonly hostedBrowserBillingRpc?: HostedBrowserBillingRpcSupplier;
  /** Starts a payment, where this deployment can take one. */
  readonly checkout?: Checkout | undefined;
  /** Opens Stripe Billing Portal for an organization that has a Stripe customer record. */
  readonly billingPortal?: BillingPortal | undefined;
  /** Optional fetch override for server-side OIDC token exchanges in `/auth/*` SSR callbacks. */
  readonly oidcFetch?: ((request: Request) => Promise<Response>) | undefined;
  /**
   * Payments learned without the payer returning: the processor's webhook and
   * the reconcile pass. Built here because only this composition owns the
   * ledger and the organizations they credit.
   */
  readonly paymentEvents?: ((context: PaymentEventContext) => PaymentEvents) | undefined;
  /**
   * Verifies the operator's single-use request to run the reconcile pass now.
   * The route is served only together with `paymentEvents`; either absent, it
   * is not served.
   */
  readonly operatorPaymentsReconcile?: OperatorPaymentsReconcileVerifier | undefined;
  /**
   * Verifies offline Ed25519 operator assertions for Day-1 abuse takedown
   * (suspend / unsuspend / status). Absent disables the operator abuse routes.
   */
  readonly operatorAbuseControl?: OperatorAbuseControlVerifier | undefined;
  /** Optional Cloudflare Rate Limiter bindings and/or per-isolate fallback rules. */
  readonly rateLimits?: CreateRequestRateLimiterOptions | undefined;
  /**
   * Lets concurrent callers join one in-flight reconcile pass. Only a
   * long-lived process whose pending I/O outlives the request that started it
   * may set this (the Bun Host). A Worker leaves it unset, so no invocation
   * ever awaits I/O begun in another request's context.
   */
  readonly shareReconcilePass?: boolean | undefined;
  /** What data costs here. Absent means measured and not charged. */
  readonly meteringRates?: MeteringRates | undefined;
  /** OpenAI-compatible inference backend. Absent keeps the AI route unavailable. */
  readonly ai?: AiGateway;
  /** Enabling v1 requires durable keys and an explicitly composed backend. */
  readonly v1?: TakoformV1ApplicationConfig;
  readonly v1Forms?: TakoformV1HostOptions["forms"];
  readonly v1Backends?: TakoformV1HostOptions["v2Backends"];
  readonly v1Observers?: TakoformV1HostOptions["v2Observers"];
  /** The app owns the durable journal and wallet credit for operator-selected Checkout. */
  readonly v1PaymentRails?:
    | NonNullable<TakoformV1HostOptions["paymentRails"]>
    | {
        readonly stripeCheckout: Pick<
          NonNullable<TakoformV1HostOptions["stripeCheckout"]>,
          "stripe" | "successUrl" | "cancelUrl"
        >;
        readonly paymentRails?: NonNullable<TakoformV1HostOptions["paymentRails"]>;
      };
  readonly v1PricingConfig?: TakoformV1HostOptions["pricingConfig"];
  readonly v1SimulateMissingBackends?: true;
  readonly v1EnsureOperationAlarm?: TakoformV1HostOptions["ensureOperationAlarm"];
  readonly v1MaxRunWallClockMs?: TakoformV1HostOptions["maxRunWallClockMs"];
  /** Optional operator-allowlisted trusted OIDC issuers for `POST {basePath}/login/federated`. */
  readonly v1FederatedLoginIssuers?: TakoformV1HostOptions["federatedLoginIssuers"];
  /** Optional fetch override for federated OIDC JWKS retrieval (primarily for tests). */
  readonly v1FederatedLoginFetch?: TakoformV1HostOptions["federatedLoginFetch"];
  /** Optional read-only Worker runtime log provider for `/account?tab=resources&logs=<workerUid>`. */
  readonly v1ListWorkerLogs?: TakoformV1AccountConsole["listWorkerLogs"];
  /** Explicit v2 wire identity and supported Form composition; optional when `v1` is configured. */
  readonly v2?: V2ApplicationConfig;
  /** Code-selected complete and retained-only v2 backends on one Host authority. */
  readonly v2FormFactory?: V2OperatorFormFactory;
  /** Code-selected full and retained-only maps; exclusive with v2FormFactory. */
  readonly v2FormSelectionFactory?: V2OperatorFormSelectionFactory;
  /** Code-only fixed staging/direct-Organization compiler selection; omission retains scalar. */
  readonly v2WorkerEndpointOrigin?:
    | (Omit<Parameters<typeof createWorkerEndpointOriginV2Acceptance>[0], "sql"> & {
        readonly kind?: undefined;
      })
    | (Omit<Parameters<typeof createWorkerEndpointOriginV2FormRouteAcceptance>[0], "sql"> & {
        readonly kind: "form-v2@1";
      });
  /** Trusted operator-code Container issuer, bound to this exact Sql before construction. */
  readonly v2ContainerHostAcceptance?: V2HostAcceptance;
  /** Code-selected fresh CREATE/UPDATE policy; absent preserves normal admission. */
  readonly v2AllowFreshCreateAndUpdate?: boolean;
  /** Code-selected source for configured v2 artifact Forms; absent remains held-only. */
  readonly v2ArtifactSourceFactory?: V2OperatorArtifactSourceFactory;
  /** Explicit operator-private v2 keyring; absent disables privateInputs. */
  readonly v2PrivateInputCustody?: V2PrivateInputCustody;
  /** Complete integration-only JIT key authority configuration, or no route. */
  readonly integrationE2eCredentialAuthority?: IntegrationE2eCredentialAuthorityConfig;
  /** Existing-key, integration-only fixed organization bootstrap, or no route. */
  readonly integrationOrganizationBootstrap?: IntegrationOrganizationBootstrapConfig;
  /** One Host-owned service shared by control, provider, and scheduled lifecycle cleanup. */
  readonly runtimeInputs?: RuntimeInputAuthority;
  /** Optional precomposed authority used to close the runtime-input/provider assembly cycle. */
  readonly originReservations?: WorkerEndpointOriginReservations;
  /** Where this deployment's console is served, if it has one. */
  readonly consoleOrigin?: string;
  readonly forms: readonly InstalledTakoformForm[];
  /** Exact portable BindingDefinitions installed by this Host composition. */
  readonly bindings?: readonly InstalledTakoformBinding[];
  /** How a caller may sign in to this deployment. */
  readonly identityProviders?: readonly IdentityProviderDescriptor[];
  /**
   * Backends this deployment can provision on. When present the Takoform lane
   * is driven by them and applies are billed; `driver` then only serves as an
   * explicit override for tests about the Host itself.
   */
  readonly providers?: readonly Provider[];
  /** Capability bundles used for attachments and explicit cross-provider migration. */
  readonly providerPacks?: readonly ProviderPack[];
  readonly driver?: TakoformResourceDriver;
  /** Explicit lifecycle readback override for tests and non-default compositions. */
  readonly artifactConsumerProvider?: ArtifactConsumerProviderReader;
  /** Explicit Host availability policy; production derives one from its provider composition. */
  readonly availability?: TakoformFormAvailabilityResolver;
  readonly offerings: readonly Offering[];
  readonly signingKey?: SigningKey;
  /**
   * Host-specific authority factory. Only the Bun entry supplies it; the
   * public Worker graph retains sponsorship-ledger admission and no signer.
   */
  readonly selfhostTenantRunCredentialAuthority?: (
    originReservations: Pick<WorkerEndpointOriginReservations, "read">,
  ) => TenantRunCredentialAdmission & TenantRunCredentialIssuance;
  readonly clock?: Clock;
  readonly randomId?: () => string;
}

export interface AppResourceStoreBundle {
  readonly inventory: TakoformStore;
  readonly deployments: ResourceDeploymentStore;
}

const resourceStoreOrigins = new WeakMap<AppResourceStoreBundle, { sql: Sql; clock: Clock }>();

/** Constructs the one canonical resource ledger pair for an entry and this app. */
export function createAppResourceStoreBundle(sql: Sql, clock: Clock): AppResourceStoreBundle {
  const bundle = Object.freeze({
    inventory: createTakoformStore(sql, clock),
    deployments: createResourceDeploymentStore(sql, clock),
  });
  resourceStoreOrigins.set(bundle, { sql, clock });
  return bundle;
}

export type { TickReport } from "./app-maintenance.ts";

type TakoformV1Application = ReturnType<typeof createTakoformV1Application>;

function hasAtomicCreate(objects: ObjectStoreAccess): objects is ObjectStore {
  return "create" in objects && typeof objects.create === "function";
}

export interface App {
  readonly fetch: Router;
  readonly takoformV1Host?: TakoformV1Application;
  tickTakoformV1(): ReturnType<TakoformV1Application["runNext"]>;
  drainTakoformV1(): Promise<number>;
  /** Optional lifecycle service for the Organization wallet and usage receipts. */
  readonly orgBilling?: OrgBilling;
  /** Startup callers must surface this declared degradation before offering payments. */
  readonly hostedBilling?: HostedBillingStatus;
  /** Typed operator seam; no maintenance route is mounted on public HTTP. */
  readonly maintenance: {
    readonly artifacts: ArtifactReconciler;
    /** Bounded outbox dispatch; an unavailable transport refuses before claiming delivery. */
    readonly billingWarnings?: Pick<HostedBillingComposition, "dispatchWarnings">;
  };
  /** One pass of background settlement. Safe to call concurrently. */
  tick(): Promise<TickReport>;
  /** Independently scheduled v2 executor; one Operation at most per call. */
  tickTakoformV2(): Promise<V2Operation | null>;
  /**
   * Credits recently settled payments nobody presented; null where payment is
   * off. With `shareReconcilePass`, a concurrent caller joins the pass in flight.
   */
  reconcilePayments(): Promise<FundingReconcileReport | null>;
}

function captureContainerHostAcceptance(
  value: V2HostAcceptance | undefined,
  sql: Sql,
): V2HostAcceptance | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null)
    throw new TypeError("invalid internal Container Host acceptance construction");
  const ownMethod = (name: "assertSql" | "initialOutput" | "prepare" | "prepareDelete") => {
    const descriptor = Object.getOwnPropertyDescriptor(value, name);
    if (
      !descriptor ||
      !Object.hasOwn(descriptor, "value") ||
      typeof descriptor.value !== "function"
    )
      throw new TypeError(`Container Host acceptance requires own ${name} method`);
    return descriptor.value.bind(value);
  };
  const assertSql = ownMethod("assertSql") as V2HostAcceptance["assertSql"];
  const initialOutput = ownMethod("initialOutput") as V2HostAcceptance["initialOutput"];
  const prepare = ownMethod("prepare") as V2HostAcceptance["prepare"];
  const prepareDelete = ownMethod("prepareDelete") as NonNullable<
    V2HostAcceptance["prepareDelete"]
  >;
  assertSql(sql);
  return Object.freeze({ assertSql, initialOutput, prepare, prepareDelete });
}

function composeV2HostAcceptances(
  container: V2HostAcceptance | undefined,
  endpoint: V2HostAcceptance | undefined,
): V2HostAcceptance {
  const attempt = <T>(
    read: () => T,
  ): { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown } => {
    try {
      return { ok: true, value: read() };
    } catch (error) {
      return { ok: false, error };
    }
  };
  const overlap = () => new TypeError("multiple v2 Host acceptances claimed one operation");

  return Object.freeze({
    assertSql(sql: Sql) {
      const containerCheck = attempt(() => container?.assertSql(sql));
      const endpointCheck = attempt(() => endpoint?.assertSql(sql));
      if (!containerCheck.ok) throw containerCheck.error;
      if (!endpointCheck.ok) throw endpointCheck.error;
    },
    initialOutput(scope: V2HostAcceptanceScope) {
      if (container === undefined) return endpoint?.initialOutput(scope);
      if (endpoint === undefined) return container.initialOutput(scope);
      const containerOutput = attempt(() => container.initialOutput(scope));
      const endpointOutput = attempt(() => endpoint.initialOutput(scope));
      if (!containerOutput.ok) throw containerOutput.error;
      if (!endpointOutput.ok) throw endpointOutput.error;
      if (containerOutput.value !== undefined && endpointOutput.value !== undefined)
        throw overlap();
      return containerOutput.value !== undefined ? containerOutput.value : endpointOutput.value;
    },
    prepare(context: V2HostAcceptanceContext) {
      if (container === undefined) return endpoint?.prepare(context);
      if (endpoint === undefined) return container.prepare(context);
      // A true omission stays synchronous: the Store uses it to choose the
      // ordinary batch. When either issuer participates, settle both before
      // returning the original branded preparation to the Store.
      const containerStart = attempt(() => container.prepare(context));
      const endpointStart = attempt(() => endpoint.prepare(context));
      const containerPreparing = containerStart.ok ? containerStart.value : undefined;
      const endpointPreparing = endpointStart.ok ? endpointStart.value : undefined;
      if (containerPreparing === undefined && endpointPreparing === undefined) {
        if (!containerStart.ok) throw containerStart.error;
        if (!endpointStart.ok) throw endpointStart.error;
        return undefined;
      }
      return Promise.allSettled([containerPreparing, endpointPreparing] as const).then(
        ([containerResult, endpointResult]) => {
          if (
            containerResult.status === "fulfilled" &&
            endpointResult.status === "fulfilled" &&
            containerResult.value !== undefined &&
            endpointResult.value !== undefined
          )
            throw overlap();
          if (!containerStart.ok) throw containerStart.error;
          if (!endpointStart.ok) throw endpointStart.error;
          if (containerResult.status === "rejected") throw containerResult.reason;
          if (endpointResult.status === "rejected") throw endpointResult.reason;
          const selected =
            containerResult.value !== undefined ? containerResult.value : endpointResult.value;
          if (selected === undefined)
            throw new TypeError("v2 Host acceptance preparation resolved without a claim");
          return selected;
        },
      );
    },
    prepareDelete(context: V2HostDeleteAcceptanceContext) {
      const canonicalContainer =
        context.form === CONTAINER_CONTRACT.formUrl || context.form === V2_CONTAINER_F2_FORM;
      if (canonicalContainer && container === undefined)
        throw new TypeError("canonical Container DELETE requires its Host issuer");
      // Only an explicit DELETE method participates. Endpoint's generic
      // prepare compiles non-CREATE as UPDATE and must never receive DELETE.
      const containerStart = attempt(() => container?.prepareDelete?.(context));
      const endpointStart = attempt(() => endpoint?.prepareDelete?.(context));
      const containerPreparing = containerStart.ok ? containerStart.value : undefined;
      const endpointPreparing = endpointStart.ok ? endpointStart.value : undefined;
      if (containerPreparing === undefined && endpointPreparing === undefined) {
        if (!containerStart.ok) throw containerStart.error;
        if (!endpointStart.ok) throw endpointStart.error;
        if (canonicalContainer)
          throw new TypeError("canonical Container DELETE requires its own preparation");
        return undefined;
      }
      return Promise.allSettled([containerPreparing, endpointPreparing] as const).then(
        ([containerResult, endpointResult]) => {
          if (
            containerResult.status === "fulfilled" &&
            endpointResult.status === "fulfilled" &&
            containerResult.value !== undefined &&
            endpointResult.value !== undefined
          )
            throw overlap();
          if (!containerStart.ok) throw containerStart.error;
          if (!endpointStart.ok) throw endpointStart.error;
          if (containerResult.status === "rejected") throw containerResult.reason;
          if (endpointResult.status === "rejected") throw endpointResult.reason;
          if (canonicalContainer && containerResult.value === undefined)
            throw new TypeError("canonical Container DELETE requires its own preparation");
          const selected =
            containerResult.value !== undefined ? containerResult.value : endpointResult.value;
          if (selected === undefined)
            throw new TypeError("v2 Host DELETE preparation resolved without a claim");
          return selected;
        },
      );
    },
  });
}

export function buildApp(ports: AppPorts): App {
  // Configuration is validated before any storage capability is constructed or
  // used. Undefined means the route is intentionally absent; partial is fatal.
  const integrationE2eCredentialAuthority = resolveIntegrationE2eCredentialAuthorityConfig(
    ports.integrationE2eCredentialAuthority,
  );
  if (
    integrationE2eCredentialAuthority &&
    ports.publicWorkerVersionId !== integrationE2eCredentialAuthority.publicWorkerVersionId
  ) {
    throw new TypeError(
      "integration E2E credential authority does not match the active Worker Version",
    );
  }
  const integrationOrganizationBootstrap = resolveIntegrationOrganizationBootstrapConfig(
    ports.integrationOrganizationBootstrap,
  );
  if (
    integrationOrganizationBootstrap &&
    (ports.publicOrigin !== integrationOrganizationBootstrap.hostId ||
      ports.publicWorkerVersionId !== integrationOrganizationBootstrap.publicWorkerVersionId)
  ) {
    throw new TypeError("integration organization bootstrap does not match this Host identity");
  }
  // The runtime-input `canonicalPublicOrigin` is an anti-misdirection fence:
  // it is the origin a caller must have addressed for its values to be sealed
  // here. An authority configured against any other origin fences nothing, so
  // the two independent inputs are proved equal at composition rather than
  // assumed equal by convention.
  if (ports.runtimeInputs && ports.runtimeInputs.canonicalPublicOrigin !== ports.publicOrigin) {
    throw new TypeError(
      "runtime input authority origin does not match this deployment's public origin",
    );
  }
  if (ports.v2 === undefined && ports.v1 === undefined) {
    throw new TypeError("buildApp requires either v2 or v1 configuration");
  }
  if (
    ports.v2 === undefined &&
    (ports.v2FormFactory !== undefined ||
      ports.v2FormSelectionFactory !== undefined ||
      ports.v2WorkerEndpointOrigin !== undefined ||
      ports.v2ContainerHostAcceptance !== undefined ||
      ports.v2AllowFreshCreateAndUpdate !== undefined ||
      ports.v2ArtifactSourceFactory !== undefined ||
      ports.v2PrivateInputCustody !== undefined)
  ) {
    throw new TypeError("v2 composition options require v2 configuration");
  }
  const clock = ports.clock ?? (() => new Date());
  const selectedWorkerEndpointOrigin = ports.v2WorkerEndpointOrigin;
  const workerEndpointOriginConstruction =
    selectedWorkerEndpointOrigin === undefined
      ? undefined
      : (() => {
          const sql = ports.sql;
          const { kind, formUrl, backendId, targetKey, ledger } = selectedWorkerEndpointOrigin;
          if (kind !== undefined && kind !== "form-v2@1")
            throw new TypeError("unsupported Worker Endpoint origin construction kind");
          const inputs = { sql, formUrl, backendId, targetKey, ledger };
          return Object.freeze({
            sql,
            shared: kind === "form-v2@1" ? Object.freeze({ kind, ledger }) : undefined,
            acceptance:
              kind === "form-v2@1"
                ? createWorkerEndpointOriginV2FormRouteAcceptance(inputs)
                : createWorkerEndpointOriginV2Acceptance(inputs),
          });
        })();
  if (ports.hostedBilling) {
    assertHostedBillingComposition(ports.hostedBilling, {
      sql: ports.sql,
      clock,
      ...(ports.billingConfig === undefined ? {} : { billingConfig: ports.billingConfig }),
    });
    if (
      ports.checkout !== undefined ||
      ports.paymentEvents !== undefined ||
      ports.billingPortal !== undefined
    ) {
      throw new TypeError(
        "Hosted financial capabilities require the canonical custody and settlement adapter",
      );
    }
  }
  const origin = ports.resourceStores && resourceStoreOrigins.get(ports.resourceStores);
  if (
    ports.resourceStores &&
    (!origin || origin.sql !== ports.sql || origin.clock !== ports.clock)
  ) {
    throw new TypeError("precomposed resource stores do not belong to this app SQL and clock");
  }
  const resourceStores = ports.resourceStores ?? createAppResourceStoreBundle(ports.sql, clock);
  const randomId = ports.randomId ?? (() => crypto.randomUUID().replaceAll("-", ""));
  const artifactReconciler = createTakoformArtifactReconciler({
    sql: ports.sql,
    objects: ports.objects,
    clock,
    randomId,
  });

  const workerRequest = (() => {
    const selectionSlot = Object.getOwnPropertyDescriptor(ports, "workerRequest");
    if (selectionSlot === undefined) return undefined;
    if (!("value" in selectionSlot))
      throw new TypeError("Worker request selection must be an own data property");
    const selected: AppPorts["workerRequest"] = selectionSlot.value;
    if (selected === undefined) return undefined;
    const maxOrgsSlot = Object.getOwnPropertyDescriptor(ports, "maxOrganizationsPerPrincipal");
    if (maxOrgsSlot !== undefined && !("value" in maxOrgsSlot))
      throw new TypeError("maxOrganizationsPerPrincipal must be an own data property");
    if (maxOrgsSlot?.value !== undefined)
      throw new TypeError("maxOrganizationsPerPrincipal is not supported with workerRequest");
    const originalSlot = Object.getOwnPropertyDescriptor(selected, "originalConsumers");
    if (originalSlot !== undefined && !("value" in originalSlot))
      throw new TypeError("original Worker request graph must be an own data property");
    const financialAuthSlot = Object.getOwnPropertyDescriptor(selected, "financialAuth");
    if (financialAuthSlot !== undefined && !("value" in financialAuthSlot))
      throw new TypeError("Worker request Financial Auth port must be an own data property");
    if (financialAuthSlot?.value !== undefined && originalSlot?.value === undefined)
      throw new TypeError("Financial Auth port requires its original Worker request graph");
    if (originalSlot === undefined || originalSlot.value === undefined)
      return createWorkerRequestConsumers({
        ...selected,
        sql: ports.sql,
        identity: ports.identity,
        clock,
        randomId,
        publicOrigin: ports.publicOrigin,
        consoleOrigin: ports.consoleOrigin,
      });
    const connectionSlot = Object.getOwnPropertyDescriptor(selected, "connection");
    const clientSlot = Object.getOwnPropertyDescriptor(selected, "client");
    const realmSlot = Object.getOwnPropertyDescriptor(selected, "realm");
    const sqlSlot = Object.getOwnPropertyDescriptor(ports, "sql");
    const clockSlot = Object.getOwnPropertyDescriptor(ports, "clock");
    const publicOriginSlot = Object.getOwnPropertyDescriptor(ports, "publicOrigin");
    const consoleOriginSlot = Object.getOwnPropertyDescriptor(ports, "consoleOrigin");
    if (
      !connectionSlot ||
      !("value" in connectionSlot) ||
      !clientSlot ||
      !("value" in clientSlot) ||
      !realmSlot ||
      !("value" in realmSlot) ||
      !sqlSlot ||
      !("value" in sqlSlot) ||
      !clockSlot ||
      !("value" in clockSlot) ||
      !publicOriginSlot ||
      !("value" in publicOriginSlot) ||
      !consoleOriginSlot ||
      !("value" in consoleOriginSlot)
    )
      throw new TypeError("original Worker request inputs must be own data properties");
    const connection: WorkerRequestAppInputs["connection"] = connectionSlot.value;
    const client: WorkerRequestAppInputs["client"] = clientSlot.value;
    const realm: WorkerRequestAppInputs["realm"] = realmSlot.value;
    const sql: AppPorts["sql"] = sqlSlot.value;
    const originalConsumers: WorkerRequestConsumers = originalSlot.value;
    const original = readWorkerRequestConsumers(connection);
    const inputs = readWorkerRequestFinancialInputs(connection);
    if (
      originalConsumers !== original ||
      original.sql !== sql ||
      original.client !== client ||
      original.realm !== realm ||
      inputs.sql !== sql ||
      inputs.client !== client ||
      inputs.realm !== realm ||
      inputs.clock !== clock ||
      clockSlot.value !== clock ||
      publicOriginSlot.value !== SHARED_AUTH_STAGING_PROFILE.publicOrigin ||
      consoleOriginSlot.value !== SHARED_AUTH_STAGING_PROFILE.consoleOrigin
    )
      throw new TypeError("original Worker request graph differs from this App");
    if (financialAuthSlot?.value !== undefined)
      assertWorkerRequestFinancialAuthConsumerPort(connection, financialAuthSlot.value);
    return original;
  })();
  const apiKeyAdministration =
    workerRequest?.apiKeyAdministration ??
    createApiKeyAdministration({
      sql: ports.sql,
      clock,
      randomId,
    });
  const accounts =
    workerRequest?.accounts ??
    createAccounts({
      sql: ports.sql,
      identity: ports.identity,
      clock,
      randomId,
      apiKeyAdministration,
      ...(ports.maxOrganizationsPerPrincipal === undefined
        ? {}
        : { maxOrganizationsPerPrincipal: ports.maxOrganizationsPerPrincipal }),
    });
  const v2AllowFreshCreateAndUpdate = ports.v2AllowFreshCreateAndUpdate;
  const takoformV2Host =
    ports.v2 === undefined
      ? {
          fetch: async () => null,
          runNext: async () => null,
        }
      : createTakoformV2Application(
          {
            sql: workerEndpointOriginConstruction?.sql ?? ports.sql,
            objects: ports.objects,
            accounts,
            publicOrigin: ports.publicOrigin,
            ...(ports.consoleOrigin === undefined ? {} : { consoleOrigin: ports.consoleOrigin }),
            config: ports.v2,
            clock,
            ...(v2AllowFreshCreateAndUpdate === undefined
              ? {}
              : { allowFreshCreateAndUpdate: v2AllowFreshCreateAndUpdate }),
            ...(ports.v2FormFactory === undefined ? {} : { formFactory: ports.v2FormFactory }),
            ...(ports.v2FormSelectionFactory === undefined
              ? {}
              : { formSelectionFactory: ports.v2FormSelectionFactory }),
            ...(ports.v2ArtifactSourceFactory === undefined
              ? {}
              : { artifactSourceFactory: ports.v2ArtifactSourceFactory }),
            ...(ports.v2PrivateInputCustody === undefined
              ? {}
              : { privateInputCustody: ports.v2PrivateInputCustody }),
          },
          composeV2HostAcceptances(
            captureContainerHostAcceptance(ports.v2ContainerHostAcceptance, ports.sql),
            workerEndpointOriginConstruction?.acceptance,
          ),
        );
  const integrationE2eCredentialRoute = integrationE2eCredentialAuthority
    ? createIntegrationE2eCredentialAuthority({
        configuration: integrationE2eCredentialAuthority,
        sql: ports.sql,
        clock,
      })
    : null;
  const integrationOrganizationBootstrapRoute = integrationOrganizationBootstrap
    ? createIntegrationOrganizationBootstrap({
        configuration: integrationOrganizationBootstrap,
        sql: ports.sql,
        clock,
      })
    : null;
  const prepareAdmission = ports.hostedBilling?.limitPolicy.prepareAdmission.bind(
    ports.hostedBilling.limitPolicy,
  );
  const allocationAdmissionResolver = prepareAdmission
    ? async (organizationId: string) => {
        if (!orgBilling) throw new TypeError("Hosted wallet lifecycle is unavailable");
        // The same lifecycle mints eligible monthly allowance before the first
        // internal data-plane debit. Ledger.wallet does not resolve admission,
        // and capture/replay retain their original allocations and witnesses.
        await orgBilling.wallet(organizationId);
        return await prepareAdmission(organizationId);
      }
    : undefined;
  const warningPolicy = ports.hostedBilling?.limitPolicy;
  const warningSql = ports.sql;
  const dispatchWarnings =
    ports.hostedBilling?.status.warningDelivery === "configured"
      ? ports.hostedBilling.dispatchWarnings.bind(ports.hostedBilling)
      : undefined;
  const usageWarnings: UsageWarningPreparer | undefined = warningPolicy
    ? async ({ organizationId, instant }) => {
        const month = instant.slice(0, 7);
        const monthStart = `${month}-01T00:00:00.000Z`;
        const revisionRow = (
          await warningSql.query(
            "SELECT config_json FROM org_wallet_pricing_revisions WHERE effective_at <= ? ORDER BY effective_at DESC LIMIT 1",
            [monthStart],
          )
        )[0];
        const monthlyTariff = revisionRow
          ? parseBillingConfig(String(revisionRow.config_json))
          : ports.billingConfig
            ? selectCurrentBillingConfig([ports.billingConfig], monthStart)
            : undefined;
        const snapshotRow = (
          await warningSql.query(
            "SELECT pricing_revision FROM org_wallet_grant_snapshots WHERE org_id = ? AND ref = ? LIMIT 1",
            [organizationId, `free:${organizationId}:${month}`],
          )
        )[0];
        const snapshotRev =
          typeof snapshotRow?.pricing_revision === "string"
            ? snapshotRow.pricing_revision
            : undefined;
        let midMonthTariff: ReturnType<typeof parseBillingConfig>;
        if (snapshotRev !== undefined) {
          const snapRevRow = (
            await warningSql.query(
              `SELECT config_json FROM org_wallet_pricing_revisions
               WHERE revision = ? AND effective_at > ? AND effective_at <= ?
               LIMIT 1`,
              [snapshotRev, monthStart, instant],
            )
          )[0];
          if (snapRevRow) midMonthTariff = parseBillingConfig(String(snapRevRow.config_json));
        }
        if (midMonthTariff === undefined) {
          const currentRow = (
            await warningSql.query(
              "SELECT config_json FROM org_wallet_pricing_revisions WHERE effective_at <= ? ORDER BY effective_at DESC LIMIT 1",
              [instant],
            )
          )[0];
          midMonthTariff = currentRow
            ? parseBillingConfig(String(currentRow.config_json))
            : ports.billingConfig
              ? selectCurrentBillingConfig([ports.billingConfig], instant)
              : undefined;
        }
        const midMonthFreeGrant: MidMonthFreeGrant | undefined =
          midMonthTariff?.freeCreditMidMonthActivation === true &&
          midMonthTariff.freeCreditEligibility === "personal-org-only" &&
          midMonthTariff.freeIncludedMinor > 0
            ? {
                revision: midMonthTariff.revision,
                amountMicros: minorToMicros(midMonthTariff.freeIncludedMinor),
              }
            : undefined;
        const allowZeroFreeGrantSnapshot =
          monthlyTariff?.freeCreditEligibility === "personal-org-only";
        return warningPolicy.warningStatements({
          organizationId,
          instant,
          ...(allowZeroFreeGrantSnapshot ? { allowZeroFreeGrantSnapshot: true } : {}),
          ...(midMonthFreeGrant === undefined ? {} : { midMonthFreeGrant }),
          summaryRead: orgUsageSummaryReadStatement({
            organizationId,
            instant,
            hostedPaidFreeExclusion: true,
            hostedCreditProvenance: true,
            refundSource: await stripeRefundSource(warningSql),
            ...(allowZeroFreeGrantSnapshot ? { allowZeroFreeGrantSnapshot: true } : {}),
            ...(midMonthFreeGrant === undefined ? {} : { midMonthFreeGrant }),
          }),
        });
      }
    : undefined;
  const ledger = createLedger(ports.sql, clock, {
    hostedPaidFreeExclusion:
      ports.hostedBilling !== undefined || ports.hostedPaidFreeExclusion === true,
    ...(allocationAdmissionResolver ? { allocationAdmissionResolver } : {}),
    ...(usageWarnings ? { usageWarnings } : {}),
  });
  const sharedWorkspaceAuthority = ports.hostedBilling
    ? hostedSharedWorkspaceAuthority(ports.hostedBilling)
    : undefined;
  const orgBilling = ports.billingConfig
    ? createOrgBilling({
        sql: ports.sql,
        clock,
        ledger,
        config: ports.billingConfig,
        hostedPaidFreeExclusion:
          ports.hostedBilling !== undefined || ports.hostedPaidFreeExclusion === true,
        ...(ports.hostedBilling
          ? { limitPolicy: ports.hostedBilling.limitPolicy, requireWorkspaceAttribution: true }
          : {}),
        ...(sharedWorkspaceAuthority === undefined ? {} : { sharedWorkspaceAuthority }),
        ...(ports.hostedBilling?.onDemand
          ? { admissionFunding: ports.hostedBilling.onDemand }
          : {}),
      })
    : undefined;
  const v1 = ports.v1;
  let takoformV1Host: TakoformV1Application | undefined;
  if (v1) {
    if (!hasAtomicCreate(ports.objects))
      throw new TypeError("Takoform v1 requires an object store with atomic create");
    const rails = ports.v1PaymentRails;
    const payment =
      rails && "stripeCheckout" in rails
        ? {
            ...(rails.paymentRails && { paymentRails: rails.paymentRails }),
            stripeCheckout: createTakoserverStripeCheckoutRailDeps({
              ...rails.stripeCheckout,
              sql: ports.sql,
              ledger,
              clock,
            }),
          }
        : { ...(rails && { paymentRails: rails }) };
    takoformV1Host = createTakoformV1Application({
      ...v1,
      sql: ports.sql,
      objects: ports.objects,
      accounts,
      ...(ports.clock !== undefined ? { clock: ports.clock } : {}),
      publicOrigin: ports.publicOrigin,
      signInPath: "/account/signin",
      allowLoopbackHttp: new URL(ports.publicOrigin).protocol === "http:",
      ...(ports.consoleOrigin !== undefined && { consoleOrigin: ports.consoleOrigin }),
      ...(ports.v1Forms && { forms: ports.v1Forms }),
      ...(ports.v1Backends && { v2Backends: ports.v1Backends }),
      ...(ports.v1Observers && { v2Observers: ports.v1Observers }),
      ...(ports.v1SimulateMissingBackends && { simulateMissingBackends: true }),
      ...(ports.v1PricingConfig && { pricingConfig: ports.v1PricingConfig }),
      ...payment,
      ...(v1.enableSettlement &&
        !ports.hostedBilling &&
        orgBilling &&
        ports.billingConfig && {
          orgBilling: {
            billing: orgBilling,
            ledger,
            pricingRevision: ports.billingConfig.revision,
          },
        }),
      ...(v1.enableSettlement &&
        orgBilling &&
        ports.billingConfig && {
          freeTierMonthlyRollover: createTakoserverFreeTierMonthlyRollover({
            sql: ports.sql,
            orgBilling,
            billingConfig: ports.billingConfig,
          }),
        }),
      // Without an alarm, the embedding runtime owns progress via request wakes and ticks.
      autoExecute: ports.v1EnsureOperationAlarm !== undefined,
      ...(ports.v1EnsureOperationAlarm && { ensureOperationAlarm: ports.v1EnsureOperationAlarm }),
      ...(ports.v1MaxRunWallClockMs !== undefined && {
        maxRunWallClockMs: ports.v1MaxRunWallClockMs,
      }),
      ...(ports.v1FederatedLoginIssuers !== undefined && {
        federatedLoginIssuers: ports.v1FederatedLoginIssuers,
      }),
      ...(ports.v1FederatedLoginFetch !== undefined && {
        federatedLoginFetch: ports.v1FederatedLoginFetch,
      }),
    });
  }
  const paymentContext: PaymentEventContext = {
    sql: ports.sql,
    clock,
    credit: createFundingCredit({
      ledger,
      organizationExists: async (organizationId) =>
        (await accounts.organization(organizationId)) !== null,
    }),
    creditedFunding: (fundings) => ledger.fundedReferences(fundings),
  };
  const hostedPayments = ports.hostedBilling?.paymentActivation
    ? ports.hostedBilling.createPayments(paymentContext)
    : undefined;
  const paymentEvents = hostedPayments?.events ?? ports.paymentEvents?.(paymentContext);
  // Where the composition allows it (the Bun Host), one pass at a time: the
  // timer and the operator route share it, and a caller arriving mid-pass
  // joins the pass already reading the processor instead of starting a
  // second. A Worker never shares, because I/O started in one request's
  // context may never settle once that request is canceled, and a later
  // invocation that joined it would hang with it. Unshared or concurrent
  // passes stay harmless, because each funding reference credits once.
  let reconcileInFlight: Promise<FundingReconcileReport> | null = null;
  const reconcilePayments = async (): Promise<FundingReconcileReport | null> => {
    if (!paymentEvents) return null;
    if (!ports.shareReconcilePass) return await paymentEvents.reconcile();
    if (!reconcileInFlight) {
      const pass: Promise<FundingReconcileReport> = paymentEvents.reconcile().finally(() => {
        if (reconcileInFlight === pass) reconcileInFlight = null;
      });
      reconcileInFlight = pass;
    }
    return await reconcileInFlight;
  };
  const singleUseCredentials = createSingleUseCredentials(ports.sql, clock);
  const operatorReconcileVerifier = ports.operatorPaymentsReconcile;
  const operatorPaymentsReconcile =
    paymentEvents && operatorReconcileVerifier
      ? async (assertion: string): Promise<FundingReconcileReport> => {
          const credential = await operatorReconcileVerifier.verify(assertion);
          // Spent before the pass: a replay runs nothing, and a pass that fails
          // burns the assertion rather than leaving it usable twice.
          await singleUseCredentials.spend(credential);
          const report = await reconcilePayments();
          if (!report) throw new Error("payment reconcile is not configured");
          return report;
        }
      : undefined;
  const operatorAbuseVerifier = ports.operatorAbuseControl;
  const operatorAbuseControl = operatorAbuseVerifier
    ? {
        async suspend(assertion: string) {
          const verified = await operatorAbuseVerifier.verify(assertion, "suspend");
          await singleUseCredentials.spend(verified.singleUse);
          const suspendedAt = clock().toISOString();
          const reason = verified.reason ?? "Abuse policy violation";
          await writeSuspension(ports.sql, {
            subjectKind: verified.subjectKind,
            subjectId: verified.subjectId,
            reason,
            suspendedAt,
          });
          const revoked = await revokeSubjectCredentials(ports.sql, clock, {
            subjectKind: verified.subjectKind,
            subjectId: verified.subjectId,
            closeOrgAllowances: takoformV1Host?.settlement
              ? (orgId) =>
                  takoformV1Host.settlement?.terminateAllowancesForSuspension(orgId) ??
                  Promise.resolve(0)
              : undefined,
          });
          return {
            suspension: {
              subjectKind: verified.subjectKind,
              subjectId: verified.subjectId,
              suspended: true as const,
              reason,
              suspendedAt,
            },
            revoked,
          };
        },
        async unsuspend(assertion: string) {
          const verified = await operatorAbuseVerifier.verify(assertion, "unsuspend");
          await singleUseCredentials.spend(verified.singleUse);
          await clearSuspension(ports.sql, verified.subjectKind, verified.subjectId);
          return {
            suspension: {
              subjectKind: verified.subjectKind,
              subjectId: verified.subjectId,
              suspended: false as const,
              unsuspendedAt: clock().toISOString(),
            },
          };
        },
        async status(assertion: string) {
          const verified = await operatorAbuseVerifier.verify(assertion, "status");
          await singleUseCredentials.spend(verified.singleUse);
          const current = await readSuspension(ports.sql, verified.subjectKind, verified.subjectId);
          return {
            suspension: {
              subjectKind: verified.subjectKind,
              subjectId: verified.subjectId,
              suspended: current !== null,
              ...(current ? { reason: current.reason, suspendedAt: current.suspendedAt } : {}),
            },
          };
        },
      }
    : undefined;
  const catalog = createCatalog(ports.offerings);
  const { deployments, inventory } = resourceStores;
  const originReservations =
    ports.originReservations ??
    ((ports.providers?.length ?? 0) > 0
      ? createWorkerEndpointOriginReservations({
          sql: ports.sql,
          clock,
          catalog,
          providers: ports.providers ?? [],
          resources: inventory,
          deployments,
          ...(workerEndpointOriginConstruction?.shared === undefined
            ? {}
            : { shared: workerEndpointOriginConstruction.shared }),
        })
      : undefined);
  if (workerEndpointOriginConstruction?.shared !== undefined && originReservations !== undefined) {
    assertSharedOriginCarrier(
      originReservations,
      ports.sql,
      workerEndpointOriginConstruction.shared.ledger,
    );
  }
  if (ports.selfhostTenantRunCredentialAuthority && !originReservations) {
    throw new TypeError(
      "self-host tenant-run credentials require an endpoint reservation authority",
    );
  }
  const selfhostTenantRunCredentials =
    ports.selfhostTenantRunCredentialAuthority && originReservations
      ? ports.selfhostTenantRunCredentialAuthority(originReservations)
      : undefined;
  const attachments = createAttachmentService({
    store: createAttachmentStore(ports.sql, clock),
    deployments,
    factories: (ports.providerPacks ?? []).flatMap((pack) => pack.attachmentFactories),
    clock,
    resource: async (tenantId, uid) => {
      const listing = await inventory.resourceByUid(tenantId, uid);
      if (!listing) return null;
      const installed = ports.forms.find((form) =>
        sameFormRef(form.identity.formRef, listing.resource.form.formRef),
      );
      return installed ? { uid, providedInterfaces: installed.providedInterfaces ?? [] } : null;
    },
  });
  const migrations = createResourceMigrationService({
    store: createResourceMigrationStore(ports.sql, clock),
    deployments,
    catalog,
    packs: ports.providerPacks ?? [],
    resource: async (tenantId, uid) => {
      const listing = await inventory.resourceByUid(tenantId, uid);
      return listing
        ? {
            uid,
            form: listing.resource.form.formRef,
            space: listing.space,
            name: listing.name,
            spec: listing.resource.spec,
          }
        : null;
    },
    attachments,
    clock,
    effects: inventory,
  });
  const reseller = createReseller({ sql: ports.sql, ledger, catalog, clock, randomId });
  const tokens = createTokenService({
    sql: ports.sql,
    issuer: ports.publicOrigin,
    clock,
    ...(ports.signingKey ? { signingKey: ports.signingKey } : {}),
    ...(selfhostTenantRunCredentials
      ? { tenantRunCredentialAdmission: selfhostTenantRunCredentials }
      : {}),
  });
  const authenticateTenantRunCredential = async (
    authorization: string | null,
  ): Promise<{
    readonly claims: TakoformTenantRunTokenClaims;
    readonly principal: {
      readonly tenantId: string;
      readonly principalId: string;
      readonly scope: {
        readonly space: string;
        readonly mode: "tenant-run";
        readonly workerEndpointOriginReservationId?: string;
      };
    };
  } | null> => {
    const bearer = authorization?.startsWith("Bearer ")
      ? authorization.slice("Bearer ".length)
      : null;
    if (!bearer) return null;
    try {
      const claims = await tokens.verifyTakoformTenantRunToken(bearer);
      return {
        claims,
        principal: {
          tenantId: claims.organizationId,
          // A Hosted logical principal can survive a fresh Run credential so
          // the same owner can resume its principal-bound Host operation.
          // Legacy credentials retain their original per-token identity.
          principalId: await tenantRunPrincipalId(claims),
          scope: {
            space: claims.spaceRef,
            mode: "tenant-run",
            ...(claims.workerEndpointOriginReservationId
              ? {
                  workerEndpointOriginReservationId: claims.workerEndpointOriginReservationId,
                }
              : {}),
          },
        },
      };
    } catch {
      return null;
    }
  };

  const defaultProviderDriver =
    ports.driver === undefined
      ? createProviderDriver({
          providers: ports.providers ?? [],
          providerPacks: ports.providerPacks ?? [],
          catalog,
          ledger,
          deployments,
          deletions: inventory,
          ...(originReservations ? { originReservations } : {}),
        })
      : undefined;
  const driver = ports.driver ?? defaultProviderDriver;
  if (!driver) throw new Error("Takoform provider driver is unavailable");
  const artifactConsumerProvider =
    ports.artifactConsumerProvider ?? defaultProviderDriver?.artifactConsumerRepair;
  const artifactConsumerRepair = artifactConsumerProvider
    ? createArtifactConsumerRepair({
        sql: ports.sql,
        provider: artifactConsumerProvider,
        clock,
        randomId,
      })
    : undefined;
  const availability =
    ports.availability ??
    (ports.driver === undefined
      ? createProviderFormAvailability(ports.providers ?? [])
      : undefined);
  // The ordinary organization lane accepts an API key carrying
  // resources:read or resources:write (a writer retains read compatibility).
  // A reseller may instead issue a short-lived run token pinned to one paid
  // reservation and one exact Resource address. The latter is useful to a
  // hosted runner because it never receives the reseller's organization
  // key and cannot cross into another opaque tenant space.
  //
  // A signed-in person may enter it too, and must say which organization
  // they are acting for. A key names one organization by existing; a
  // session names a person, who may own several, and guessing which of
  // somebody's organizations to bill is not a guess worth making. The
  // header is ignored for a key, whose organization is not up for
  // discussion.
  const authenticate: CreateTakoformHostOptions["authenticate"] = async (request) => {
    const authorization = request.headers.get("authorization");
    const actor = await accounts.authenticate(authorization);
    if (actor?.kind === "api_key") {
      const resourceScopes = actor.scopes.filter(
        (scope): scope is TakoformHostResourceScope =>
          scope === "resources:read" || scope === "resources:write",
      );
      return actor.organizationId && grants(actor.scopes, "resources:read")
        ? {
            tenantId: actor.organizationId,
            principalId: actor.hostPrincipalId,
            scopes: resourceScopes,
          }
        : null;
    }
    if (actor?.kind === "session") {
      const organizationId = request.headers.get("takoform-organization");
      if (!organizationId) return null;
      const owned = await accounts
        .requireOwner(actor, organizationId)
        .then(() => true)
        .catch(() => false);
      return owned ? { tenantId: organizationId, principalId: actor.hostPrincipalId } : null;
    }

    const tenantRun = await authenticateTenantRunCredential(authorization);
    if (tenantRun) return tenantRun.principal;
    const bearer = authorization?.startsWith("Bearer ")
      ? authorization.slice("Bearer ".length)
      : null;
    if (!bearer) return null;
    try {
      // Exact-Resource reservation tokens share the Takoform audience with
      // the tenant-run credential above but have a closed, disjoint shape.
      const claims = await tokens.verifyTakoformRunToken(bearer);
      const reservation = await reseller.reservation({
        organizationId: claims.organizationId,
        tenantRef: claims.tenantRef,
        reservationId: claims.reservationId,
      });
      if (
        reservation.offeringId !== claims.offeringId ||
        reservation.offeringDigest !== claims.offeringDigest ||
        (claims.mode === "provision"
          ? reservation.status !== "active"
          : reservation.status !== "captured")
      ) {
        return null;
      }
      return {
        tenantId: claims.organizationId,
        principalId: `run:${claims.tokenId}`,
        scope: {
          space: claims.tenantRef,
          formRef: claims.formRef,
          resourceName: claims.resourceName,
          mode: claims.mode,
          ...(claims.resourceUid === undefined ? {} : { expectedResourceUid: claims.resourceUid }),
          commercialAuthority: {
            reservationId: claims.reservationId,
            offeringId: claims.offeringId,
            offeringDigest: claims.offeringDigest,
          },
          ...(claims.mode === "provision"
            ? {
                claimCreate: async () => {
                  try {
                    await tokens.claimTakoformRunTokenForCreate(bearer);
                  } catch (error) {
                    if (error instanceof TokenError && error.code === "token_replayed") {
                      throw new TakoformHostError("resource_busy", 409);
                    }
                    if (error instanceof TokenError && error.code === "state_unavailable") {
                      throw new TakoformHostError("unavailable", 503);
                    }
                    throw new TakoformHostError("unauthenticated", 401);
                  }
                },
              }
            : {}),
        },
      };
    } catch {
      return null;
    }
  };
  const takoformHost = createAppRetainedHost(ports, {
    authenticate,
    driver,
    availability,
    clock,
    randomId,
    tokens,
    catalog,
    attachments,
  });

  const verifyNativeAbsence = driver.verifyNativeAbsence;
  const control = createControlRoutes({
    publicOrigin: ports.publicOrigin,
    ...(workerRequest ? { sharedAuth: workerRequest.sharedAuth } : {}),
    ...(ports.hostedBrowserBillingRpc
      ? { hostedBrowserBillingRpc: ports.hostedBrowserBillingRpc }
      : {}),
    accounts,
    inventory,
    deployments,
    attachments,
    migrations,
    forms: ports.forms,
    ...(availability?.catalogue ? { formAvailability: availability } : {}),
    identityProviders: ports.identityProviders ?? [],
    ...(ports.hostedBilling?.paymentActivation
      ? { checkout: ports.hostedBilling.checkout }
      : ports.checkout
        ? { checkout: ports.checkout }
        : {}),
    ...(paymentEvents?.receive ? { paymentNotifications: paymentEvents.receive } : {}),
    ...(operatorPaymentsReconcile ? { operatorPaymentsReconcile } : {}),
    ...(operatorAbuseControl ? { operatorAbuseControl } : {}),
    ...(hostedPayments
      ? {
          subscriptionCustody: hostedPayments.subscriptionCustody,
          subscriptionPlans: hostedPayments.subscriptionPlans,
          subscriptionCommandReceipts: hostedPayments.subscriptionCommandReceipts,
        }
      : paymentEvents?.subscriptions
        ? { subscriptions: paymentEvents.subscriptions }
        : {}),
    ...(paymentEvents?.creditFunding ? { creditFunding: paymentEvents.creditFunding } : {}),
    ledger,
    ...(orgBilling ? { billing: orgBilling } : {}),
    ...(ports.hostedBilling
      ? {
          hostedBilling: true,
          limitPolicy: ports.hostedBilling.limitPolicy,
          billingCapabilities: {
            contractVersion: "hosted-billing-v1",
            topUps: ports.hostedBilling.status.topUps,
            subscriptionStart: ports.hostedBilling.status.subscriptionStart,
            subscriptionCancellation: ports.hostedBilling.status.subscriptionCancellation,
            subscriptionPlanChange: ports.hostedBilling.status.subscriptionPlanChange,
          },
          ...(ports.hostedBilling.onDemand ? { onDemand: ports.hostedBilling.onDemand } : {}),
          ...(ports.hostedBilling.cardSetup ? { cardSetup: ports.hostedBilling.cardSetup } : {}),
          ...(ports.hostedBilling.setupDisclosureRevision === undefined
            ? {}
            : { setupDisclosureRevision: ports.hostedBilling.setupDisclosureRevision }),
        }
      : {}),
    catalog,
    reseller,
    tokens,
    authenticateTenantRunCredential: async (authorization) =>
      (await authenticateTenantRunCredential(authorization))?.claims ?? null,
    settlement: ports.hostedBilling?.paymentActivation
      ? ports.hostedBilling.settlement
      : ports.settlement,
    clock,
    ...(ports.consoleOrigin === undefined ? {} : { consoleOrigin: ports.consoleOrigin }),
    ...(verifyNativeAbsence
      ? {
          nativeResidual: {
            verify: async (input) => await verifyNativeAbsence(input),
          },
        }
      : {}),
    ...(artifactConsumerRepair ? { artifactConsumerRepair } : {}),
    ...(ports.runtimeInputs ? { runtimeInputs: ports.runtimeInputs.preparations } : {}),
    ...(originReservations ? { originReservations } : {}),
    ...(selfhostTenantRunCredentials ? { selfhostTenantRunCredentials } : {}),
    ...(driver.runtimeInputPolicy ? { runtimeInputPolicy: driver.runtimeInputPolicy } : {}),
  });

  const metering = createMetering({
    sql: ports.sql,
    ledger,
    clock,
    randomId,
    hostedPaidFreeExclusion:
      ports.hostedBilling !== undefined || ports.hostedPaidFreeExclusion === true,
    ...(allocationAdmissionResolver ? { allocationAdmissionResolver } : {}),
    ...(usageWarnings ? { usageWarnings } : {}),
    ...(ports.meteringRates ? { rates: ports.meteringRates } : {}),
  });
  const providerMetering = createProviderMetering({
    sql: ports.sql,
    deployments,
    catalog,
    packs: ports.providerPacks ?? [],
    metering,
    clock,
    randomId,
  });
  const dataAi = createDataAiRoutes({
    accounts,
    ...(ports.ai ? { gateway: ports.ai } : {}),
    ledger,
    sql: ports.sql,
    record: (usage) => metering.recordAi(usage),
    clock,
    randomId,
  });
  const activeSettlement = ports.hostedBilling?.paymentActivation
    ? ports.hostedBilling.settlement
    : ports.settlement;
  const activeBillingPortal = ports.hostedBilling
    ? ports.hostedBilling.paymentActivation
      ? ports.hostedBilling.billingPortal
      : undefined
    : ports.billingPortal;
  const accountSsrSigningKey = ports.v1?.cursorKey ?? ports.v2?.cursorSigningKey;
  if (!accountSsrSigningKey) {
    throw new TypeError("buildApp requires either v2 or v1 configuration");
  }
  const v1Settlement = takoformV1Host?.settlement;
  const accountSsr = createAccountSsr({
    publicOrigin: ports.publicOrigin,
    signingKey: accountSsrSigningKey,
    sql: ports.sql,
    accounts,
    identityProviders: ports.identityProviders ?? [],
    ...(ports.maxOrganizationsPerPrincipal === undefined
      ? {}
      : { maxOrganizationsPerPrincipal: ports.maxOrganizationsPerPrincipal }),
    ledger,
    ...(orgBilling ? { orgBilling } : {}),
    ...(ports.billingConfig ? { billingConfig: ports.billingConfig } : {}),
    settlement: activeSettlement,
    ...(!ports.hostedBilling && ports.checkout ? { checkout: ports.checkout } : {}),
    ...(paymentEvents?.creditFunding ? { creditFunding: paymentEvents.creditFunding } : {}),
    ...(ports.hostedBilling ? { hostedBilling: true } : {}),
    ...(activeBillingPortal ? { billingPortal: activeBillingPortal } : {}),
    ...(takoformV1Host
      ? {
          takoformV1Sessions: {
            loginEnabled: Boolean(takoformV1Host.discovery.login),
            listLoginSessions: (principal, query) =>
              takoformV1Host.core.listLoginSessions(principal, query),
            revokeLoginSession: (principal, sessionId) =>
              takoformV1Host.core.revokeLoginSession(principal, sessionId),
            revokeAllLoginSessions: (principal) =>
              takoformV1Host.core.revokeAllLoginSessions(principal),
          },
          takoformV1Console: {
            basePath: takoformV1Host.basePath,
            discovery: takoformV1Host.discovery,
            forms: takoformV1Host.forms,
            listResources: (principal, query) =>
              takoformV1Host.core.listResources(principal, query),
            getResource: async (principal, uid) => {
              try {
                return await takoformV1Host.core.getResource(principal, uid);
              } catch (error) {
                if (error instanceof TakoformV1Error && error.status === 404) return null;
                throw error;
              }
            },
            listOperations: (principal, query) =>
              takoformV1Host.core.listOperations(principal, query),
            ...(ports.v1ListWorkerLogs ? { listWorkerLogs: ports.v1ListWorkerLogs } : {}),
            ...(v1Settlement
              ? {
                  settlement: {
                    getBillingSummary: (principal, query) =>
                      v1Settlement.getBillingSummary(principal, query),
                    listAllowances: (principal, query) =>
                      v1Settlement.listAllowances(principal, query),
                    listAllowanceUsage: (principal, allowanceId, query) =>
                      v1Settlement.listAllowanceUsage(principal, allowanceId, query),
                    openAllowance: async (principal, input) =>
                      v1Settlement.openPreferredOrgWalletAllowance(principal, {
                        limit: input.maxAmount,
                        window: input.window,
                        idempotencyKey: `account-ssr-open:${crypto.randomUUID()}`,
                      }),
                    closeAllowance: async (principal, allowanceId) =>
                      v1Settlement.closeAllowance(principal, allowanceId, {
                        idempotencyKey: `account-ssr-close:${crypto.randomUUID()}`,
                        requestFingerprint: {
                          method: "POST",
                          routePath: `/allowances/${allowanceId}/close`,
                          queryCanonical: "",
                          expectedGeneration: null,
                          bodyFingerprint: await sha256Hex(canonicalDeterministicJson(null)),
                          privateInputsHmac: "none",
                        },
                      }),
                    reconcileFreeTierRollover: (principal) =>
                      v1Settlement.rolloverFreeAllowancesForPrincipal(principal),
                  },
                }
              : {}),
          },
        }
      : {}),
    clock,
    ...(ports.oidcFetch ? { fetch: ports.oidcFetch } : {}),
  });
  const rateLimiter = createRequestRateLimiter({
    clock,
    ...(takoformV1Host ? { v1BasePath: takoformV1Host.basePath } : {}),
    ...ports.rateLimits,
  });
  const router = createRouter({
    ...(ports.selfhostEndpointIngressFactory
      ? {
          containerEndpointIngress: ports.selfhostEndpointIngressFactory({
            store: inventory,
            deployments,
          }),
        }
      : {}),
    sql: ports.sql,
    rateLimiter,
    control,
    accountSsr,
    dataAi,
    ...(workerRequest === undefined ? {} : { sharedAuth: workerRequest.sharedAuth }),
    aiAvailable: ports.ai !== undefined,
    ...(takoformV1Host && { takoformV1Host }),
    takoformV2Host,
    publicOrigin: ports.publicOrigin,
    ...(ports.consoleOrigin === undefined ? {} : { consoleOrigin: ports.consoleOrigin }),
  });
  return {
    ...(orgBilling ? { orgBilling } : {}),
    ...(takoformV1Host && { takoformV1Host }),
    ...(ports.hostedBilling ? { hostedBilling: ports.hostedBilling.status } : {}),
    fetch:
      integrationOrganizationBootstrapRoute || integrationE2eCredentialRoute
        ? async (request, lifetime) =>
            (await integrationOrganizationBootstrapRoute?.(request)) ??
            (await integrationE2eCredentialRoute?.(request)) ??
            (await router(request, lifetime))
        : router,
    maintenance: {
      artifacts: artifactReconciler,
      ...(ports.hostedBilling ? { billingWarnings: ports.hostedBilling } : {}),
    },
    tickTakoformV1: () => takoformV1Host?.runNext() ?? Promise.resolve(null),
    drainTakoformV1: () => takoformV1Host?.drain() ?? Promise.resolve(0),
    tickTakoformV2: () => takoformV2Host.runNext(),
    reconcilePayments,
    tick: createAppMaintenanceTick({
      takoformHost,
      dispatchWarnings,
      reseller,
      migrations,
      orgBilling,
      ports,
      inventory,
      providerMetering,
      metering,
      artifactReconciler,
    }),
  };
}

/**
 * Static stable-lane assembly for disposable conformance/local-provider
 * fixtures. It is intentionally kept in the composition root rather than the
 * Takoform domain modules, and is not part of the package's public exports.
 */
export function createStaticTestTakoformHost(
  options: Omit<CreateTakoformHostOptions, "authority">,
): TakoformHost {
  const clock = options.clock ?? (() => new Date());
  const randomId = options.randomId ?? (() => crypto.randomUUID());
  const routes = DEFAULT_TAKOFORM_ROUTES;
  const forms = installedForms(options.forms, routes.hostApiVersion);
  const bindings = installedBindings(options.bindings ?? []);
  const store = createTakoformStore(options.sql, clock);
  const artifacts =
    options.artifacts ??
    createTakoformArtifacts({
      sql: options.sql,
      objects: options.objects,
      clock,
      randomId,
    });
  const engine = createTakoformEngine({
    store,
    forms,
    bindings,
    driver: options.driver,
    artifacts,
    allowBodyGenerationFence: true,
    allowReviewSpecDigest: true,
    stableReviewConstraintPhases: true,
    clock,
    randomId,
    ...(options.blockingRelations ? { blockingRelations: options.blockingRelations } : {}),
    ...(options.standardServiceResolver
      ? { standardServiceResolver: options.standardServiceResolver }
      : {}),
    ...(options.availability ? { availability: options.availability } : {}),
  });
  const deferredOperations = options.deferredOperations
    ? createDeferredOperations({
        configuration: options.deferredOperations,
        engine,
        store,
        forms,
        clock,
        randomId,
        omitObservedStatus: true,
      })
    : undefined;
  return createTakoformRoutes({
    authenticate: options.authenticate,
    engine,
    store,
    forms,
    bindings,
    artifacts,
    ...(deferredOperations ? { deferredOperations } : {}),
    ...(options.standardServiceResolver
      ? { standardServiceResolver: options.standardServiceResolver }
      : {}),
    ...(options.availability ? { availability: options.availability } : {}),
    ...(options.driver.runtimeInputPolicy
      ? { runtimeInputPolicy: options.driver.runtimeInputPolicy }
      : {}),
    ...(options.provision ? { provision: options.provision } : {}),
  });
}

import {
  assertWorkerRequestFinancialAuthConsumerPort,
  type FinancialAuthConsumerPort,
} from "./financial-auth-consumer.ts";
