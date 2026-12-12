import { describe, expect, test } from "bun:test";
import type { Principal } from "../src/core/access.ts";
import { transport, type Context, type Route } from "../src/http/transport.ts";
import { validExactUrl } from "../src/http/urls.ts";

const principal: Principal = { organization: "org_1", actor: "actor_1", sessionId: null };
const calls: Context[] = [];
let authCalls = 0;
const routes: Route[] = [
  {
    method: "GET",
    path: "/resources/:uid",
    query: ["view"],
    handle: async (ctx) => {
      calls.push(ctx);
      return { status: 200, body: { ok: true } };
    },
  },
  {
    method: "POST",
    path: "/resources",
    body: ["name"],
    idempotent: true,
    handle: async (ctx) => {
      calls.push(ctx);
      return { status: 201, body: { ok: true } };
    },
  },
  {
    method: "PUT",
    path: "/resources/:uid",
    body: ["name"],
    idempotent: true,
    generation: true,
    handle: async (ctx) => {
      calls.push(ctx);
      return { status: 200, body: { ok: true } };
    },
  },
  {
    method: "GET",
    path: "/.well-known/takoform",
    public: true,
    handle: async () => ({ status: 200, body: { baseUrl: "https://host.test/v1" } }),
  },
  {
    method: "POST",
    path: "/login",
    public: true,
    body: ["clientName", "extensions"],
    handle: async (ctx) => {
      calls.push(ctx);
      return { status: 200, body: { ok: true } };
    },
  },
];

const app = transport({
  baseUrl: "https://host.test/v1",
  maxRequestBytes: 32,
  origins: ["https://client.test", "http://localhost:3000"],
  authenticate: async () => {
    authCalls += 1;
    return principal;
  },
  routes,
});

function request(path: string, init?: RequestInit): Request {
  return new Request(`https://host.test${path}`, init);
}

describe("Web transport", () => {
  test("decodes template params, validates query shape, and builds a JSON response", async () => {
    calls.length = 0;
    const response = await app(request("/v1/resources/r%201?view=full"));
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("application/json");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(calls.at(-1)?.params.uid).toBe("r 1");
    expect(calls.at(-1)?.query.view).toBe("full");
  });

  test("rejects repeated, undeclared, malformed, and slash-encoded targets", async () => {
    for (const path of [
      "/v1/resources/a?view=x&view=y",
      "/v1/resources/a?other=x",
      "/v1/resources/%2F",
      "/v1/resources/%ZZ",
    ]) {
      expect((await app(request(path))).status).toBe(400);
    }
  });

  test("authenticates before parsing malformed JSON and rejects unknown top-level members", async () => {
    authCalls = 0;
    const before = calls.length;
    const malformed = await app(
      request("/v1/resources", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": "key-123456789012" },
        body: "{",
      }),
    );
    expect(malformed.status).toBe(400);
    expect(authCalls).toBe(1);
    expect(calls.length).toBe(before);
    const extra = await app(
      request("/v1/resources", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": "key-123456789012" },
        body: JSON.stringify({ name: "n", admin: true }),
      }),
    );
    expect(extra.status).toBe(400);
  });

  test("requires body and idempotency/generation headers where declared", async () => {
    const absent = await app(request("/v1/resources", { method: "POST" }));
    expect(absent.status).toBe(400);
    const missingKey = await app(
      request("/v1/resources", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "n" }),
      }),
    );
    expect(missingKey.status).toBe(400);
    const missingGeneration = await app(
      request("/v1/resources/r1", {
        method: "PUT",
        headers: { "Content-Type": "application/json", "Idempotency-Key": "key-123456789012" },
        body: JSON.stringify({ name: "n" }),
      }),
    );
    expect(missingGeneration.status).toBe(400);
  });

  test("enforces declared and streamed request limits", async () => {
    const declared = await app(
      request("/v1/resources", { method: "POST", headers: { "Content-Length": "33" } }),
    );
    expect(declared.status).toBe(413);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("x".repeat(33)));
        controller.close();
      },
    });
    const streamed = await app(
      new Request("https://host.test/v1/resources", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: stream,
        duplex: "half",
      } as RequestInit),
    );
    expect(streamed.status).toBe(413);
  });

  test("allows bodyless login and answers preflight without authentication", async () => {
    authCalls = 0;
    const login = await app(request("/v1/login", { method: "POST" }));
    expect(login.status).toBe(200);
    expect(login.headers.get("Cache-Control")).toBe("no-store");
    const preflight = await app(
      request("/v1/does-not-exist", {
        method: "OPTIONS",
        headers: {
          Origin: "http://localhost:3000",
          "Access-Control-Request-Method": "POST",
          "Access-Control-Request-Headers": "content-type,idempotency-key",
        },
      }),
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe("http://localhost:3000");
    expect(authCalls).toBe(0);
  });

  test("keeps application errors safe and honors HEAD response semantics", async () => {
    const missing = await app(request("/v1/no-route"));
    expect(missing.status).toBe(404);
    expect(missing.headers.get("Content-Type")).toContain("application/problem+json");
    expect(await missing.json()).toMatchObject({
      type: "https://takoform.com/v1/problems/not-found",
      status: 404,
    });
    const head = await app(request("/v1/resources/a", { method: "HEAD" }));
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
  });
});

describe("ExactUrl", () => {
  test("accepts valid canonical URLs and rejects invalid identities", () => {
    expect(validExactUrl("https://forms.example.test/v1/form")).toBe(true);
    expect(validExactUrl("https://forms.example.test/a/")).toBe(true);
    for (const value of [
      "http://forms.example.test/a",
      "https://Forms.example.test/a",
      "https://user@forms.example.test/a",
      "https://forms.example.test:443/a",
      "https://forms.example.test/a?x=1",
      "https://forms.example.test/a#part",
      "https://forms.example.test/a//b",
      "https://forms.example.test/%2e%2e/a",
      "https://127.0.0.1/a",
      "https://forms.example.test/%FF",
      "https://forms.example.test/" + "a".repeat(2040),
    ])
      expect(validExactUrl(value)).toBe(false);
    expect(validExactUrl(null)).toBe(false);
  });
});
