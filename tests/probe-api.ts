import { probeProfile } from "./probe-profile.ts";
import { get } from "../src/storage/transaction.ts";
import {
  createApi,
  createIdentity,
  HostKeys,
  Problem,
  type Store,
  type Principal,
} from "../src/index.ts";
import { probeForms, probeTarget } from "./probe-fixtures.ts";

export type ProbeTokens = { token: string; secondaryToken: string; readOnlyToken: string };
export const corsOrigin = "https://browser.example";
export function testPrincipal(headers: Headers, tokens: ProbeTokens): Principal {
  const bearer = headers.get("Authorization");
  if (bearer === "Bearer " + tokens.token)
    return { organization: "primary", actor: "writer", sessionId: null };
  if (bearer === "Bearer " + tokens.secondaryToken)
    return { organization: "secondary", actor: "writer", sessionId: null };
  if (bearer === "Bearer " + tokens.readOnlyToken)
    return { organization: "primary", actor: "reader", sessionId: null };
  throw new Problem(401, "unauthenticated");
}
export async function probeApi(
  origin: string,
  store: Store,
  tokens: ProbeTokens,
  loginStore = store,
  settlement = false,
  settlementProfile?: ReturnType<typeof probeProfile>,
) {
  const target = probeTarget();
  const baseUrl = origin + "/takoform/v1";
  const identity = createIdentity(loginStore, {
    baseUrl,
    verifyIdentity: async () => {
      throw new Problem(403, "forbidden");
    },
  });
  const keys = await HostKeys.fromBytes(new Uint8Array(32).fill(1), new Uint8Array(32).fill(2));
  const app = createApi({
    ...(settlement ? { settlement: settlementProfile ?? probeProfile() } : {}),
    baseUrl,
    keys,
    store,
    forms: probeForms,
    capacity: 100,
    origins: [origin, corsOrigin],
    identity,
    authenticate: async (request) => testPrincipal(request.headers, tokens),
    authorize: function* (p) {
      if (yield* get("test", "revocation")) throw new Problem(401, "unauthenticated");
      return { write: p.actor === "writer", billing: true };
    },
    target,
    notify: async (organization, id) => {
      await app.host.dispatch(organization, id, target);
    },
  });
  return app.fetch;
}
