import { DurableObject } from "cloudflare:workers";
import { durableStore } from "../src/storage/durable.ts";
import { probeApi, type ProbeTokens } from "./probe-api.ts";

interface Env extends ProbeTokens {
  API: DurableObjectNamespace<OrganizationProbe>;
  profile: string;
}

const LOGIN_ORGANIZATION = "__takoserver_login__";

export class OrganizationProbe extends DurableObject<Env> {
  private handler: Promise<(request: Request) => Promise<Response>> | undefined;
  private apiOrigin: string | undefined;

  override async fetch(request: Request): Promise<Response> {
    if (this.apiOrigin === undefined) {
      this.apiOrigin = loopbackOrigin(request.url);
    } else {
      const current = new URL(request.url);
      if (current.hostname === "127.0.0.1" && current.origin !== this.apiOrigin) {
        return new Response("Probe origin changed", { status: 400 });
      }
    }
    const origin = this.apiOrigin;
    this.handler ??= (async () => {
      const store = durableStore(this.ctx);
      const tokens = {
        token: this.env.token,
        secondaryToken: this.env.secondaryToken,
        readOnlyToken: this.env.readOnlyToken,
      };
      return probeApi(origin, store, tokens, store, this.env.profile === "settlement");
    })();
    return (await this.handler)(request);
  }
}

function loopbackOrigin(input: string): string {
  const url = new URL(input);
  const port = Number(url.port);
  if (
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    !url.port ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    url.username ||
    url.password
  ) {
    throw new TypeError("Durable probe accepts only an ephemeral IPv4 loopback origin");
  }
  return url.origin;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const bearer = request.headers.get("Authorization");
    const organization =
      bearer === `Bearer ${env.token}` || bearer === `Bearer ${env.readOnlyToken}`
        ? "primary"
        : bearer === `Bearer ${env.secondaryToken}`
          ? "secondary"
          : LOGIN_ORGANIZATION;
    return env.API.getByName(organization).fetch(request);
  },
};
