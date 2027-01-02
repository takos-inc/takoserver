import { describe, expect, test } from "bun:test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  fetchPinnedArtifact,
  pinnedArtifactRequestOptions,
} from "../src/edge-v2/artifact-pinning.ts";
import { createArtifactFetcher, sha256Hex } from "../src/edge-v2/index.ts";

describe("Edge v2 artifact HTTPS connection pinning", () => {
  test("connects to the validated address while retaining the URL Host and TLS identity", () => {
    const options = pinnedArtifactRequestOptions(
      new URL("https://artifacts.example.net:8443/releases/worker.js"),
      ["93.184.216.34"],
    );
    expect(options).toEqual({
      hostname: "93.184.216.34",
      port: 8443,
      path: "/releases/worker.js",
      method: "GET",
      headers: {
        Host: "artifacts.example.net:8443",
        "Accept-Encoding": "identity",
      },
      servername: "artifacts.example.net",
      rejectUnauthorized: true,
      agent: false,
    });
  });

  test("rejects an unverified or non-public address before a connection can be created", () => {
    const url = new URL("https://artifacts.example.net/worker.js");
    expect(() => pinnedArtifactRequestOptions(url, [])).toThrow();
    expect(() => pinnedArtifactRequestOptions(url, ["127.0.0.1"])).toThrow();
    expect(() => pinnedArtifactRequestOptions(url, ["93.184.216.34", "127.0.0.1"])).toThrow();
  });
});

test("the transport of a self-hosted server repeats only what can pass", async () => {
  const bytes = new TextEncoder().encode("x".repeat(100_000));
  const origin = "https://artifacts.cloudflare.net";
  const files = ["busy", "cut", "reset", "silent", "mute", "gone", "good"];
  const manifest = async (paths: readonly string[]) =>
    new TextEncoder().encode(
      JSON.stringify({
        files: await Promise.all(
          paths.map(async (path) => ({
            path,
            url: `${origin}/${path}`,
            sha256: await sha256Hex(bytes),
          })),
        ),
      }),
    );
  const tries: Record<string, number> = {};
  let listed = new Uint8Array();
  const closed: string[] = [];
  const server = http.createServer((request, response) => {
    const path = request.url!.slice(1);
    tries[path] = (tries[path] ?? 0) + 1;
    response.on("close", () => closed.push(path));
    if (path === "gone") return response.writeHead(404).end();
    if (path === "manifest") return response.end(listed);
    if (tries[path] > 1 || path === "good")
      return response.writeHead(200, { "Content-Length": bytes.byteLength }).end(bytes);
    if (path === "busy") return response.writeHead(503, { "Retry-After": "1" }).end();
    if (path === "reset") return request.socket.destroy();
    if (path === "mute") return;
    response.writeHead(200, { "Content-Length": bytes.byteLength });
    response.write(bytes.subarray(0, 50_000), () => {
      if (path === "cut") request.socket.destroy();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const local = {
    request: ((options: http.RequestOptions, answer: (incoming: http.IncomingMessage) => void) =>
      http.request(
        { ...options, hostname: "127.0.0.1", port },
        answer,
      )) as unknown as typeof import("node:https").request,
  };
  const artifacts = createArtifactFetcher({
    pauses: [1, 1, 1],
    stallMs: 200,
    checkHost: async () => undefined,
    fetch: ((url: string, { signal }: { signal: AbortSignal }) =>
      fetchPinnedArtifact(
        new URL(url),
        ["93.184.216.34"],
        signal,
        local,
      )) as unknown as typeof fetch,
  });
  const get = async (paths: readonly string[]) => {
    listed = await manifest(paths);
    return artifacts.fetchManifest({ url: `${origin}/manifest`, sha256: await sha256Hex(listed) });
  };
  try {
    const started = performance.now();
    const passing = files.filter((path) => path !== "gone");
    const result = await get(passing);
    expect(result.files.map((file) => [file.path, file.bytes.byteLength])).toEqual(
      passing.map((path) => [path, bytes.byteLength]),
    );
    expect(tries).toEqual({ manifest: 1, busy: 2, cut: 2, reset: 2, silent: 2, mute: 2, good: 1 });
    expect(performance.now() - started).toBeGreaterThanOrEqual(995);
    await expect(get(["good", "gone"])).rejects.toThrow(
      "The host answered artifact file gone with HTTP 404",
    );
    expect(tries.gone).toBe(1);
    // A silent connection is not left open.
    const ended = (name: string) => closed.filter((path) => path === name).length;
    for (let left = 100; left > 0 && ended("silent") + ended("mute") < 4; left -= 1)
      await new Promise((resolve) => setTimeout(resolve, 10));
    expect([ended("silent"), ended("mute")]).toEqual([2, 2]);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
