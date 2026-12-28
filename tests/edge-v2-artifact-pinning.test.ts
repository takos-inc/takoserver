import { describe, expect, test } from "bun:test";
import { pinnedArtifactRequestOptions } from "../src/edge-v2/artifact-pinning.ts";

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
