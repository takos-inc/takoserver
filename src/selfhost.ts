import type postgres from "postgres";
import { BillingLedger } from "./billing/ledger.ts";
import type { RuntimeAccounting } from "./billing/runtime.ts";
import { Problem } from "./core/problem.ts";
import { createApi, type ApiOptions } from "./http/api.ts";
import type { LoginVerificationOptions } from "./identity/browser.ts";
import { createIdentity, type IdentityOptions } from "./identity/index.ts";
import { postgresStore } from "./storage/postgres.ts";

type Options = Omit<
  ApiOptions,
  "store" | "identity" | "authorize" | "authenticate" | "verification" | "accounting" | "notify"
> & {
  identity: Omit<IdentityOptions, "baseUrl">;
  verification: Omit<LoginVerificationOptions, "baseUrl">;
  accounting?: Omit<RuntimeAccounting, "ledger"> & {
    receiptUrl?: (organization: string, periodStart: string) => string;
  };
  notify?: (organization: string, id: string) => Promise<void>;
};

// The operator supplies its IdP, DB connection, keys, and qualified implementations.
// Only fetch is public. Membership provisioning and execution are operator-only capabilities.
export async function createSelfHost(connection: postgres.Sql, options: Options) {
  const store = await postgresStore(connection);
  const identity = createIdentity(store, { ...options.identity, baseUrl: options.baseUrl });
  const ledger = new BillingLedger(store, identity.authorize, options.accounting?.receiptUrl);
  const accounting = options.accounting ? { ...options.accounting, ledger } : undefined;
  const { fetch, host } = createApi({
    ...options,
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
  async function drain(organization: string, after: string | null = null, limit = 64) {
    await host.maintain(organization, limit);
    const ids = await host.pending(organization, after, limit);
    for (const id of ids) await host.dispatch(organization, id, options.target);
    return { attempted: ids.length, next: ids.length === limit ? (ids.at(-1) ?? null) : null };
  }
  return { fetch, identity, ledger, drain };
}
