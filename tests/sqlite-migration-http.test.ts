import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Job } from "../src/core/model.ts";
import type { AssetSource } from "../src/edge/assets.ts";
import {
  SQLITE_DATABASE_FORM,
  SQLITE_MIGRATION_APPLICATION_FORM,
  SQLITE_MIGRATION_SET_FORM,
} from "../src/sqlite/forms.ts";
import {
  isBlockedSsrfAddress,
  MIGRATION_FILE_COUNT_LIMIT,
  MIGRATION_FILE_LIMIT,
  MIGRATION_MANIFEST_LIMIT,
  MIGRATION_SET_TOTAL_LIMIT,
  type MigrationSetErrorCode,
  stageMigrationSetFromHttp,
  ValidatedMigrationSet,
} from "../src/sqlite/migration-set.ts";
import { LocalSqliteTarget } from "../src/sqlite/target.ts";

const sha256 = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");
const toBytes = (value: string) => new TextEncoder().encode(value);
const response = (value: Uint8Array | string, init?: ResponseInit) => {
  const bytes = typeof value === "string" ? toBytes(value) : value;
  return new Response(bytes.slice().buffer as ArrayBuffer, init);
};

const manifestUrl = "https://artifacts.example/migrations/manifest.json";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

type MockSource = AssetSource & {
  requests: Array<{
    url: string;
    headers: Headers;
    redirect: string;
    credentials: string;
    referrer: string;
  }>;
};

function mockSource(
  responses: Map<string, Response | (() => Response)>,
  options?: { privateHosts?: Set<string>; blockedHosts?: Set<string> },
): MockSource {
  const requests: MockSource["requests"] = [];
  return {
    requests,
    async admit(url) {
      if (options?.blockedHosts?.has(url.hostname)) throw new Error("operator denied host");
      return options?.privateHosts?.has(url.hostname) ? "private" : "public";
    },
    async request(url, init) {
      requests.push({
        url: url.href,
        headers: new Headers(init.headers),
        redirect: init.redirect,
        credentials: init.credentials,
        referrer: init.referrer,
      });
      const entry = responses.get(url.href);
      if (!entry) return new Response(null, { status: 404 });
      return typeof entry === "function" ? entry() : entry;
    },
  };
}

function buildManifestFixture(
  files: Array<{ path: string; url: string; sql: Uint8Array | string; mediaType?: string }>,
) {
  const encoded = files.map((f) => ({
    path: f.path,
    url: f.url,
    bytes: typeof f.sql === "string" ? toBytes(f.sql) : f.sql,
    mediaType: f.mediaType ?? "application/sql",
  }));
  const body = toBytes(
    JSON.stringify({
      files: encoded.map((f) => ({
        path: f.path,
        url: f.url,
        sha256: sha256(f.bytes),
        mediaType: f.mediaType,
      })),
    }),
  );
  const responses = new Map<string, Response | (() => Response)>([
    [manifestUrl, () => response(body)],
  ]);
  for (const f of encoded) responses.set(f.url, () => response(f.bytes));
  return {
    body,
    responses,
    spec: { artifact: { url: manifestUrl, sha256: sha256(body) } },
  };
}

async function expectStageError(promise: Promise<unknown>, code: MigrationSetErrorCode) {
  await expect(promise).rejects.toMatchObject({ code, name: code });
}

