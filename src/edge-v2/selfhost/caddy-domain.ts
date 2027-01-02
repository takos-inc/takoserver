import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { Observation, Resource } from "../../core/model.ts";
import { customerText, type DomainPort, EdgeV2PortError, type PortContext } from "../ports.ts";
import { canonicalCustomDomainHostname } from "../network.ts";

export interface DnsInstruction {
  readonly type: "CNAME" | "A" | "AAAA" | "TXT";
  readonly name: string;
  readonly value: string;
  readonly purpose: "routing" | "ownership" | "tls_validation";
}

export interface CaddyDomainTargetInfo {
  readonly upstreamUrl: string;
  readonly public: boolean;
}

export interface SelfHostDomainOptions {
  /** Edge CNAME target hostname advertised to customers (e.g. "edge.selfhost.example"). */
  readonly cnameTarget?: string;
  readonly baseDomain?: string;
  readonly now?: () => number;
  /** Resolves a Worker or Container resourceUid to its upstream URL and exposure. */
  readonly resolveTarget: (
    organization: string,
    targetUid: string,
  ) => Promise<CaddyDomainTargetInfo | null> | CaddyDomainTargetInfo | null;
  /** Whether the hostname reaches this Host. Used during `?refresh=true` observation. */
  readonly verifyDns?: (hostname: string, cnameTarget: string) => Promise<boolean> | boolean;
  /** The TXT values of one name, or none. Without it no hostname is ever verified:
   * every organization shares the routing target, so routing proves no owner. */
  readonly resolveTxt?: (name: string) => Promise<readonly string[]> | readonly string[];
  /** Optional live TLS certificate check (e.g. Caddy ACME state) used during `?refresh=true`. */
  readonly verifyTls?: (hostname: string) => Promise<boolean> | boolean;
}

export function isSelfHostReservedDomain(
  hostname: string,
  baseDomain?: string,
  cnameTarget?: string,
): boolean {
  const canonical = canonicalCustomDomainHostname(hostname);
  if (!canonical) return false;
  const bases = baseDomain
    ? [baseDomain]
    : ["workers.selfhost.invalid", "containers.selfhost.invalid"];
  return (
    bases.some((base) => {
      const reserved = canonicalCustomDomainHostname(base);
      return reserved !== null && (canonical === reserved || canonical.endsWith(`.${reserved}`));
    }) || canonical === canonicalCustomDomainHostname(cnameTarget ?? "ingress.selfhost.invalid")
  );
}

interface DomainRecord {
  readonly organization: string;
  readonly uid: string;
  readonly hostname: string;
  targetUid: string;
  upstreamUrl: string;
  tlsMinVersion: "1.2" | "1.3";
  tlsCertificateId: string;
  dnsVerified: boolean;
  tlsReady: boolean;
}

export interface SelfHostDomainPort extends DomainPort {
  /** Returns deterministic Caddy JSON config covering all active custom domains. */
  generateCaddyConfig(): {
    apps: {
      http: {
        servers: {
          edge: {
            listen: string[];
            routes: Array<{
              match: Array<{ host: string[] }>;
              handle: Array<{ handler: string; upstreams: Array<{ dial: string }> }>;
            }>;
          };
        };
      };
      tls: {
        automation: {
          policies: Array<{ subjects: string[]; issuers: Array<{ module: string }> }>;
        };
        connection_policies: Array<{
          match: { sni: string[] };
          protocol_min: "tls1.2" | "tls1.3";
        }>;
      };
    };
  };
  inspect(organization: string, resourceUid: string): DomainRecord | null;
}

