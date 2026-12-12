import { canonical } from "./json.ts";
import { invalid } from "./problem.ts";

const utf8 = new TextEncoder();
const decode = new TextDecoder("utf-8", { fatal: true });
function encode(data: ArrayBuffer | Uint8Array) {
  const bytes = new Uint8Array(data);
  let s = "";
  for (let i = 0; i < bytes.length; i += 8192)
    s += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(s).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}
function unpack(s: string) {
  if (!/^[\w-]+$/.test(s)) invalid();
  const bytes = Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), (v) =>
    v.charCodeAt(0),
  );
  if (encode(bytes) !== s) invalid();
  return bytes;
}
export type Sealed = { names: string[]; iv: string; data: string; expiresAt?: number };
export class HostKeys {
  private constructor(
    private readonly comparison: CryptoKey,
    private readonly encryption: CryptoKey,
  ) {}
  static async fromBytes(comparison: Uint8Array<ArrayBuffer>, encryption: Uint8Array<ArrayBuffer>) {
    if (
      comparison.length !== 32 ||
      encryption.length !== 32 ||
      comparison.every((x, i) => x === encryption[i])
    )
      throw new Error("Independent 256-bit keys required");
    return new HostKeys(
      await crypto.subtle.importKey("raw", comparison, { name: "HMAC", hash: "SHA-256" }, false, [
        "sign",
        "verify",
      ]),
      await crypto.subtle.importKey("raw", encryption, "AES-GCM", false, ["encrypt", "decrypt"]),
    );
  }
  async digest(scope: string, data: unknown) {
    return encode(
      await crypto.subtle.sign("HMAC", this.comparison, utf8.encode(canonical([scope, data]))),
    );
  }
  async cursor(scope: unknown, last: string, now: number) {
    const payload = encode(utf8.encode(canonical([last, now + 3600000])));
    return payload + "." + (await this.digest("cursor", [scope, payload]));
  }
  async resume(scope: unknown, cursor: string | undefined, now: number): Promise<string | null> {
    if (cursor === undefined) return null;
    try {
      if (cursor.length > 8192) invalid();
      const [payload, signature, ...extra] = cursor.split(".");
      if (
        !payload ||
        !signature ||
        extra.length ||
        !(await crypto.subtle.verify(
          "HMAC",
          this.comparison,
          unpack(signature),
          utf8.encode(canonical(["cursor", [scope, payload]])),
        ))
      )
        invalid();
      const [last, expires] = JSON.parse(decode.decode(unpack(payload)));
      if (typeof last !== "string" || !Number.isSafeInteger(expires) || expires <= now) invalid();
      return last;
    } catch {
      return invalid();
    }
  }
  async seal(organization: string, uid: string, inputs: Record<string, string>): Promise<Sealed> {
    const iv = crypto.getRandomValues(new Uint8Array(12)),
      names = Object.keys(inputs).sort();
    const data = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: utf8.encode(canonical([organization, uid, names])) },
      this.encryption,
      utf8.encode(canonical(inputs)),
    );
    return { names, iv: encode(iv), data: encode(data) };
  }
  async open(organization: string, uid: string, sealed: Sealed): Promise<Record<string, string>> {
    const bytes = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: unpack(sealed.iv),
        additionalData: utf8.encode(canonical([organization, uid, sealed.names])),
      },
      this.encryption,
      unpack(sealed.data),
    );
    return JSON.parse(decode.decode(bytes));
  }
}
