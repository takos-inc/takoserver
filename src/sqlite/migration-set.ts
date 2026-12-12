import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

export type MigrationEntry = Readonly<{ path: string; sha256: string }>;
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const hash = /^[a-f0-9]{64}$/;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const invalid = (detail: string) => Object.assign(new Error(detail), { name: "artifact_invalid" });
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));
const exact = (value: Record<string, unknown>, keys: string[]) =>
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

function parseJsonNoDuplicates(bytes: Uint8Array): unknown {
  let text: string;
  try {
    if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) throw invalid("BOM");
    text = utf8.decode(bytes);
  } catch {
    throw invalid("invalid UTF-8 manifest");
  }
  let i = 0;
  const ws = () => {
    while (/[\x20\t\r\n]/.test(text[i] ?? "")) i++;
  };
  const str = (): string => {
    if (text[i] !== '"') throw invalid("JSON string required");
    const start = i++;
    while (i < text.length) {
      if (text[i] === "\\") {
        i += 2;
        continue;
      }
      if (text[i] === '"') {
        i++;
        try {
          return JSON.parse(text.slice(start, i)) as string;
        } catch {
          throw invalid("invalid JSON string");
        }
      }
      i++;
    }
    throw invalid("unterminated JSON string");
  };
  const val = (depth: number): void => {
    if (depth > 8) throw invalid("manifest nesting");
    ws();
    if (text[i] === "{") {
      i++;
      ws();
      const seen = new Set<string>();
      if (text[i] === "}") {
        i++;
        return;
      }
      while (true) {
        const key = str();
        if (seen.has(key)) throw invalid("duplicate JSON key");
        seen.add(key);
        ws();
        if (text[i++] !== ":") throw invalid("invalid JSON object");
        val(depth + 1);
        ws();
        if (text[i] === "}") {
          i++;
          return;
        }
        if (text[i++] !== ",") throw invalid("invalid JSON object");
        ws();
      }
    }
    if (text[i] === "[") {
      i++;
      ws();
      if (text[i] === "]") {
        i++;
        return;
      }
      while (true) {
        val(depth + 1);
        ws();
        if (text[i] === "]") {
          i++;
          return;
        }
        if (text[i++] !== ",") throw invalid("invalid JSON array");
      }
    }
    if (text[i] === '"') {
      str();
      return;
    }
    const rest = text.slice(i);
    const primitive =
      /^(?:true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/.exec(rest)?.[0];
    if (!primitive) throw invalid("invalid JSON value");
    i += primitive.length;
  };
  val(0);
  ws();
  if (i !== text.length) throw invalid("trailing manifest JSON");
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw invalid("invalid manifest JSON");
  }
}

function url(value: unknown): value is string {
  if (typeof value !== "string" || !/^[\x21-\x7e]+$/.test(value) || value.length > 8192)
    return false;
  try {
    const parsed = new URL(value);
    return (
      parsed.protocol === "https:" &&
      !!parsed.hostname &&
      !parsed.username &&
      !parsed.password &&
      !value.includes("?") &&
      !value.includes("#") &&
      parsed.href === value
    );
  } catch {
    return false;
  }
}

function path(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    !value ||
    new TextEncoder().encode(value).length > 1024 ||
    value.startsWith("/") ||
    value.includes("\\") ||
    value.includes("?") ||
    value.includes("#") ||
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value) ||
    [...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
  )
    return false;
  return value.split("/").every((part) => !!part && part !== "." && part !== "..");
}

export class ValidatedMigrationSet {
  readonly manifestSha256: string;
  readonly entries: readonly MigrationEntry[];
  #sql: readonly string[];
  #manifest: Uint8Array;
  #files: readonly Uint8Array[];
  private constructor(
    manifestSha256: string,
    entries: MigrationEntry[],
    sql: string[],
    manifest: Uint8Array,
    files: Uint8Array[],
  ) {
    this.manifestSha256 = manifestSha256;
    this.entries = Object.freeze(entries.map((entry) => Object.freeze({ ...entry })));
    this.#sql = Object.freeze(sql.slice());
    this.#manifest = Uint8Array.from(manifest);
    this.#files = Object.freeze(files.map((file) => Uint8Array.from(file)));
    Object.freeze(this);
  }

