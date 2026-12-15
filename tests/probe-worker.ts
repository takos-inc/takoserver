import { DurableObject } from "cloudflare:workers";
import { Problem } from "../src/core/problem.ts";
import { durableStore } from "../src/storage/durable.ts";
import { type ProbeTokens, probeApi } from "./probe-api.ts";
import { confirmProbeCheckout, probeProfile } from "./probe-profile.ts";

interface Env extends ProbeTokens {
  API: DurableObjectNamespace<OrganizationProbe>;
  profile: string;
  confirmSecret?: string;
}

const LOGIN_ORGANIZATION = "__takoserver_login__";
const BASE_PATH = "/takoform/v1";
const INTERNAL_CONFIRM_URL = "https://probe.internal/confirm";

export class OrganizationProbe extends DurableObject<Env> {
  private handler: Promise<(request: Request) => Promise<Response>> | undefined;
  private apiOrigin: string | undefined;

  override async fetch(request: Request): Promise<Response> {
    if (
      request.method === "POST" &&
      request.url === INTERNAL_CONFIRM_URL &&
      this.env.confirmSecret &&
      request.headers.get("X-Probe-Confirm-Secret") === this.env.confirmSecret
    ) {
      const payload = (await request.json()) as {
        organization: string;
        allowance: { id: string; nextAction?: { url?: string } | null };
      };
      const store = durableStore(this.ctx);
      const domain = probeProfile().domain;
      try {
        await confirmProbeCheckout(domain, store, payload.allowance, [payload.organization]);
        return new Response(null, { status: 200 });
      } catch (error) {
        if (error instanceof Problem && error.code === "not-found") {
          return new Response(null, { status: 404 });
        }
        throw error;
      }
    }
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

function extractRawPath(rawUrl: string): string {
  const match = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#\\]*([^?#\\]*)/.exec(rawUrl);
  return match?.[1] || "/";
}

function isPublicOrLoginPath(request: Request): boolean {
  const pathname = extractRawPath(request.url);
  if (pathname === "/.well-known/takoform") return true;
  if (pathname !== BASE_PATH && !pathname.startsWith(`${BASE_PATH}/`)) return false;
  const relative = pathname.slice(BASE_PATH.length) || "/";
  if (relative === "/forms") return true;
  if (relative === "/offerings" || relative.startsWith("/offerings/")) return true;
  if (request.method.toUpperCase() === "POST") {
    if (relative === "/login") return true;
    if (/^\/login\/[^/]+\/poll$/.test(relative)) return true;
  }
  return false;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (isPublicOrLoginPath(request)) {
      return env.API.getByName(LOGIN_ORGANIZATION).fetch(request);
    }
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
