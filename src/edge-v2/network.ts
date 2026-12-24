const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const DNS_INPUT_RE = /^[A-Za-z0-9.-]+$/;
const IPV4_NUMERIC_ENDING_RE = /^(?:[0-9]+|0x[0-9a-f]*)$/;
const CONTAINER_IMAGE_RE =
  /^([a-z0-9.-]+)(?::([1-9][0-9]{0,4}))?\/([a-z0-9._/-]+)(?::([A-Za-z0-9_][A-Za-z0-9_.-]{0,127}))?@sha256:([a-f0-9]{64})$/;
const CONTAINER_REPO_PART_RE = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/;
const CONTAINER_HEALTH_PART_RE = /^(?:[A-Za-z0-9._~!$&'()*+,;=:@-]|%[a-fA-F0-9]{2})+$/;

const RESERVED_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".invalid",
  ".test",
  ".example",
  ".home.arpa",
  ".lan",
] as const;

interface CidrV4 {
  readonly base: number;
  readonly bits: number;
}

interface CidrV6 {
  readonly base: bigint;
  readonly bits: number;
}

function maskV4(bits: number): number {
  return bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
}

function maskV6(bits: number): bigint {
  if (bits === 0) return 0n;
  const all = (1n << 128n) - 1n;
  return (all << BigInt(128 - bits)) & all;
}

export function parseIpv4(raw: string): number | null {
  const parts = raw.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^(?:0|[1-9][0-9]{0,2})$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = ((value << 8) | octet) >>> 0;
  }
  return value;
}

export function formatIpv4(value: number): string {
  return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff].join(
    ".",
  );
}

