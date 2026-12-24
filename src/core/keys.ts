import { canonical } from "./json.ts";
import { invalid, invalidSpec } from "./problem.ts";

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
type Cipher = { iv: string; data: string };
export type Sealed = { names: string[]; expiresAt?: number } & (
  | Cipher
  | { snapshot: string; values: Cipher[] }
);

// An omitted input may narrow an already sealed set without decrypting it in
// the transaction. Each ciphertext is authenticated to its snapshot and name.
export function retainInputs(sealed: Sealed | null, names: readonly string[]): Sealed | null {
  if (!names.length) return null;
  if (!sealed || new Set(names).size !== names.length) return invalidSpec();
  const sorted = [...names].sort();
  if (canonical(sorted) === canonical(sealed.names)) return sealed;
  if (!("values" in sealed)) return invalidSpec();
  const values = sorted.map((name) => sealed.values[sealed.names.indexOf(name)] ?? invalidSpec());
  return { ...sealed, names: sorted, values };
}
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
    const names = Object.keys(inputs).sort();
    const encrypt = async (aad: unknown, value: unknown): Promise<Cipher> => {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const data = await crypto.subtle.encrypt(
        {
          name: "AES-GCM",
          iv,
          additionalData: utf8.encode(canonical(aad)),
        },
        this.encryption,
        utf8.encode(canonical(value)),
      );
      return { iv: encode(iv), data: encode(data) };
    };
    // Only the bounded Form profile can request subset retention. Avoid a
    // crypto call per member for arbitrary larger Core envelopes.
    if (!names.length || names.length > 64)
      return { names, ...(await encrypt([organization, uid, names], inputs)) };
    const snapshot = crypto.randomUUID();
    const values = await Promise.all(
      names.map((name) => encrypt(["member", organization, uid, snapshot, name], inputs[name])),
    );
    return { names, snapshot, values };
  }
  async open(organization: string, uid: string, sealed: Sealed): Promise<Record<string, string>> {
    const decrypt = async (aad: unknown, cipher: Cipher) => {
      const bytes = await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: unpack(cipher.iv),
          additionalData: utf8.encode(canonical(aad)),
        },
        this.encryption,
        unpack(cipher.data),
      );
      return JSON.parse(decode.decode(bytes));
    };
    if (!("values" in sealed)) return decrypt([organization, uid, sealed.names], sealed);
    if (
      !sealed.names.length ||
      sealed.names.length !== sealed.values.length ||
      new Set(sealed.names).size !== sealed.names.length
    )
      return invalid();
    return Object.fromEntries(
      await Promise.all(
        sealed.names.map(async (name, index) => {
          const value = await decrypt(
            ["member", organization, uid, sealed.snapshot, name],
            sealed.values[index]!,
          );
          if (typeof value !== "string") return invalid();
          return [name, value];
        }),
      ),
    );
  }
}