export function createSelfHostDomainPort(options: SelfHostDomainOptions): SelfHostDomainPort {
  const cnameTarget = options.cnameTarget ?? "ingress.selfhost.invalid";
  const now = options.now ?? Date.now;
  const records = new Map<string, DomainRecord>();
  const key = (org: string, uid: string) => `${org}\0${uid}`;

  const ownershipRecord = (organization: string, hostname: string): DnsInstruction => ({
    type: "TXT",
    name: `_takoserver.${hostname}`,
    // Not a secret. Publishing it says which organization the name's owner chose.
    value: `takoserver-domain=${bytesToHex(
      sha256(new TextEncoder().encode(JSON.stringify([organization, hostname]))),
    )}`,
    purpose: "ownership",
  });
  const dnsRecordsFor = (organization: string, hostname: string): DnsInstruction[] => [
    { type: "CNAME", name: hostname, value: cnameTarget, purpose: "routing" },
    ownershipRecord(organization, hostname),
  ];
  const isDnsVerified = async (organization: string, hostname: string): Promise<boolean> => {
    if (!options.verifyDns || !options.resolveTxt) return false;
    const proof = ownershipRecord(organization, hostname);
    return (
      (await options.resolveTxt(proof.name)).includes(proof.value) &&
      (await options.verifyDns(hostname, cnameTarget))
    );
  };

  const tlsStatusFor = (dnsVerified: boolean, tlsReady: boolean) =>
    !dnsVerified ? "pending_dns" : tlsReady ? "active" : "issuing";

  return {
    inspect(organization, resourceUid) {
      return records.get(key(organization, resourceUid)) ?? null;
    },

    generateCaddyConfig() {
      const sorted = [...records.values()]
        .filter((rec) => rec.dnsVerified)
        .sort((a, b) => a.hostname.localeCompare(b.hostname));
      return {
        apps: {
          http: {
            servers: {
              edge: {
                listen: [":443"],
                routes: sorted.map((rec) => {
                  const upstream = new URL(rec.upstreamUrl);
                  const port = upstream.port || (upstream.protocol === "https:" ? "443" : "80");
                  return {
                    match: [{ host: [rec.hostname] }],
                    handle: [
                      {
                        handler: "reverse_proxy",
                        upstreams: [{ dial: `${upstream.hostname}:${port}` }],
                      },
                    ],
                  };
                }),
              },
            },
          },
          tls: {
            automation: {
              policies: sorted.map((rec) => ({
                subjects: [rec.hostname],
                issuers: [{ module: "acme" }],
              })),
            },
            connection_policies: sorted.map((rec) => ({
              match: { sni: [rec.hostname] },
              protocol_min: rec.tlsMinVersion === "1.3" ? "tls1.3" : "tls1.2",
            })),
          },
        },
      };
    },

    async provision(ctx: PortContext): Promise<Observation> {
      const hostname = canonicalCustomDomainHostname(String(ctx.job.spec.hostname));
      if (!hostname) {
        throw new EdgeV2PortError(
          "domain_not_allowed",
          customerText`The hostname is not valid`,
          "none",
        );
      }
      if (isSelfHostReservedDomain(hostname, options.baseDomain, cnameTarget)) {
        throw new EdgeV2PortError(
          "domain_not_allowed",
          customerText`This host reserves the hostname for itself`,
          "none",
        );
      }
      if (ownershipRecord(ctx.job.organization, hostname).name.length > 253) {
        throw new EdgeV2PortError(
          "domain_not_allowed",
          customerText`The hostname is too long for its ownership record`,
          "none",
        );
      }
      const targetUid = (ctx.job.spec.target as { resourceUid: string }).resourceUid;
      const tlsMinVersion = (ctx.job.spec.tlsMinVersion as "1.2" | "1.3" | undefined) ?? "1.2";

      const targetInfo = await options.resolveTarget(ctx.job.organization, targetUid);
      if (!targetInfo) {
        throw new EdgeV2PortError(
          "target_unavailable",
          customerText`Target ${targetUid} was not found`,
          "none",
        );
      }
      if (!targetInfo.public) {
        throw new EdgeV2PortError(
          "target_not_public",
          customerText`Target ${targetUid} does not expose a public HTTP origin`,
          "none",
        );
      }

      const k = key(ctx.job.organization, ctx.job.resourceUid);
      if ([...records].some(([otherKey, rec]) => otherKey !== k && rec.hostname === hostname)) {
        throw new EdgeV2PortError(
          "domain_not_allowed",
          customerText`The hostname is already in use`,
          "none",
        );
      }
      const existing = records.get(k);
      const dnsVerified = await isDnsVerified(ctx.job.organization, hostname);
      const tlsReady = existing?.tlsReady
        ? true
        : dnsVerified && options.verifyTls
          ? await options.verifyTls(hostname)
          : false;

      // Updating target preserves existing TLS state without dropping the certificate.
      const record: DomainRecord = {
        organization: ctx.job.organization,
        uid: ctx.job.resourceUid,
        hostname,
        targetUid,
        upstreamUrl: targetInfo.upstreamUrl,
        tlsMinVersion,
        tlsCertificateId: existing?.tlsCertificateId ?? `acme_${hostname}`,
        dnsVerified,
        tlsReady,
      };
      records.set(k, record);

      const tlsStatus = tlsStatusFor(dnsVerified, tlsReady);
      return {
        observed: {
          exists: true,
          ready: dnsVerified && tlsReady && tlsStatus === "active",
          hostname,
          targetResourceUid: targetUid,
          tlsMinVersion,
          dnsVerified,
          tlsReady,
          tlsStatus,
        },
        output: {
          hostname,
          url: `https://${hostname}`,
          dnsRecords: dnsRecordsFor(ctx.job.organization, hostname),
        },
        observedAt: new Date(ctx.now()).toISOString(),
      };
    },

    async remove(ctx: PortContext): Promise<void> {
      records.delete(key(ctx.job.organization, ctx.job.resourceUid));
    },

    async observe(organization: string, resource: Resource): Promise<Observation> {
      const record = records.get(key(organization, resource.uid));
      if (!record) {
        return {
          observed: { exists: false },
          output: {},
          observedAt: new Date(now()).toISOString(),
        };
      }
      const dnsVerified = await isDnsVerified(organization, record.hostname);
      const tlsReady =
        dnsVerified && options.verifyTls
          ? await options.verifyTls(record.hostname)
          : record.tlsReady;
      record.dnsVerified = dnsVerified;
      record.tlsReady = tlsReady;
      const tlsStatus = tlsStatusFor(dnsVerified, tlsReady);
      return {
        observed: {
          exists: true,
          ready: dnsVerified && tlsReady && tlsStatus === "active",
          hostname: record.hostname,
          targetResourceUid: record.targetUid,
          tlsMinVersion: record.tlsMinVersion,
          dnsVerified,
          tlsReady,
          tlsStatus,
        },
        output: {
          hostname: record.hostname,
          url: `https://${record.hostname}`,
          dnsRecords: dnsRecordsFor(organization, record.hostname),
        },
        observedAt: new Date(now()).toISOString(),
      };
    },
  };
}
