import type { Principal } from "../core/access.ts";
import { Host, type HostOptions } from "../core/host.ts";
import { type Document, identifier, object } from "../core/json.ts";
import { REPLAY_SECONDS } from "../core/maintenance.ts";
import type { Mutation, Target } from "../core/model.ts";
import { invalid, invalidSpec, Problem } from "../core/problem.ts";
import {
  createLoginVerificationHandler,
  type LoginVerificationOptions,
} from "../identity/browser.ts";
import type { Identity } from "../identity/index.ts";
import type { Settlement } from "../settlement/domain.ts";
import { type SettlementRoutesOptions, settlementRoutes } from "../settlement/routes.ts";
import { type Context, type Route, transport, validatedRawPath } from "./transport.ts";
import { validExactUrl } from "./urls.ts";

export type ApiOptions = Omit<HostOptions, "profile"> & {
  settlement?: {
    domain: Settlement;
    termsUrl: string;
    verifyPostpaid: SettlementRoutesOptions["verifyPostpaid"];
    funding?: SettlementRoutesOptions["funding"];
  };
  baseUrl: string;
  origins?: string[];
  publicForms?: boolean;
  authenticationSchemes?: readonly string[];
  target: Target;
  authenticate: (request: Request) => Promise<Principal>;
  identity?: Identity;
  verification?: Omit<LoginVerificationOptions, "baseUrl">;
  extraRoutes?: readonly Route[] | ((host: Host) => readonly Route[]);
  extensions?: Readonly<Record<string, Record<string, unknown>>>;
  // A best-effort notification after durable acceptance. Polling the outbox is the recovery path.
  notify?: (organization: string, operationId: string) => Promise<void>;
};
const maxPageSize = 50;
/** The largest valid Worker carries 128 vars of 5,120 bytes and 64 secrets of
 * 32,768 bytes: 2.6 MiB. The rest is for names, references and JSON escapes. */
