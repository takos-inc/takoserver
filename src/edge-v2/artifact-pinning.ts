import type { IncomingMessage } from "node:http";
import { isPublicUnicastIp, validPublicDnsName } from "./network.ts";

/** Options for one direct TLS connection. The URL hostname remains the HTTP and TLS identity. */
export function pinnedArtifactRequestOptions(url: URL, addresses: readonly string[]) {
  const selected = addresses[0];
  if (
    url.protocol !== "https:" ||
    !validPublicDnsName(url.hostname) ||
    !selected ||
    addresses.some((address) => !isPublicUnicastIp(address))
  ) {
    throw new Error("Artifact endpoint is not a verified public HTTPS address");
  }
  return {
    hostname: selected,
    port: url.port ? Number(url.port) : 443,
    path: `${url.pathname}${url.search}`,
    method: "GET" as const,
    headers: { Host: url.host, "Accept-Encoding": "identity" },
    servername: url.hostname,
    rejectUnauthorized: true as const,
    agent: false as const,
  };
}

/** Connect to a checked address. This is the transport of a self-hosted server. */
export async function fetchPinnedArtifact(
  url: URL,
  addresses: readonly string[],
  signal: AbortSignal,
  transport?: Pick<typeof import("node:https"), "request">,
): Promise<Response> {
  const requestOptions = { ...pinnedArtifactRequestOptions(url, addresses), signal };
  // Node modules are loaded only by the self-host default transport. Browser Worker
  // bundles keep their explicit fetch transport and do not load these modules.
  const httpsModuleName = "node:https";
  const streamModuleName = "node:stream";
  const https =
    transport ??
    ((await import(/* @vite-ignore */ httpsModuleName)) as typeof import("node:https"));
  const { Readable } = (await import(
    /* @vite-ignore */ streamModuleName
  )) as typeof import("node:stream");
  return new Promise<Response>((resolve, reject) => {
    const request = https.request(requestOptions, (incoming: IncomingMessage) => {
      const status = incoming.statusCode ?? 502;
      const headers = new Headers();
      for (const name of ["content-length", "content-encoding", "retry-after"] as const) {
        const value = incoming.headers[name];
        if (typeof value === "string") headers.set(name, value);
      }
      if (status !== 200) {
        incoming.destroy();
        const shown = status >= 200 && status <= 599 ? status : 502;
        resolve(new Response(null, { status: shown, headers }));
        return;
      }
      resolve(
        new Response(Readable.toWeb(incoming) as unknown as ReadableStream<Uint8Array>, {
          status,
          headers,
        }),
      );
    });
    request.once("error", reject);
    request.end();
  });
}
