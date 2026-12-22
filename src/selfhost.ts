import type postgres from "postgres";
import { createAccountPage, type AccountPageSession } from "./billing/account-page.ts";
import { SubscriptionCheckout, type CheckoutOptions } from "./billing/checkout.ts";
import { createAccountApi, type AccountAuthentication } from "./billing/http.ts";
import { BillingLedger } from "./billing/ledger.ts";
import type { RuntimeAccounting } from "./billing/runtime.ts";
import { Problem } from "./core/problem.ts";
import {
  createEdgeV2ExportRoutes,
  EDGE_V2_EXPORT_EXTENSION,
  type EdgeV2ExportPorts,
} from "./edge-v2/export.ts";
import { createApi, type ApiOptions } from "./http/api.ts";
import type { LoginVerificationOptions } from "./identity/browser.ts";
import { createIdentity, type IdentityOptions } from "./identity/index.ts";
import { postgresStore } from "./storage/postgres.ts";

export type SelfHostAccountAuthentication =
  | (Extract<AccountAuthentication, { audience: "web" }> & {
      organizationLabel: string;
      paymentMethod: { id: string; label: string } | null;
      fundingPath?: string;
    })
  | (Extract<AccountAuthentication, { credential: "bearer" }> & {
      audience: "mobile-read";
      organizationLabel: string;
    })
  | (Extract<AccountAuthentication, { credential: "bearer" }> & { audience: "service" });

export type SelfHostAccountOptions = {
  checkout: CheckoutOptions;
  // One server-verified decision supplies both the public API and the page.
  // It must recognize the original browser credential on either route.
  authenticate: (request: Request) => Promise<SelfHostAccountAuthentication | null>;
  onUnauthenticated?: (request: Request) => Promise<Response> | Response;
  webOrigins?: string[];
  maxRequestBytes?: number;
  now?: () => string;
};

export type SelfHostOptions = Omit<
  ApiOptions,
  "store" | "identity" | "authorize" | "authenticate" | "verification" | "accounting" | "notify"
> & {
  identity: Omit<IdentityOptions, "baseUrl">;
  verification: Omit<LoginVerificationOptions, "baseUrl">;
  accounting?: Omit<RuntimeAccounting, "ledger"> & {
    receiptUrl?: (organization: string, periodStart: string) => string;
  };
  notify?: (organization: string, id: string) => Promise<void>;
  account?: SelfHostAccountOptions;
  /** Optional Edge v2 stateful export ports wired automatically at GET {root}/ext/edge-v2/export/:uid. */
  exportPorts?: EdgeV2ExportPorts;
};

// The operator supplies its IdP, DB connection, keys, and qualified implementations.
// Only fetch is public. Membership provisioning and execution are operator-only capabilities.
export async function createSelfHost(connection: postgres.Sql, options: SelfHostOptions) {
  const account = options.account;
  const base = new URL(options.baseUrl);
  const accountRoot = `${base.pathname.replace(/\/$/, "")}/account`;
  const pageUrl = new URL("/account", base);
  if (account && accountRoot === pageUrl.pathname)
    throw new TypeError("Account API and page paths overlap; use a non-root API base URL");
  if (account?.checkout.runtime && account.checkout.runtime.domain !== options.settlement?.domain)
    throw new TypeError("Runtime checkout must use the Host Settlement domain");
  if (
    account?.checkout.runtime &&
    options.settlement?.domain.config.currency === "JPY" &&
    !options.accounting
  )
    throw new TypeError("Prepaid runtime checkout requires organization accounting");
  const store = await postgresStore(connection);
  const identity = createIdentity(store, { ...options.identity, baseUrl: options.baseUrl });
  const ledger = new BillingLedger(store, identity.authorize, options.accounting?.receiptUrl);
  const accounting = options.accounting
    ? {
        ...(options.settlement?.domain.config.currency === "JPY"
          ? { currency: "JPY" as const }
          : {}),
        ...options.accounting,
        ledger,
      }
    : undefined;
  const { fetch: hostFetch, host } = createApi({
    ...options,
    extensions: options.exportPorts
      ? { [EDGE_V2_EXPORT_EXTENSION]: {}, ...options.extensions }
      : options.extensions,
    extraRoutes: (createdHost) => [
      ...(options.exportPorts ? createEdgeV2ExportRoutes(createdHost, options.exportPorts) : []),
      ...(typeof options.extraRoutes === "function"
        ? options.extraRoutes(createdHost)
        : (options.extraRoutes ?? [])),
    ],
    accounting,
    store,
    identity,
    authorize: identity.authorize,
    authenticate: async (request) => {
      const value = request.headers.get("Authorization");
      const token = value?.match(/^Bearer ([^\s,]+)$/i)?.[1];
      if (!token) throw new Problem(401, "unauthenticated");
      return identity.authenticateBearer(token);
    },
  });
  const checkout = account
    ? new SubscriptionCheckout(store, identity.authorize, account.checkout)
    : undefined;
  const accountApi =
    account && checkout
      ? createAccountApi({
          baseUrl: options.baseUrl,
          checkout,
          ledger,
          authenticate: account.authenticate,
          webOrigins: account.webOrigins,
          maxRequestBytes: account.maxRequestBytes,
          now: account.now,
        })
      : undefined;
  const accountPage =
    account && accountApi
      ? createAccountPage({
          pageUrl: pageUrl.toString(),
          apiBaseUrl: options.baseUrl,
          authenticate: async (request): Promise<AccountPageSession | null> => {
            const auth = await account.authenticate(request);
            if (!auth || auth.audience === "service") return null;
            if (auth.audience === "web") {
              if (!request.headers.has("Cookie") || request.headers.has("Authorization"))
                return null;
              return {
                audience: "web",
                organizationLabel: auth.organizationLabel,
                csrfToken: auth.csrfToken,
                paymentMethod: auth.paymentMethod,
                ...(auth.fundingPath ? { fundingPath: auth.fundingPath } : {}),
              };
            }
            if (request.headers.has("Cookie") || !request.headers.has("Authorization")) return null;
            return { audience: "mobile-read", organizationLabel: auth.organizationLabel };
          },
          onUnauthenticated: account.onUnauthenticated,
          apiFetch: (apiRequest, browserRequest) => {
            // The local bridge forwards only the credential. The account API
            // authenticates it again and enforces its own role and CSRF checks.
            const headers = new Headers(apiRequest.headers);
            const cookie = browserRequest.headers.get("Cookie");
            const authorization = browserRequest.headers.get("Authorization");
            if (cookie) headers.set("Cookie", cookie);
            if (authorization) headers.set("Authorization", authorization);
            return accountApi(new Request(apiRequest, { headers }));
          },
        })
      : undefined;
  const fetch = (request: Request): Promise<Response> => {
    if (accountPage && new URL(request.url).pathname === pageUrl.pathname)
      return accountPage(request);
    const path = new URL(request.url).pathname;
    if (accountApi && (path === accountRoot || path.startsWith(`${accountRoot}/`)))
      return accountApi(request);
    return hostFetch(request);
  };
  async function drain(organization: string, after: string | null = null, limit = 64) {
    await host.maintain(organization, limit);
    const ids = await host.pending(organization, after, limit);
    for (const id of ids) await host.dispatch(organization, id, options.target);
    return { attempted: ids.length, next: ids.length === limit ? (ids.at(-1) ?? null) : null };
  }
  return { fetch, identity, ledger, checkout, drain };
}
