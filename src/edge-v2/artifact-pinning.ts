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