const maxRequestBytes = 4_194_304;
const pageFields = ["cursor", "limit"];
function principal(ctx: Context) {
  if (!ctx.principal) throw new Problem(401, "unauthenticated");
  return ctx.principal;
}
function pathId(value: unknown) {
  if (!identifier(value)) invalid();
  return value;
}
function extensions(body: Document) {
  if (!("extensions" in body)) return;
  if (!object(body.extensions)) invalid();
  if (Object.keys(body.extensions).length) invalidSpec();
}
function validateFilter(filters: Record<string, string>) {
  for (const [name, value] of Object.entries(filters)) {
    if (["resourceUid", "name", "references", "allowanceId"].includes(name) && !identifier(value))
      invalid();
    if (["form", "interface"].includes(name) && !validExactUrl(value)) invalid();
    if (name === "phase" && !["idle", "pending", "deleting", "error"].includes(value)) invalid();
    if (name === "status" && !["pending", "succeeded", "failed"].includes(value)) invalid();
    if (name === "clientReference" && (Array.from(value).length > 128 || !value.isWellFormed()))
      invalid();
  }
}
export function createApi(options: ApiOptions) {
  const { baseUrl, keys, identity, forms, target, authenticate } = options;
  const clock = options.clock ?? Date.now;
  if (options.operationTimeoutSeconds && !target.fence)
    throw new Error("A timeout requires a target fence");
  const profile = options.settlement?.domain;
  const host = new Host({ ...options, profile });
  const publicForms = options.publicForms ?? true;
  const authenticationSchemes = options.authenticationSchemes
    ? [...options.authenticationSchemes]
    : ["Bearer"];
  if (authenticationSchemes.some((scheme) => typeof scheme !== "string" || scheme.length === 0))
    throw new Error("Invalid authentication schemes");
  if (identity && !authenticationSchemes.includes("Bearer"))
    throw new Error("Login requires Bearer authentication scheme");
  const listedCatalog = () =>
    forms
      .filter((f) => f.listed)
      .map(({ form, interfaces, update, privateInputs }) => ({
        form,
        update,
        privateInputs,
        interfaces: [...new Set(interfaces)].sort(),
      }))
      .sort((a, b) => (a.form < b.form ? -1 : a.form > b.form ? 1 : 0));
  if (listedCatalog().some((f) => !validExactUrl(f.form) || !f.interfaces.every(validExactUrl)))
    throw new Error("Invalid Form catalog");
  const settlement = profile
    ? {
        publicOfferings: profile.config.publicOfferings ?? false,
        taxMode: profile.config.taxMode,
        termsUrl: options.settlement?.termsUrl,
        reconcileLimitSeconds: profile.config.reconcileLimitSeconds,
        usageDelayLimitSeconds: profile.config.usageDelayLimitSeconds,
        paymentMethods: profile.methods,
      }
    : undefined;
  const discovery = () => ({
    ...(settlement ? { settlement } : {}),
    api: "takoform.com/v1",
    baseUrl,
    authentication: { schemes: authenticationSchemes },
    login: !!identity,
    publicForms,
    privateInputs: forms.some((f) => f.privateInputs),
    extensions: options.extensions ? { ...options.extensions } : {},
    limits: {
      maxRequestBytes,
      maxPageSize,
      replayWindowSeconds: REPLAY_SECONDS,
      ...(options.operationTimeoutSeconds
        ? { operationTimeoutSeconds: options.operationTimeoutSeconds }
        : {}),
    },
  });
  async function list(ctx: Context, path: string) {
    const { cursor, limit: raw, ...filters } = ctx.query;
    validateFilter(filters);
    if (raw !== undefined && !/^[1-9][0-9]{0,15}$/.test(raw)) invalid();
    const limit = raw === undefined ? maxPageSize : Number(raw);
    if (limit > maxPageSize) invalid();
    const scope = [baseUrl, path, ctx.principal, filters];
    const after = await keys.resume(scope, cursor, clock());
    const page = async (items: unknown[], next: string | null) => ({
      status: 200,
      body: { items, nextCursor: next ? await keys.cursor(scope, next, clock()) : null },
    });
    if (path === "/forms") {
      if (!publicForms) {
        const p = principal(ctx);
        await options.store.transact(p.organization, () => options.authorize(p));
      }
      const catalog = listedCatalog();
      const visible = catalog.filter(
        (f) =>
          (!after || f.form > after) &&
          (!filters.form || filters.form === f.form) &&
          (!filters.interface || f.interfaces.includes(filters.interface)),
      );
      return page(
        visible.slice(0, limit),
        visible.length > limit ? (visible[limit - 1]?.form ?? null) : null,
      );
    }
    const p = principal(ctx);
    if (path === "/login/sessions" && identity) {
      const result = await identity.listSessions(
        p,
        { after: after ?? undefined, limit },
        new Date(clock()),
      );
      return page(result.items, result.next);
    }
    const result =
      path === "/operations"
        ? await host.operations(p, filters, after, limit)
        : await host.resources(p, filters, after, limit);
    return page(result.items, result.next);
  }
  async function change(ctx: Context, action: Mutation["action"]) {
    const p = principal(ctx);
    extensions(ctx.body);
    if (action === "create" && !validExactUrl(ctx.body.form)) invalid();
    const mutation = (
      action === "create"
        ? { action, body: ctx.body }
        : {
            action,
            uid: pathId(ctx.params.uid),
            generation: ctx.generation,
            ...(action === "update" ? { body: ctx.body } : {}),
          }
    ) as Mutation;
    const result = await host.mutate(p, ctx.key, mutation);
    if (result.status === 202 && options.notify) {
      // Notification loss cannot roll back the accepted intent or lose its replay.
      await options.notify(p.organization, result.body.id).catch(() => undefined);
    }
    return result;
  }
  const routes: Route[] = [
    {
      method: "GET",
      path: "/.well-known/takoform",
      public: true,
      handle: async () => ({ status: 200, body: discovery() }),
    },
    {
      method: "GET",
      path: "/forms",
      public: publicForms,
      query: [...pageFields, "form", "interface"],
      handle: (c) => list(c, "/forms"),
    },
    {
      method: "GET",
      path: "/me",
      handle: async (c) => {
        const p = principal(c);
        if (identity && p.sessionId) {
          const info = await identity.me(p, new Date(clock()));
          if (options.authorize !== identity.authorize) {
            await options.store.transact(p.organization, () => options.authorize(p));
          }
          return { status: 200, body: info };
        }
        await options.store.transact(p.organization, () => options.authorize(p));
        return {
          status: 200,
          body: { principal: p.organization, label: null, actor: p.actor, sessionId: p.sessionId },
        };
      },
    },
    {
      method: "GET",
      path: "/resources",
      query: [
        ...pageFields,
        "name",
        "form",
        "interface",
        "phase",
        "clientReference",
        "references",
        ...(profile ? ["allowanceId"] : []),
      ],
      handle: (c) => list(c, "/resources"),
    },
    {
      method: "GET",
      path: "/resources/:uid",
      query: ["refresh"],
      handle: async (c) => {
        if (c.query.refresh !== undefined && !["true", "false"].includes(c.query.refresh))
          invalid();
        return {
          status: 200,
          body: await host.read(
            principal(c),
            pathId(c.params.uid),
            c.query.refresh === "true" ? target : undefined,
          ),
        };
      },
    },
    {
      method: "POST",
      path: "/resources",
      body: [
        "form",
        "name",
        "clientReference",
        "spec",
        "privateInputs",
        "extensions",
        ...(profile ? ["settlement"] : []),
      ],
      idempotent: true,
      handle: (c) => change(c, "create"),
    },
    {
      method: "PUT",
      path: "/resources/:uid",
      body: ["spec", "force", "privateInputs", "extensions"],
      idempotent: true,
      generation: true,
      handle: (c) => change(c, "update"),
    },
    {
      method: "DELETE",
      path: "/resources/:uid",
      idempotent: true,
      generation: true,
      handle: (c) => change(c, "delete"),
    },
    {
      method: "GET",
      path: "/operations",
      query: [...pageFields, "resourceUid", "status", "clientReference"],
      handle: (c) => list(c, "/operations"),
    },
    {
      method: "GET",
      path: "/operations/:id",
      handle: async (c) => ({
        status: 200,
        body: await host.operation(principal(c), pathId(c.params.id)),
      }),
    },
  ];
  if (profile && options.settlement)
    routes.push(
      ...settlementRoutes({
        settlement: profile,
        store: options.store,
        keys,
        authorize: options.authorize,
        clock,
        formInterfaces: Object.fromEntries(forms.map((f) => [f.form, f.interfaces])),
        verifyPostpaid: options.settlement.verifyPostpaid,
        funding: options.settlement.funding,
        switchResource: async (c) => ({
          status: 200,
          body: await host.switchBilling(
            principal(c),
            c.key,
            pathId(c.params.uid),
            c.generation,
            c.body,
          ),
        }),
      }),
    );
  if (identity)
    routes.push(
      {
        method: "POST",
        path: "/login",
        public: true,
        body: ["clientName", "extensions"],
        handle: async (c) => {
          extensions(c.body);
          if (
            c.body.clientName !== undefined &&
            (typeof c.body.clientName !== "string" || !c.body.clientName.isWellFormed())
          )
            invalid();
          const body = await identity.startLogin(
            { clientName: c.body.clientName },
            new Date(clock()),
          );
          return {
            status: 202,
            body,
            headers: {
              "Retry-After": String(body.pollIntervalSeconds),
              "Cache-Control": "no-store",
            },
          };
        },
      },
      {
        method: "POST",
        path: "/login/:id/poll",
        public: true,
        body: ["pollSecret"],
        handle: async (c) => {
          if (typeof c.body.pollSecret !== "string") invalid();
          const body = await identity.pollLogin(
            {
              id: c.params.id ?? "",
              pollSecret: c.body.pollSecret,
            },
            new Date(clock()),
          );
          return {
            status: body.status === "pending" ? 202 : 200,
            body,
            headers: { "Cache-Control": "no-store" },
          };
        },
      },
      {
        method: "GET",
        path: "/login/sessions",
        query: pageFields,
        handle: (c) => list(c, "/login/sessions"),
      },
      {
        method: "DELETE",
        path: "/login/sessions/:id",
        handle: async (c) => ({
          status: 200,
          body: await identity.revokeSession(principal(c), pathId(c.params.id), new Date(clock())),
        }),
      },
    );
  if (options.extraRoutes) {
    const resolved =
      typeof options.extraRoutes === "function" ? options.extraRoutes(host) : options.extraRoutes;
    routes.push(...resolved);
  }
  const api = transport({
    baseUrl,
    maxRequestBytes,
    origins: options.origins ?? [],
    authenticate,
    routes,
    settlementEnabled: Boolean(options.settlement),
  });
  if (options.verification && !identity) throw new Error("Browser verification requires login");
  const verify =
    identity && options.verification
      ? createLoginVerificationHandler(identity, {
          now: () => new Date(clock()),
          ...options.verification,
          baseUrl,
        })
      : null;
  const verificationPath = `${new URL(baseUrl).pathname.replace(/\/$/, "")}/login/verify/`;
  const matchesVerification = (rawUrl: string) => {
    const rawPath = validatedRawPath(rawUrl);
    return rawPath?.startsWith(verificationPath) ?? false;
  };
  return {
    host,
    fetch: (request: Request) =>
      verify && matchesVerification(request.url) ? verify(request) : api(request),
  };
}