export function parseIpv6(raw: string): bigint | null {
  if (!raw || raw.includes("%") || raw.includes(" ") || raw.length > 45) return null;
  let input = raw.toLowerCase();
  // Convert embedded IPv4 tail if present (e.g. ::ffff:127.0.0.1)
  if (input.includes(".")) {
    const lastColon = input.lastIndexOf(":");
    if (lastColon === -1) return null;
    const v4 = parseIpv4(input.slice(lastColon + 1));
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    input = `${input.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const doubleColon = input.indexOf("::");
  let groups: string[];
  if (doubleColon !== -1) {
    if (input.indexOf("::", doubleColon + 2) !== -1) return null;
    const leftRaw = input.slice(0, doubleColon);
    const rightRaw = input.slice(doubleColon + 2);
    const left = leftRaw ? leftRaw.split(":") : [];
    const right = rightRaw ? rightRaw.split(":") : [];
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...new Array<string>(missing).fill("0"), ...right];
  } else {
    groups = input.split(":");
    if (groups.length !== 8) return null;
  }

  let result = 0n;
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    result = (result << 16n) | BigInt(Number.parseInt(group, 16));
  }
  return result;
}

export function formatIpv6(value: bigint): string {
  const groups: number[] = [];
  for (let i = 7; i >= 0; i -= 1) {
    groups.push(Number((value >> BigInt(i * 16)) & 0xffffn));
  }
  let bestStart = -1;
  let bestLen = 0;
  let runStart = -1;
  let runLen = 0;
  for (let i = 0; i < 8; i += 1) {
    if (groups[i] === 0) {
      if (runStart === -1) runStart = i;
      runLen += 1;
      if (runLen > bestLen) {
        bestStart = runStart;
        bestLen = runLen;
      }
    } else {
      runStart = -1;
      runLen = 0;
    }
  }
  if (bestLen < 2) return groups.map((g) => g.toString(16)).join(":");
  const left = groups
    .slice(0, bestStart)
    .map((g) => g.toString(16))
    .join(":");
  const right = groups
    .slice(bestStart + bestLen)
    .map((g) => g.toString(16))
    .join(":");
  return `${left}::${right}`;
}

function mustCidrV4(text: string): CidrV4 {
  const [ip, prefix] = text.split("/");
  const base = parseIpv4(ip ?? "");
  const bits = Number(prefix);
  if (base === null || !Number.isInteger(bits) || bits < 0 || bits > 32) {
    throw new Error(`Invalid IPv4 CIDR: ${text}`);
  }
  return { base: (base & maskV4(bits)) >>> 0, bits };
}

function mustCidrV6(text: string): CidrV6 {
  const [ip, prefix] = text.split("/");
  const base = parseIpv6(ip ?? "");
  const bits = Number(prefix);
  if (base === null || !Number.isInteger(bits) || bits < 0 || bits > 128) {
    throw new Error(`Invalid IPv6 CIDR: ${text}`);
  }
  return { base: base & maskV6(bits), bits };
}

const BLOCKED_V4: readonly CidrV4[] = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/4",
  "240.0.0.0/4",
].map(mustCidrV4);

const BLOCKED_V6: readonly CidrV6[] = [
  "::/128",
  "::1/128",
  "::ffff:0:0/96",
  "64:ff9b::/96",
  "100::/64",
  "2001:db8::/32",
  "fc00::/7",
  "fe80::/10",
  "ff00::/8",
].map(mustCidrV6);

const GLOBAL_UNICAST_V6 = mustCidrV6("2000::/3");

function overlapsV4(a: CidrV4, b: CidrV4): boolean {
  const minBits = Math.min(a.bits, b.bits);
  const mask = maskV4(minBits);
  return (a.base & mask) >>> 0 === (b.base & mask) >>> 0;
}

function overlapsV6(a: CidrV6, b: CidrV6): boolean {
  const minBits = Math.min(a.bits, b.bits);
  const mask = maskV6(minBits);
  return (a.base & mask) === (b.base & mask);
}

export function isPublicUnicastIpv4(ip: number): boolean {
  const candidate: CidrV4 = { base: ip >>> 0, bits: 32 };
  return BLOCKED_V4.every((blocked) => !overlapsV4(blocked, candidate));
}

export function isPublicUnicastIpv6(ip: bigint): boolean {
  const candidate: CidrV6 = { base: ip, bits: 128 };
  if (!overlapsV6(GLOBAL_UNICAST_V6, candidate)) return false;
  return BLOCKED_V6.every((blocked) => !overlapsV6(blocked, candidate));
}

export function isPublicUnicastIp(raw: string): boolean {
  const v4 = parseIpv4(raw);
  if (v4 !== null) return isPublicUnicastIpv4(v4);
  const v6 = parseIpv6(raw);
  if (v6 !== null) return isPublicUnicastIpv6(v6);
  return false;
}

export function validDnsName(name: string): boolean {
  if (name.length > 253 || !name.includes(".")) return false;
  for (const label of name.split(".")) {
    if (!DNS_LABEL_RE.test(label)) return false;
  }
  return true;
}

export function isReservedHost(name: string): boolean {
  if (name === "localhost") return true;
  return RESERVED_HOST_SUFFIXES.some((suffix) => name.endsWith(suffix));
}

export function isUrlIpv4Spelling(name: string): boolean {
  const lastDot = name.lastIndexOf(".");
  const lastLabel = name.slice(lastDot + 1);
  return IPV4_NUMERIC_ENDING_RE.test(lastLabel);
}

export function validPublicDnsName(name: string): boolean {
  return validDnsName(name) && !isUrlIpv4Spelling(name) && !isReservedHost(name);
}

export function canonicalCustomDomainHostname(input: string): string | null {
  if (!DNS_INPUT_RE.test(input) || input.endsWith(".")) return null;
  const lower = input.toLowerCase();
  if (!validPublicDnsName(lower)) return null;
  try {
    const parsed = new URL(`https://${lower}/`);
    if (parsed.hostname !== lower) return null;
  } catch {
    return null;
  }
  return lower;
}

export function validFetchHost(input: string): boolean {
  if (!input || input.endsWith(".") || input.startsWith("[")) return false;
  try {
    const parsed = new URL(`https://${input}/`);
    const ascii = parsed.hostname.toLowerCase();
    if (!ascii || ascii.endsWith(".")) return false;
    return validPublicDnsName(ascii);
  } catch {
    return false;
  }
}

export function validArtifactUrl(input: string): boolean {
  const prefix = "https://";
  if (
    input.length < prefix.length ||
    input.slice(0, prefix.length).toLowerCase() !== prefix ||
    /[?#\\]/.test(input)
  ) {
    return false;
  }
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code < 0x21 || code > 0x7e) return false;
  }
  const rest = input.slice(prefix.length);
  const slashIdx = rest.indexOf("/");
  const authority = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
  if (!authority || authority.includes("@")) return false;
  const colonIdx = authority.indexOf(":");
  const host = colonIdx === -1 ? authority : authority.slice(0, colonIdx);
  if (colonIdx !== -1) {
    const port = authority.slice(colonIdx + 1);
    if (!/^[1-9][0-9]{0,4}$/.test(port)) return false;
    const n = Number(port);
    if (n < 1 || n > 65535) return false;
  }
  let decodedHost: string;
  try {
    decodedHost = decodeURIComponent(host);
  } catch {
    return false;
  }
  return decodedHost.isWellFormed() && validFetchHost(decodedHost);
}