  static verify(
    manifestBytes: Uint8Array,
    expectedSha256: string,
    fileBytes: ReadonlyMap<string, Uint8Array>,
  ): ValidatedMigrationSet {
    if (
      !(manifestBytes instanceof Uint8Array) ||
      manifestBytes.length > 1_048_576 ||
      typeof expectedSha256 !== "string" ||
      !hash.test(expectedSha256) ||
      !(fileBytes instanceof Map) ||
      digest(manifestBytes) !== expectedSha256
    )
      throw invalid("manifest bytes or digest");
    const manifest = parseJsonNoDuplicates(manifestBytes);
    if (
      !object(manifest) ||
      !exact(manifest, ["files"]) ||
      !Array.isArray(manifest.files) ||
      manifest.files.length < 1 ||
      manifest.files.length > 512
    )
      throw invalid("manifest shape");
    const entries: MigrationEntry[] = [];
    const sql: string[] = [];
    const files: Uint8Array[] = [];
    const seen = new Set<string>();
    let total = 0;
    for (const raw of manifest.files) {
      if (
        !object(raw) ||
        !exact(raw, ["path", "url", "sha256", "mediaType"]) ||
        !path(raw.path) ||
        !url(raw.url) ||
        typeof raw.sha256 !== "string" ||
        !hash.test(raw.sha256) ||
        raw.mediaType !== "application/sql" ||
        seen.has(raw.path)
      )
        throw invalid("file metadata");
      seen.add(raw.path);
      const bytes = fileBytes.get(raw.path);
      if (!(bytes instanceof Uint8Array) || bytes.length > 16_777_216)
        throw invalid("file missing or too large");
      total += bytes.length;
      if (total > 134_217_728 || digest(bytes) !== raw.sha256)
        throw invalid("file digest or total size");
      if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) throw invalid("file BOM");
      let text: string;
      try {
        text = utf8.decode(bytes);
      } catch {
        throw invalid("file UTF-8");
      }
      entries.push({ path: raw.path, sha256: raw.sha256 });
      sql.push(text);
      files.push(Uint8Array.from(bytes));
    }
    return new ValidatedMigrationSet(expectedSha256, entries, sql, manifestBytes, files);
  }

  sqlAt(index: number): string {
    const text = this.#sql[index];
    if (text === undefined) throw new RangeError("migration index");
    return text;
  }

  metadata() {
    const files = this.entries.map((entry, i) => {
      const bytes = this.#files[i];
      if (!bytes) throw invalid("missing migration file");
      return { ...entry, mediaType: "application/sql" as const, byteSize: bytes.byteLength };
    });
    return {
      manifestSha256: this.manifestSha256,
      fileCount: files.length,
      totalBytes: files.reduce((sum, file) => sum + file.byteSize, 0),
      files,
    };
  }

  static storagePath(root: string, setUid: string): string {
    if (typeof setUid !== "string" || !setUid) throw new TypeError("invalid migration set UID");
    return join(root, `${createHash("sha256").update(setUid).digest("hex")}.sqlite-set`);
  }

  // An immutable local archive: magic, manifest length, manifest, then ordered
  // length-prefixed file bytes. No URL is fetched during storage or reload.
  store(root: string, setUid: string): void {
    const destination = ValidatedMigrationSet.storagePath(root, setUid);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    if (existsSync(destination)) {
      const existing = ValidatedMigrationSet.load(root, setUid, this.manifestSha256);
      if (existing.entries.length !== this.entries.length)
        throw invalid("migration set UID conflict");
      return;
    }
    const length =
      12 + this.#manifest.length + this.#files.reduce((sum, file) => sum + 4 + file.length, 0);
    const archive = Buffer.allocUnsafe(length);
    archive.write("TKSQLSET", 0, "ascii");
    archive.writeUInt32BE(this.#manifest.length, 8);
    let offset = 12;
    archive.set(this.#manifest, offset);
    offset += this.#manifest.length;
    for (const file of this.#files) {
      archive.writeUInt32BE(file.length, offset);
      offset += 4;
      archive.set(file, offset);
      offset += file.length;
    }
    const temporary = join(root, `.${randomUUID()}.sqlite-set.tmp`);
    try {
      writeFileSync(temporary, archive, { flag: "wx", mode: 0o600 });
      const fd = openSync(temporary, "r");
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      try {
        linkSync(temporary, destination);
      } catch (cause) {
        if (!(cause instanceof Error && "code" in cause && cause.code === "EEXIST")) throw cause;
        ValidatedMigrationSet.load(root, setUid, this.manifestSha256);
        return;
      }
      const dir = openSync(root, "r");
      try {
        fsyncSync(dir);
      } finally {
        closeSync(dir);
      }
    } finally {
      if (existsSync(temporary)) unlinkSync(temporary);
    }
  }

  static load(root: string, setUid: string, expectedSha256: string): ValidatedMigrationSet {
    const storagePath = ValidatedMigrationSet.storagePath(root, setUid);
    if (statSync(storagePath).size > 1_048_576 + 134_217_728 + 512 * 4 + 12)
      throw invalid("migration set archive too large");
    const archive = readFileSync(storagePath);
    if (archive.length < 12 || archive.subarray(0, 8).toString("ascii") !== "TKSQLSET")
      throw invalid("migration set archive header");
    const manifestLength = archive.readUInt32BE(8);
    if (manifestLength > 1_048_576 || 12 + manifestLength > archive.length)
      throw invalid("migration set archive length");
    const manifest = archive.subarray(12, 12 + manifestLength);
    const parsed = parseJsonNoDuplicates(manifest);
    if (!object(parsed) || !Array.isArray(parsed.files) || parsed.files.length > 512)
      throw invalid("migration set archive manifest");
    let offset = 12 + manifestLength;
    const files = new Map<string, Uint8Array>();
    for (const raw of parsed.files) {
      if (!object(raw) || typeof raw.path !== "string" || offset + 4 > archive.length)
        throw invalid("migration set archive file");
      const length = archive.readUInt32BE(offset);
      offset += 4;
      if (length > 16_777_216 || offset + length > archive.length)
        throw invalid("migration set archive file length");
      files.set(raw.path, archive.subarray(offset, offset + length));
      offset += length;
    }
    if (offset !== archive.length) throw invalid("trailing migration set archive bytes");
    return ValidatedMigrationSet.verify(manifest, expectedSha256, files);
  }
}