describe("SSRF-Safe HTTP Staging for SQLiteMigrationSet", () => {
  test("stages multi-file HTTPS migration set, follows public HTTPS CDN redirects, and enforces strict request options", async () => {
    const fixture = buildManifestFixture([
      {
        path: "migrations/001_init.sql",
        url: "https://artifacts.example/migrations/001_init.sql",
        sql: "CREATE TABLE notes(id INTEGER PRIMARY KEY, body TEXT NOT NULL);",
      },
      {
        path: "migrations/002_empty.sql",
        url: "https://artifacts.example/migrations/002_empty.sql",
        sql: "",
      },
    ]);
    // Redirect manifest and first SQL file through public HTTPS CDN URLs with temporary query params.
    fixture.responses.set(
      manifestUrl,
      () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://cdn.example/m.json?token=temp-sig" },
        }),
    );
    fixture.responses.set("https://cdn.example/m.json?token=temp-sig", () =>
      response(fixture.body),
    );
    fixture.responses.set(
      "https://artifacts.example/migrations/001_init.sql",
      () =>
        new Response(null, {
          status: 307,
          headers: { location: "https://cdn.example/001.sql?expires=999" },
        }),
    );
    fixture.responses.set("https://cdn.example/001.sql?expires=999", () =>
      response("CREATE TABLE notes(id INTEGER PRIMARY KEY, body TEXT NOT NULL);"),
    );

    const source = mockSource(fixture.responses);
    const staged = await stageMigrationSetFromHttp(fixture.spec, { source });
    expect(staged.manifestSha256).toBe(sha256(fixture.body));
    expect(staged.entries.map((e) => e.path)).toEqual([
      "migrations/001_init.sql",
      "migrations/002_empty.sql",
    ]);
    expect(staged.sqlAt(0)).toContain("CREATE TABLE notes");
    expect(staged.sqlAt(1)).toBe("");
    // Temporary CDN query string must never leak into metadata.
    expect(JSON.stringify(staged.metadata())).not.toContain("temp-sig");
    expect(JSON.stringify(staged.metadata())).not.toContain("expires");
    expect(
      source.requests.every(
        (req) =>
          req.redirect === "manual" &&
          req.credentials === "omit" &&
          req.referrer === "" &&
          req.headers.get("accept-encoding") === "identity" &&
          !req.headers.has("authorization"),
      ),
    ).toBe(true);
  });

  test("rejects digest mismatches, BOM, invalid UTF-8, duplicate JSON keys, bad paths, and non-identity encoding", async () => {
    // 1) Manifest digest mismatch
    const good = buildManifestFixture([
      { path: "001.sql", url: "https://artifacts.example/001.sql", sql: "SELECT 1;" },
    ]);
    await expectStageError(
      stageMigrationSetFromHttp(
        { artifact: { url: manifestUrl, sha256: "0".repeat(64) } },
        { source: mockSource(good.responses) },
      ),
      "artifact_invalid",
    );

    // 2) SQL file digest mismatch
    const tampered = buildManifestFixture([
      { path: "001.sql", url: "https://artifacts.example/001.sql", sql: "SELECT 1;" },
    ]);
    tampered.responses.set("https://artifacts.example/001.sql", () => response("SELECT 2;"));
    await expectStageError(
      stageMigrationSetFromHttp(tampered.spec, { source: mockSource(tampered.responses) }),
      "artifact_invalid",
    );

    // 3) Duplicate JSON key in manifest
    const dupBody = toBytes('{"files":[],"files":[]}');
    await expectStageError(
      stageMigrationSetFromHttp(
        { artifact: { url: manifestUrl, sha256: sha256(dupBody) } },
        { source: mockSource(new Map([[manifestUrl, () => response(dupBody)]])) },
      ),
      "artifact_invalid",
    );

    // 4) UTF-8 BOM in SQL file
    const bomSql = new Uint8Array([0xef, 0xbb, 0xbf, ...toBytes("SELECT 1;")]);
    const bomFix = buildManifestFixture([
      { path: "001.sql", url: "https://artifacts.example/001.sql", sql: bomSql },
    ]);
    await expectStageError(
      stageMigrationSetFromHttp(bomFix.spec, { source: mockSource(bomFix.responses) }),
      "artifact_invalid",
    );

    // 5) Invalid UTF-8 in SQL file
    const badUtf8 = new Uint8Array([0xff, 0xfe, 0xfd]);
    const utf8Fix = buildManifestFixture([
      { path: "001.sql", url: "https://artifacts.example/001.sql", sql: badUtf8 },
    ]);
    await expectStageError(
      stageMigrationSetFromHttp(utf8Fix.spec, { source: mockSource(utf8Fix.responses) }),
      "artifact_invalid",
    );

    // 6) Non-application/sql mediaType and path traversal
    const badMedia = buildManifestFixture([
      {
        path: "001.sql",
        url: "https://artifacts.example/001.sql",
        sql: "SELECT 1;",
        mediaType: "text/plain",
      },
    ]);
    await expectStageError(
      stageMigrationSetFromHttp(badMedia.spec, { source: mockSource(badMedia.responses) }),
      "artifact_invalid",
    );
    const badPath = buildManifestFixture([
      { path: "../escape.sql", url: "https://artifacts.example/001.sql", sql: "SELECT 1;" },
    ]);
    await expectStageError(
      stageMigrationSetFromHttp(badPath.spec, { source: mockSource(badPath.responses) }),
      "artifact_invalid",
    );

    // 7) Non-identity Content-Encoding rejected
    const gzipResponses = new Map<string, Response | (() => Response)>([
      [manifestUrl, () => response(good.body, { headers: { "content-encoding": "gzip" } })],
    ]);
    await expectStageError(
      stageMigrationSetFromHttp(good.spec, { source: mockSource(gzipResponses) }),
      "artifact_invalid",
    );

    // 8) Non-HTTPS / userinfo / query / fragment / explicit port URLs rejected
    for (const badUrl of [
      "http://artifacts.example/manifest.json",
      "https://user:pass@artifacts.example/manifest.json",
      "https://artifacts.example/manifest.json?sig=1",
      "https://artifacts.example/manifest.json#frag",
      "https://artifacts.example:8443/manifest.json",
    ]) {
      await expectStageError(
        stageMigrationSetFromHttp(
          { artifact: { url: badUrl, sha256: "a".repeat(64) } },
          { source: mockSource(new Map()) },
        ),
        "artifact_invalid",
      );
    }
  });

  test("blocks private, loopback, link-local, metadata, IPv4-mapped IPv6, and unsafe redirect SSRF vectors", async () => {
    // Verify classifier directly (including dotted-hex/octal/shorthand IPv4,
    // metadata.goog, trailing dots, non-global IPv6 allowlist, and zone IDs).
    for (const blocked of [
      "127.0.0.1",
      "127.255.255.254",
      "10.0.0.1",
      "172.16.0.1",
      "172.31.255.255",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "224.0.0.1",
      "255.255.255.255",
      "0x7f.0.0.1",
      "0xa9.0xfe.0xa9.0xfe",
      "0177.0.0.1",
      "127.1",
      "169.254.43518",
      "2130706433",
      "0x7f000001",
      "::1",
      "[::1]",
      "::",
      "::127.0.0.1",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
      "::ffff:93.184.216.34",
      "[::ffff:a9fe:a9fe]",
      "fe80::1",
      "fe80::1%eth0",
      "[fe80::1%25eth0]",
      "2606:4700:4700::1111%eth0",
      "fe00::1",
      "fc00::1",
      "fd00:ec2::254",
      "ff02::1",
      "3fff::1",
      "2001:10::1",
      "2001:20::1",
      "2001:db8::1",
      "2002:7f00:1::1",
      "4000::1",
      "localhost",
      "localhost.",
      "sub.localhost",
      "metadata.google.internal",
      "metadata.google.internal.",
      "metadata.goog",
      "metadata.goog.",
      "sub.metadata.goog",
      "service.local",
    ]) {
      expect(isBlockedSsrfAddress(blocked)).toBe(true);
    }
    for (const allowed of [
      "93.184.216.34",
      "1.1.1.1",
      "2606:4700:4700::1111",
      "2001:4860:4860::8888",
      "artifacts.example.com",
    ]) {
      expect(isBlockedSsrfAddress(allowed)).toBe(false);
    }

    // 1) Direct SSRF URLs MUST be rejected BEFORE calling source.request()!
    for (const ssrfUrl of [
      "https://127.0.0.1/manifest.json",
      "https://10.0.0.1/manifest.json",
      "https://172.16.0.1/manifest.json",
      "https://192.168.1.1/manifest.json",
      "https://169.254.169.254/latest/meta-data",
      "https://[::1]/manifest.json",
      "https://[::ffff:a9fe:a9fe]/manifest.json",
      "https://[fe80::1]/manifest.json",
      "https://[fd00:ec2::254]/latest/meta-data",
      "https://localhost/manifest.json",
      "https://metadata.google.internal/computeMetadata/v1",
    ]) {
      const source = mockSource(new Map());
      await expectStageError(
        stageMigrationSetFromHttp(
          { artifact: { url: ssrfUrl, sha256: "a".repeat(64) } },
          { source },
        ),
        "artifact_unavailable",
      );
      expect(source.requests).toHaveLength(0);
    }

    // 2) Redirect from public HTTPS -> private/loopback/metadata IP or HTTP downgrade MUST be blocked!
    for (const redirectTarget of [
      "https://169.254.169.254/latest/meta-data/",
      "https://127.0.0.1/secret.sql",
      "https://10.1.2.3/internal.sql",
      "https://[::1]/secret.sql",
      "https://[::ffff:169.254.169.254]/meta",
      "https://metadata.google.internal/meta",
      "http://artifacts.example/downgraded.json",
      "https://artifacts.example:8443/port.json",
    ]) {
      const source = mockSource(
        new Map([
          [
            manifestUrl,
            () => new Response(null, { status: 302, headers: { location: redirectTarget } }),
          ],
        ]),
      );
      await expectStageError(
        stageMigrationSetFromHttp(
          { artifact: { url: manifestUrl, sha256: "a".repeat(64) } },
          { source },
        ),
        "artifact_unavailable",
      );
      // Only the initial public URL was requested; the blocked redirect target was NEVER requested!
      expect(source.requests.map((r) => r.url)).toEqual([manifestUrl]);
    }

    // 3) Cross-origin redirect from a private origin is rejected.
    const privateSource = mockSource(
      new Map([
        [
          manifestUrl,
          () =>
            new Response(null, {
              status: 302,
              headers: { location: "https://other.example/manifest.json" },
            }),
        ],
      ]),
      { privateHosts: new Set(["artifacts.example"]) },
    );
    await expectStageError(
      stageMigrationSetFromHttp(
        { artifact: { url: manifestUrl, sha256: "a".repeat(64) } },
        { source: privateSource },
      ),
      "artifact_unavailable",
    );

    // 4) Redirect loop > 5 hops is rejected.
    const loopResponses = new Map<string, Response | (() => Response)>();
    loopResponses.set(
      manifestUrl,
      () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://artifacts.example/hop-1" },
        }),
    );
    for (let i = 1; i <= 5; i++) {
      loopResponses.set(
        `https://artifacts.example/hop-${i}`,
        () =>
          new Response(null, {
            status: 302,
            headers: { location: `https://artifacts.example/hop-${i + 1}` },
          }),
      );
    }
    await expectStageError(
      stageMigrationSetFromHttp(
        { artifact: { url: manifestUrl, sha256: "a".repeat(64) } },
        { source: mockSource(loopResponses) },
      ),
      "artifact_unavailable",
    );
  });

  test("enforces manifest, per-file, file-count, and aggregate 128 MiB byte limits", async () => {
    // 1) Manifest > 1 MiB
    const hugeManifest = new Uint8Array(MIGRATION_MANIFEST_LIMIT + 1);
    await expectStageError(
      stageMigrationSetFromHttp(
        { artifact: { url: manifestUrl, sha256: sha256(hugeManifest) } },
        { source: mockSource(new Map([[manifestUrl, () => response(hugeManifest)]])) },
      ),
      "artifact_too_large",
    );

    // 2) File count > 512
    const tooManyFilesBody = toBytes(
      JSON.stringify({
        files: Array.from({ length: MIGRATION_FILE_COUNT_LIMIT + 1 }, (_, i) => ({
          path: `${i}.sql`,
          url: `https://artifacts.example/${i}.sql`,
          sha256: sha256(""),
          mediaType: "application/sql",
        })),
      }),
    );
    await expectStageError(
      stageMigrationSetFromHttp(
        { artifact: { url: manifestUrl, sha256: sha256(tooManyFilesBody) } },
        { source: mockSource(new Map([[manifestUrl, () => response(tooManyFilesBody)]])) },
      ),
      "artifact_too_large",
    );

    // 3) Single file > 16 MiB
    const hugeSql = new Uint8Array(MIGRATION_FILE_LIMIT + 1).fill(0x20);
    const hugeFileFixture = buildManifestFixture([
      { path: "huge.sql", url: "https://artifacts.example/huge.sql", sql: hugeSql },
    ]);
    await expectStageError(
      stageMigrationSetFromHttp(hugeFileFixture.spec, {
        source: mockSource(hugeFileFixture.responses),
      }),
      "artifact_too_large",
    );

    // 4) Aggregate > 128 MiB (8 * 16 MiB + 1 byte) fails before reading past the 128 MiB cap.
    const maxFile = new Uint8Array(MIGRATION_FILE_LIMIT).fill(0x20);
    const maxFileHash = sha256(maxFile);
    const entries = Array.from({ length: 8 }, (_, i) => ({
      path: `part-${i}.sql`,
      url: `https://artifacts.example/part-${i}.sql`,
      sha256: maxFileHash,
      mediaType: "application/sql",
    }));
    entries.push({
      path: "overflow.sql",
      url: "https://artifacts.example/overflow.sql",
      sha256: sha256(";"),
      mediaType: "application/sql",
    });
    const aggManifest = toBytes(JSON.stringify({ files: entries }));
    const aggResponses = new Map<string, Response | (() => Response)>([
      [manifestUrl, () => response(aggManifest)],
    ]);
    for (const e of entries.slice(0, 8)) aggResponses.set(e.url, () => response(maxFile));
    aggResponses.set("https://artifacts.example/overflow.sql", () => response(";"));
    expect(MIGRATION_SET_TOTAL_LIMIT).toBe(8 * MIGRATION_FILE_LIMIT);
    await expectStageError(
      stageMigrationSetFromHttp(
        { artifact: { url: manifestUrl, sha256: sha256(aggManifest) } },
        { source: mockSource(aggResponses) },
      ),
      "artifact_too_large",
    );
  });

  test("LocalSqliteTarget resolves SQLiteMigrationSet via HTTP migrationSource and applies it across restart", async () => {
    const root = makeTempDir("ts-sqlite-http-target-");
    const organization = "http-stage-org";
    const fixture = buildManifestFixture([
      {
        path: "001_schema.sql",
        url: "https://artifacts.example/migrations/001_schema.sql",
        sql: "CREATE TABLE widgets(id INTEGER PRIMARY KEY, name TEXT NOT NULL);",
      },
      {
        path: "002_seed.sql",
        url: "https://artifacts.example/migrations/002_seed.sql",
        sql: "INSERT INTO widgets(name) VALUES ('from-http');",
      },
    ]);
    const source = mockSource(fixture.responses);

    let target = new LocalSqliteTarget({
      root,
      organization,
      migrationSource: source,
    });
    const job = (form: string, resourceUid: string, spec: Record<string, unknown>): Job => ({
      organization,
      resourceUid,
      form,
      spec,
      action: "create",
      generation: 1,
      operationId: `op-${resourceUid}`,
    });

    try {
      expect((await target.execute(job(SQLITE_DATABASE_FORM, "db-http", {}), {})).status).toBe(
        "succeeded",
      );
      const setRes = await target.execute(
        job(SQLITE_MIGRATION_SET_FORM, "set-http", fixture.spec),
        {},
      );
      expect(setRes.status).toBe("succeeded");
      expect(source.requests.length).toBe(3); // manifest + 2 SQL files

      // SSRF blocked URL propagates exact SQLiteMigrationSet 1.0.0 artifact_unavailable!
      const ssrfRes = await target.execute(
        job(SQLITE_MIGRATION_SET_FORM, "set-ssrf", {
          artifact: { url: "https://169.254.169.254/latest/meta-data", sha256: "a".repeat(64) },
        }),
        {},
      );
      expect(ssrfRes).toMatchObject({ status: "failed", code: "artifact_unavailable" });

      // Oversized manifest propagates exact SQLiteMigrationSet 1.0.0 artifact_too_large!
      const bigUrl = "https://artifacts.example/migrations/oversize.json";
      const bigBody = new Uint8Array(MIGRATION_MANIFEST_LIMIT + 1);
      fixture.responses.set(bigUrl, () => response(bigBody));
      const tooLargeRes = await target.execute(
        job(SQLITE_MIGRATION_SET_FORM, "set-oversize", {
          artifact: { url: bigUrl, sha256: sha256(bigBody) },
        }),
        {},
      );
      expect(tooLargeRes).toMatchObject({ status: "failed", code: "artifact_too_large" });

      // Restart WITHOUT migrationSource: staged archive is durable locally and applies cleanly!
      target.close();
      target = new LocalSqliteTarget({ root, organization });
      const appRes = await target.execute(
        job(SQLITE_MIGRATION_APPLICATION_FORM, "app-http", {
          database: { resourceUid: "db-http" },
          migrationSet: { resourceUid: "set-http" },
        }),
        {},
      );
      expect(appRes.status).toBe("succeeded");
      const binding = target.binding(organization, "db-http", () => true);
      expect((await binding.query("SELECT name FROM widgets")).rows).toEqual([
        { name: "from-http" },
      ]);
    } finally {
      target.close();
    }
  }, 30_000);

  test("early BOM rejection cancels stream immediately, aggregate deadline bounds multi-hop fetch, and fence/reconcile race safely with async HTTP staging", async () => {
    // 1) Early 3-byte BOM rejection cancels stream on the very first chunk!
    let chunksPulled = 0;
    const bomBytes = new Uint8Array([0xef, 0xbb, 0xbf, ...toBytes("SELECT 1;")]);
    const manifestDoc = toBytes(
      JSON.stringify({
        files: [
          {
            path: "001.sql",
            url: "https://artifacts.example/bom.sql",
            sha256: sha256(bomBytes),
            mediaType: "application/sql",
          },
        ],
      }),
    );
    const bomSource = mockSource(
      new Map<string, () => Response>([
        [manifestUrl, () => response(manifestDoc)],
        [
          "https://artifacts.example/bom.sql",
          () =>
            new Response(
              new ReadableStream<Uint8Array>(
                {
                  pull(controller) {
                    chunksPulled++;
                    if (chunksPulled === 1) {
                      controller.enqueue(new Uint8Array([0xef, 0xbb, 0xbf]));
                    } else {
                      controller.enqueue(toBytes("SELECT 1;"));
                      controller.close();
                    }
                  },
                },
                { highWaterMark: 0 },
              ),
            ),
        ],
      ]),
    );
    await expectStageError(
      stageMigrationSetFromHttp(
        { artifact: { url: manifestUrl, sha256: sha256(manifestDoc) } },
        { source: bomSource },
      ),
      "artifact_invalid",
    );
    expect(chunksPulled).toBe(1);

    // 2) Aggregate deadline aborts slow multi-file download cleanly.
    const slowFixture = buildManifestFixture([
      { path: "001.sql", url: "https://artifacts.example/slow-1.sql", sql: "SELECT 1;" },
      { path: "002.sql", url: "https://artifacts.example/slow-2.sql", sql: "SELECT 2;" },
    ]);
    const slowSource: AssetSource = {
      async admit() {
        return "public";
      },
      async request(url, init) {
        await new Promise((r) => setTimeout(r, 40));
        if (init.signal.aborted) throw new Error("aborted");
        const entry = slowFixture.responses.get(url.href);
        return typeof entry === "function"
          ? entry()
          : (entry ?? new Response(null, { status: 404 }));
      },
    };
    await expectStageError(
      stageMigrationSetFromHttp(slowFixture.spec, {
        source: slowSource,
        timeoutMs: 5_000,
        totalTimeoutMs: 60,
      }),
      "artifact_unavailable",
    );

    // 3) reconcile() reuses in-flight async staging without duplicate requests;
    //    fence() aborts in-flight staging without orphaned .sqlite-set or stale receipt errors!
    const root = makeTempDir("ts-sqlite-http-race-");
    const organization = "http-race-org";
    const raceFixture = buildManifestFixture([
      { path: "001.sql", url: "https://artifacts.example/race.sql", sql: "CREATE TABLE r(x INT);" },
    ]);
    let releaseFile!: () => void;
    let fileRequests = 0;
    let abortedSeen = false;
    const gatedSource: AssetSource = {
      async admit() {
        return "public";
      },
      async request(url, init) {
        if (url.href === manifestUrl) return response(raceFixture.body);
        fileRequests++;
        await new Promise<void>((resolve) => {
          releaseFile = resolve;
          init.signal.addEventListener("abort", () => {
            abortedSeen = true;
            resolve();
          });
        });
        return response("CREATE TABLE r(x INT);");
      },
    };
    const target = new LocalSqliteTarget({ root, organization, migrationSource: gatedSource });
    try {
      const job1: Job = {
        organization,
        resourceUid: "set-reconcile",
        form: SQLITE_MIGRATION_SET_FORM,
        spec: raceFixture.spec,
        action: "create",
        generation: 1,
        operationId: "op-reconcile-1",
      };
      const execPromise = target.execute(job1, {});
      // Wait for manifest fetch to finish and file request to park.
      await new Promise((r) => setTimeout(r, 15));
      const reconcilePromise = target.reconcile(job1);
      expect(fileRequests).toBe(1);
      releaseFile();
      const [res1, res2] = await Promise.all([execPromise, reconcilePromise]);
      expect(res1.status).toBe("succeeded");
      expect(res2).toEqual(res1);

      // Now race fence() against an in-flight download!
      fileRequests = 0;
      abortedSeen = false;
      const job2: Job = {
        organization,
        resourceUid: "set-fenced",
        form: SQLITE_MIGRATION_SET_FORM,
        spec: raceFixture.spec,
        action: "create",
        generation: 1,
        operationId: "op-fenced-1",
      };
      const fencedExec = target.execute(job2, {});
      await new Promise((r) => setTimeout(r, 15));
      const fenceRes = await target.fence(job2);
      expect(fenceRes).toMatchObject({
        status: "failed",
        code: "backend_unavailable",
        effect: "unknown",
      });
      expect(abortedSeen).toBe(true);
      const lateExecRes = await fencedExec;
      expect(lateExecRes.status).toBe("failed");
      // No orphaned .sqlite-set file written for the fenced set!
      const orgRoot = join(root, sha256(organization));
      expect(existsSync(ValidatedMigrationSet.storagePath(orgRoot, "set-fenced"))).toBe(false);
    } finally {
      target.close();
    }
  }, 30_000);
});