export function canonicalEgressAllowlistEntry(raw: string): string | null {
  if (raw.length === 0 || raw.length > 255 || /[\s?#\\@]/.test(raw)) return null;
  if (raw.includes("/")) {
    const parts = raw.split("/");
    if (parts.length !== 2) return null;
    const [addrStr, prefixStr] = parts;
    if (!addrStr || !prefixStr || !/^[1-9][0-9]{0,2}$/.test(prefixStr)) return null;
    const bits = Number(prefixStr);
    const v4 = parseIpv4(addrStr);
    if (v4 !== null) {
      if (bits < 1 || bits > 32) return null;
      const masked: CidrV4 = { base: (v4 & maskV4(bits)) >>> 0, bits };
      if (BLOCKED_V4.some((blocked) => overlapsV4(blocked, masked))) return null;
      return `${formatIpv4(masked.base)}/${bits}`;
    }
    const v6 = parseIpv6(addrStr);
    if (v6 !== null) {
      if (bits < 1 || bits > 128) return null;
      const masked: CidrV6 = { base: v6 & maskV6(bits), bits };
      if (!overlapsV6(GLOBAL_UNICAST_V6, masked) || bits < 3) return null;
      if (BLOCKED_V6.some((blocked) => overlapsV6(blocked, masked))) return null;
      return `${formatIpv6(masked.base)}/${bits}`;
    }
    return null;
  }
  const v4 = parseIpv4(raw);
  if (v4 !== null) return isPublicUnicastIpv4(v4) ? formatIpv4(v4) : null;
  const v6 = parseIpv6(raw);
  if (v6 !== null) return isPublicUnicastIpv6(v6) ? formatIpv6(v6) : null;
  return canonicalCustomDomainHostname(raw);
}

export function validContainerImage(image: string): boolean {
  if (image.length === 0 || image.length > 512) return false;
  const match = CONTAINER_IMAGE_RE.exec(image);
  if (!match) return false;
  const registry = match[1];
  const port = match[2];
  const repository = match[3];
  if (!registry || !repository || registry.endsWith(".") || !validFetchHost(registry)) return false;
  if (port !== undefined) {
    const n = Number(port);
    if (!Number.isSafeInteger(n) || n < 1 || n > 65535) return false;
  }
  for (const part of repository.split("/")) {
    if (!CONTAINER_REPO_PART_RE.test(part)) return false;
  }
  return true;
}

export function validContainerHealthPath(path: string): boolean {
  if (path === "/") return true;
  if (path.length < 2 || path.length > 2048 || !path.startsWith("/")) return false;
  for (const part of path.slice(1).split("/")) {
    if (!CONTAINER_HEALTH_PART_RE.test(part)) return false;
    let decoded: string;
    try {
      decoded = decodeURIComponent(part);
    } catch {
      return false;
    }
    if (
      !decoded.isWellFormed() ||
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\")
    ) {
      return false;
    }
    for (let i = 0; i < decoded.length; i += 1) {
      const code = decoded.charCodeAt(i);
      if (code < 0x20 || code === 0x7f) return false;
    }
  }
  return true;
}

/** Validates a clean relative POSIX file path for artifact manifests. */
export function validManifestRelativePath(path: string): boolean {
  if (
    path.length === 0 ||
    path.length > 1024 ||
    path.startsWith("/") ||
    path.endsWith("/") ||
    path.includes("\\") ||
    path.includes("?") ||
    path.includes("#") ||
    path.includes("\0") ||
    !path.isWellFormed()
  ) {
    return false;
  }
  for (const seg of path.split("/")) {
    if (seg === "" || seg === "." || seg === "..") return false;
    for (let i = 0; i < seg.length; i += 1) {
      const code = seg.charCodeAt(i);
      if (code < 0x20 || code === 0x7f) return false;
    }
  }
  return true;
}
