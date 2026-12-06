import { describe, expect, test } from "bun:test";
import pricing from "../../config/shared-hosted-pricing.json";
import { createMemoryObjectStore } from "../../src/objects-mem.ts";
import { createMemorySql } from "../../src/sql-sqlite.ts";
import {
  EDGE_FORM_URLS,
  EDGE_METER_URLS,
  edgeMeterForPricingKey,
} from "../../src/takoform-v1/edge-catalog.ts";
import { createTakoformV1Host } from "../../src/takoform-v1/host.ts";
import {
  addDecimal,
  computeTaxRounded,
  DECIMAL_SCALE,
  formatDecimalAmount,
  isIso4217Currency,
  MAX_ALLOWANCE_SCALED,
  MAX_DECIMAL_SCALED,
  MoneyOverflowError,
  mulQuantityRateCeil,
  parseAllowanceAmount,
  parseDecimalAmount,
  parsePositiveDecimalAmount,
  subDecimal,
} from "../../src/takoform-v1/money.ts";
import * as problems from "../../src/takoform-v1/problem.ts";
import { applyTakoformV1Schema } from "../../src/takoform-v1/schema.ts";
import {
  canonicalDeterministicJson,
  decodeCursor,
  encodeCursor,
  hmacSha256Hex,
  isExactUrl,
  isIdempotencyKey,
  isIdentifier,
  isPlainObject,
  isSafeBrowserUrl,
  isTimestamp,
  isWithinYear9999,
  ownGet,
  parseBaseUrl,
  parseExpectedGeneration,
  parseTimestampMs,
  privateInputsDigest,
  sha256Hex,
  timingSafeEqualStr,
} from "../../src/takoform-v1/validation.ts";

describe("URL validation before WHATWG normalization", () => {
  const origin = "https://forms.example";
  const loopback = { allowLoopbackHttp: true };
  const badPaths = ["/a/./b", "/..", "/./", "/%2e", "/%2E/", "/a/.%2e/b", "/%2E./b", "/%2e%2E/b"];

  test("ExactUrl requires a printable ASCII URI, lowercase DNS, and an explicit path", () => {
    for (const path of [
      "/",
      "/a/",
      "/a@b",
      "/a!$&'()*+,;=:%40~",
      "/caf%C3%A9",
      "/file..",
      "/.hidden",
    ]) {
      expect(isExactUrl(origin + path)).toBe(true);
    }
    expect(isExactUrl("https://a-b.example:8443/a")).toBe(true);
    for (const value of [
      null,
      {},
      origin,
      "http://example.com/",
      "HTTPS://example.com/",
      "https://Example.com/",
      "https://example.com./",
      "https://-abc.org/",
      "https://a_.example/",
      "https://x..org/",
      "https://abc-.org/",
      "https://user:pass@example.com/",
      "https://@example.com/",
      "https://example.com:443/",
      "https://example.com:65536/",
      "https://example.com/a//b",
      `${origin}/a//`,
      `${origin}//`,
      `${origin}/?`,
      `${origin}/#`,
      `${origin}/a?b`,
      `${origin}/a#b`,
      `${origin}/x y`,
      `${origin}/x\ny`,
      `${origin}/x\\y`,
      `${origin}/é`,
      `${origin}/%FF`,
      `${origin}/%C3%28`,
      `${origin}/%2`,
      `${origin}/%GG`,
      ...badPaths.map((p) => origin + p),
    ]) {
      expect(isExactUrl(value)).toBe(false);
    }
  });

  test("ExactUrl rejects IP literals, including alternative IPv4 spellings", () => {
    for (const host of [
      "127.0.0.1",
      "127.1",
      "2130706433",
      "0177.0.0.1",
      "0x7f000001",
      "127.0x1",
      "[::1]",
      "[2001:db8::1]",
      "0.0.0.0",
    ]) {
      expect(isExactUrl(`https://${host}/v1`)).toBe(false);
    }
  });

  test("ExactUrl enforces DNS label, host, and total byte bounds", () => {
    const label = "a".repeat(63);
    const host = [label, label, label, "a".repeat(61)].join(".");
    expect(isExactUrl(`https://${host}/`)).toBe(true);
    expect(isExactUrl(`https://${host}a/`)).toBe(false);
    expect(isExactUrl(`https://${label}a.example/a`)).toBe(false);
    const full = `${origin}/`.padEnd(2048, "x");
    expect(isExactUrl(full)).toBe(true);
    expect(isExactUrl(`${full}x`)).toBe(false);
  });

  test("SafeBrowserUrl accepts query and fragment contents but validates the original path", () => {
    expect(isSafeBrowserUrl(`${origin}/docs/#login`)).toBe(true);
    expect(isSafeBrowserUrl(`${origin}/docs?go=/a/../b#/%2e`)).toBe(true);
    expect(isSafeBrowserUrl("https://127.0.0.1:443/info")).toBe(true);
    expect(isSafeBrowserUrl("HTTPS://FORM.example/#help")).toBe(false);
    expect(isSafeBrowserUrl(`${origin}/.. `)).toBe(false);
    for (const value of [
      undefined,
      "javascript:alert(1)",
      "https://user@example.org/",
      "https://@example.org/",
      `${origin}/x\ty`,
      `${origin}/x\u007f`,
      `${origin}/a\\b`,
      ...badPaths.map((p) => `${origin + p}?ok#ok`),
    ]) {
      expect(isSafeBrowserUrl(value)).toBe(false);
    }
    const full = `${origin}/`.padEnd(2048, "x");
    expect(isSafeBrowserUrl(full)).toBe(true);
    expect(isSafeBrowserUrl(`${full}x`)).toBe(false);
    expect(isSafeBrowserUrl(`${origin}/${"é".repeat(1024)}`)).toBe(false);
  });

  test("base URLs preserve root prefixes and reject explicit defaults or removable syntax", () => {
    expect(parseBaseUrl(origin)?.origin).toBe(origin);
    expect(parseBaseUrl(`${origin}/${"x".repeat(2048)}`)).toBeNull();
    const maxBase = `${origin}/${"x".repeat(2048 - origin.length - 1)}`;
    expect(parseBaseUrl(maxBase)?.pathname.length).toBe(2048 - origin.length);
    expect(parseBaseUrl(`${origin}:8443/host/v1`)?.pathname).toBe("/host/v1");
    for (const value of [
      null,
      "relative",
      `${origin}:443`,
      `${origin}/`,
      `${origin}/v1/`,
      `${origin}?`,
      `${origin}#`,
      "https://@example.org/api",
      `${origin}/a\\b`,
      ...badPaths.map((p) => origin + p),
    ]) {
      expect(parseBaseUrl(value)).toBeNull();
    }
  });

  test("HTTP loopback is opt-in and limited to the three specified hosts", () => {
    for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
      const local = `http://${host}:8080`;
      expect(isSafeBrowserUrl(local)).toBe(false);
      expect(parseBaseUrl(local)).toBeNull();
      expect(isSafeBrowserUrl(`${local}/login?app=1#ok`, loopback)).toBe(true);
      expect(parseBaseUrl(local, loopback)?.host).toBe(`${host}:8080`);
      expect(parseBaseUrl(`http://${host}:80/api`, loopback)).toBeNull();
    }
    for (const host of ["example.com", "localhost.example", "127.0.0.2", "0x7f000001", "127.1"]) {
      expect(isSafeBrowserUrl(`http://${host}/a`, loopback)).toBe(false);
      expect(parseBaseUrl(`http://${host}/a`, loopback)).toBeNull();
    }
  });
});

describe("wire scalars", () => {
  test("identifiers and idempotency keys have separate alphabets and bounds", () => {
    for (const id of ["0", "constructor", "a.0_Z-b", "a".repeat(128)])
      expect(isIdentifier(id)).toBe(true);
    for (const id of [null, "", ".", "..", "_a", "a:b", "x/y", "a".repeat(129), "x\n"]) {
      expect(isIdentifier(id)).toBe(false);
    }
    for (const key of ["a".repeat(16), "0Z._:-".repeat(10), "-".repeat(128)])
      expect(isIdempotencyKey(key)).toBe(true);
    for (const key of [
      null,
      "a".repeat(15),
      "a".repeat(129),
      `${"a".repeat(16)}\n`,
      `${"a".repeat(16)}/`,
    ]) {
      expect(isIdempotencyKey(key)).toBe(false);
    }
  });

  test("Expected-Generation is an unquoted positive decimal header", () => {
    expect(parseExpectedGeneration("1")).toBe(1);
    expect(parseExpectedGeneration("999999999999999")).toBe(999999999999999);
    for (const gen of [
      1,
      null,
      "",
      "0",
      "01",
      "-1",
      "+1",
      "1e1",
      "1.0",
      "1\n",
      "1000000000000000",
    ]) {
      expect(parseExpectedGeneration(gen)).toBeNull();
    }
  });

  test("UTC timestamps include real calendar dates, 4-digit years and at most 3 fractional digits", () => {
    for (const stamp of [
      "0000-01-01T00:00:00Z",
      "0099-01-02T03:04:05Z",
      "2000-02-29T23:59:59.9Z",
      "2024-02-29T00:00:00.02Z",
      "9999-12-31T23:59:59.999Z",
    ]) {
      expect(isTimestamp(stamp)).toBe(true);
      expect(parseTimestampMs(stamp)).toBe(Date.parse(stamp));
    }
    for (const stamp of [
      null,
      "2026-02-29T00:00:00Z",
      "1900-02-29T00:00:00Z",
      "2024-02-30T00:00:00Z",
      "2026-04-31T00:00:00Z",
      "2026-12-31T24:00:00Z",
      "2026-02-01T00:00:60Z",
      "2026-02-01T00:00:00.1234Z",
      "2026-02-01t00:00:00z",
      "2026-02-01T00:00:00+00:00",
      "10000-01-01T00:00:00Z",
      "2024-01-01T00:00:00Z\n",
    ]) {
      expect(isTimestamp(stamp)).toBe(false);
      expect(parseTimestampMs(stamp)).toBeNull();
    }
    const max = Date.UTC(9999, 11, 31, 23, 59, 59, 999);
    expect(isWithinYear9999(max)).toBe(true);
    for (const ms of [max + 1, NaN, Infinity, -Infinity]) expect(isWithinYear9999(ms)).toBe(false);
  });
});

describe("JSON equality and Web Crypto", () => {
  const key = new TextEncoder().encode("test-host-key");
  test("only own members participate in lookups and deterministic JSON", () => {
    expect(isPlainObject(Object.create(null))).toBe(true);
    expect(isPlainObject({})).toBe(true);
    for (const value of [[], null, "x", new Date(), Object.create({ x: true })])
      expect(isPlainObject(value)).toBe(false);
    expect(ownGet({}, "constructor")).toBeUndefined();
    expect(ownGet({}, "__proto__")).toBeUndefined();
    const object = JSON.parse(
      '{"constructor":"mine","__proto__":"data","b":1,"a":[{"z":-0,"x":3}]}',
    );
    expect(ownGet(object, "constructor")).toBe("mine");
    expect(ownGet(object, "__proto__")).toBe("data");
    expect(canonicalDeterministicJson(object)).toBe(
      '{"__proto__":"data","a":[{"x":3,"z":0}],"b":1,"constructor":"mine"}',
    );
    expect(canonicalDeterministicJson([0, 1])).not.toBe(canonicalDeterministicJson([1, 0]));
    expect(() => canonicalDeterministicJson([Infinity])).toThrow();
    expect(() => canonicalDeterministicJson(new Array<number>(1))).toThrow();
  });

  test("digest functions match standard byte vectors, including slices", async () => {
    const input = new Uint8Array([0, 97, 98, 99, 0]).subarray(1, 4);
    const abc = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    expect(await sha256Hex("abc")).toBe(abc);
    expect(await sha256Hex(input)).toBe(abc);
    const rfc4231 = new Uint8Array(20).fill(0x0b);
    const tag = "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7";
    expect(await hmacSha256Hex(rfc4231, "Hi There")).toBe(tag);
    expect(await hmacSha256Hex(rfc4231, new TextEncoder().encode("Hi There"))).toBe(tag);
    expect(await timingSafeEqualStr("café", "café")).toBe(true);
    expect(await timingSafeEqualStr("", "")).toBe(true);
    expect(await timingSafeEqualStr("\ud800", "\ufffd")).toBe(false);
    expect(await timingSafeEqualStr("abc", "abd")).toBe(false);
    expect(await timingSafeEqualStr("abc", "abcd")).toBe(false);
  });

  test("private input digests bind presence, contents and Host key", async () => {
    const omitted = await privateInputsDigest(key, undefined);
    const empty = await privateInputsDigest(key, {});
    const populated = await privateInputsDigest(key, { a: "x", b: "y" });
    expect(new Set([omitted, empty, populated]).size).toBe(3);
    expect(populated).toMatch(/^[a-f0-9]{64}$/);
    expect(await privateInputsDigest(key, { b: "y", a: "x" })).toBe(populated);
    expect(await privateInputsDigest(key, { b: "x", a: "y" })).not.toBe(populated);
    expect(await privateInputsDigest(Uint8Array.of(1), {})).not.toBe(empty);
  });

  test("a cursor authenticates its keyset, filters, route, Principal, order and expiry", async () => {
    const ctx = {
      route: "/resources",
      principal: "org-α",
      sort: "uid:asc",
      normalizedFilters: { phase: "idle", name: "demo" },
    };
    const keyset = ["资源-1", 42];
    const token = await encodeCursor(key, ctx, keyset, 2000);
    expect(
      await decodeCursor(
        key,
        token,
        { ...ctx, normalizedFilters: { name: "demo", phase: "idle" } },
        1999,
      ),
    ).toEqual(keyset);
    for (const change of [
      { route: "/forms" },
      { principal: "org-β" },
      { sort: "uid:desc" },
      { normalizedFilters: { phase: "idle" } },
    ]) {
      expect(await decodeCursor(key, token, { ...ctx, ...change }, 1000)).toBeNull();
    }
    const nextToken = await encodeCursor(key, ctx, ["next", 43], 2000);
    const swappedTag =
      nextToken.slice(0, nextToken.lastIndexOf(".") + 1) + token.slice(token.lastIndexOf(".") + 1);
    expect(await decodeCursor(key, swappedTag, ctx, 1000)).toBeNull();
    expect(await decodeCursor(key, token, ctx, 2000)).toBeNull();
    expect(await decodeCursor(Uint8Array.of(0), token, ctx, 1000)).toBeNull();
    for (const altered of [
      "",
      "%",
      `${token}=`,
      token.slice(0, -1),
      (token.startsWith("a") ? "b" : "a") + token.slice(1),
    ]) {
      expect(await decodeCursor(key, altered, ctx, 1000)).toBeNull();
    }
  });
  test("a maximum-length Form keyset fits a cursor even with two full URL filters", async () => {
    const form = "https://forms.example/".padEnd(2048, "f");
    const iface = "https://interfaces.example/".padEnd(2048, "i");
    const context = {
      route: "/forms",
      principal: "public",
      sort: "form",
      normalizedFilters: { form, interface: iface },
    };
    const token = await encodeCursor(key, context, form, 2000);
    expect(await decodeCursor(key, token, context, 1000)).toBe(form);
  });
});

describe("exact Settlement decimal math", () => {
  test("wire decimals round-trip across both monetary bounds", () => {
    const maximum = `${"9".repeat(26)}.99999999`;
    const cap = `${"9".repeat(18)}.99999999`;
    expect(DECIMAL_SCALE).toBe(100_000_000n);
    expect(parseDecimalAmount(maximum)).toBe(10n ** 34n - 1n);
    expect(formatDecimalAmount(MAX_DECIMAL_SCALED)).toBe(maximum);
    expect(parseAllowanceAmount(cap)).toBe(MAX_ALLOWANCE_SCALED);
    expect(parseAllowanceAmount("0")).toBe(0n);
    expect(() => parseAllowanceAmount("1000000000000000000")).toThrow(MoneyOverflowError);
    expect(parsePositiveDecimalAmount("0.00000001")).toBe(1n);
    expect(() => parsePositiveDecimalAmount("0.000")).toThrow();
    expect(formatDecimalAmount(parseDecimalAmount("10.01000000"))).toBe("10.01");
    expect(formatDecimalAmount(DECIMAL_SCALE, 2)).toBe("1.00");
    expect(formatDecimalAmount(1n, 2)).toBe("0.00000001");
    expect(formatDecimalAmount(0n, 8)).toBe("0.00000000");
  });

  test("rejects malformed decimals, financial floats and invalid precision", () => {
    for (const amount of [
      "",
      " ",
      "+1",
      "-1",
      "-0",
      "01",
      ".1",
      "0.",
      "1e8",
      "0x10",
      "1\n",
      "1.000000000",
      "1".repeat(27),
    ])
      expect(() => parseDecimalAmount(amount)).toThrow();
    for (const precision of [-1, 9, 2.3, NaN]) {
      expect(() => formatDecimalAmount(0n, precision)).toThrow();
      expect(() => mulQuantityRateCeil(1n, 1n, 3n, precision)).toThrow();
      expect(() => computeTaxRounded(0n, 1n, precision)).toThrow();
    }
    expect(() => formatDecimalAmount(-1n)).toThrow();
    expect(() => formatDecimalAmount(MAX_DECIMAL_SCALED + 1n)).toThrow(MoneyOverflowError);
    for (const value of ["USD", "JPY", "ZZZ"]) expect(isIso4217Currency(value)).toBe(true);
    for (const value of ["usd", "US", "USDZ", "USD\n", "€", null])
      expect(isIso4217Currency(value)).toBe(false);
  });

  test("addition and subtraction check the final bound and the operands", () => {
    expect(addDecimal(parseDecimalAmount("0.1"), parseDecimalAmount("0.2"))).toBe(
      parseDecimalAmount("0.3"),
    );
    expect(subDecimal(MAX_DECIMAL_SCALED, MAX_DECIMAL_SCALED - 1n)).toBe(1n);
    expect(() => addDecimal(MAX_DECIMAL_SCALED, 1n)).toThrow(MoneyOverflowError);
    expect(() => subDecimal(0n, 1n)).toThrow(MoneyOverflowError);
    expect(() => subDecimal(MAX_DECIMAL_SCALED + 1n, 2n)).toThrow(MoneyOverflowError);
    expect(() => addDecimal(-1n, 2n)).toThrow();
  });

  test("ceil rounds the exact rational once at precisions 0, 2, 6 and 8", () => {
    for (const [precision, expected] of [
      [0, "1"],
      [2, "0.34"],
      [6, "0.333334"],
      [8, "0.33333334"],
    ] as const) {
      expect(mulQuantityRateCeil(1n, DECIMAL_SCALE, 3n, precision)).toBe(
        parseDecimalAmount(expected),
      );
      expect(mulQuantityRateCeil(3n, DECIMAL_SCALE, 3n, precision)).toBe(DECIMAL_SCALE);
    }
    expect(mulQuantityRateCeil(0n, MAX_DECIMAL_SCALED, 17n, 2)).toBe(0n);
    expect(mulQuantityRateCeil(100n, 0n, 17n, 2)).toBe(0n);
    expect(mulQuantityRateCeil(2n, MAX_DECIMAL_SCALED, 2n, 8)).toBe(MAX_DECIMAL_SCALED);
    expect(() => mulQuantityRateCeil(1n, MAX_DECIMAL_SCALED, 1n, 0)).toThrow(MoneyOverflowError);
    expect(() => mulQuantityRateCeil(2n, MAX_DECIMAL_SCALED, 1n, 8)).toThrow(MoneyOverflowError);
    expect(() => mulQuantityRateCeil(1n, 1n, 0n, 8)).toThrow();
    expect(() => mulQuantityRateCeil(-1n, 1n, 1n, 8)).toThrow();
  });

  test("tax rounds half up at the selected tax policy precision", () => {
    const rate = parseDecimalAmount("0.05");
    for (const [base, tax] of [
      ["1.29", "0.06"],
      ["1.30", "0.07"],
      ["1.31", "0.07"],
    ] as const) {
      expect(computeTaxRounded(parseDecimalAmount(base), rate, 2)).toBe(parseDecimalAmount(tax));
    }
    expect(computeTaxRounded(MAX_DECIMAL_SCALED, DECIMAL_SCALE, 8)).toBe(MAX_DECIMAL_SCALED);
    expect(() => computeTaxRounded(MAX_DECIMAL_SCALED, 2n * DECIMAL_SCALE, 8)).toThrow(
      MoneyOverflowError,
    );
    expect(() => computeTaxRounded(MAX_DECIMAL_SCALED, DECIMAL_SCALE, 2)).toThrow(
      MoneyOverflowError,
    );
  });
});

describe("RFC 9457 problem responses", () => {
  const registry = [
    [problems.invalidRequest, "invalid-request", 400, "Invalid request"],
    [problems.unauthenticated, "unauthenticated", 401, "Authentication required"],
    [problems.forbidden, "forbidden", 403, "Action not permitted"],
    [problems.notFound, "not-found", 404, "Not found"],
    [problems.nameConflict, "name-conflict", 409, "Name in use"],
    [problems.resourceBusy, "resource-busy", 409, "Operation in progress"],
    [problems.dependencyConflict, "dependency-conflict", 409, "Dependency prevents action"],
    [problems.idempotencyConflict, "idempotency-conflict", 409, "Idempotency conflict"],
    [problems.generationMismatch, "generation-mismatch", 412, "Generation changed"],
    [problems.invalidSpec, "invalid-spec", 422, "Invalid content"],
    [problems.referenceNotFound, "reference-not-found", 422, "Referenced item not found"],
    [problems.rateLimited, "rate-limited", 429, "Too many requests"],
    [problems.temporarilyUnavailable, "temporarily-unavailable", 503, "Temporarily unavailable"],
    [problems.paymentRequired, "payment-required", 402, "Payment required"],
    [problems.paymentFailed, "payment-failed", 402, "Payment failed"],
    [problems.allowanceExhausted, "allowance-exhausted", 409, "Allowance exhausted"],
    [
      problems.allowanceStateConflict,
      "allowance-state-conflict",
      409,
      "Allowance status does not permit this",
    ],
    [problems.offeringChanged, "offering-changed", 409, "Offering revision changed"],
  ] as const;

  for (const [create, name, status, title] of registry) {
    test(name, async () => {
      const error = create();
      expect(error).toBeInstanceOf(problems.TakoformV1Error);
      expect(error.problemName).toBe(name);
      const response = problems.problemResponse(error);
      expect(response.status).toBe(status);
      expect(response.headers.get("content-type")).toBe("application/problem+json");
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({
        type: `https://takoform.com/v1/problems/${name}`,
        title,
        status,
      });
    });
  }

  test("headers, optional members and HEAD follow HTTP semantics", async () => {
    expect(
      problems.problemResponse(problems.unauthenticated()).headers.get("www-authenticate"),
    ).toBe("Bearer");
    const head = problems.problemResponse(
      { problemName: "unauthenticated", wwwAuthenticate: 'Bearer realm="host"' },
      { headOnly: true },
    );
    expect(head.status).toBe(401);
    expect(head.body).toBeNull();
    expect(head.headers.get("content-type")).toBe("application/problem+json");
    expect(head.headers.get("www-authenticate")).toBe('Bearer realm="host"');
    expect(problems.problemResponse(problems.rateLimited()).headers.get("retry-after")).toMatch(
      /^\d+$/,
    );
    expect(
      problems
        .problemResponse(problems.temporarilyUnavailable({ retryAfter: 0 }))
        .headers.get("retry-after"),
    ).toBe("0");
    const busy = problems.problemResponse(
      problems.resourceBusy({ detail: "Update pending", operationId: "op-42" }),
    );
    expect(await busy.json()).toMatchObject({ detail: "Update pending", operationId: "op-42" });
    const method = problems.problemResponse({
      problemName: "about:blank",
      status: 405,
      title: "Method Not Allowed",
      allow: "GET, HEAD",
    });
    expect(method.headers.get("allow")).toBe("GET, HEAD");
    expect(await method.json()).toEqual({
      type: "about:blank",
      status: 405,
      title: "Method Not Allowed",
    });
    expect(() => problems.rateLimited({ retryAfter: -1 })).toThrow();
  });
});

describe("Edge catalogs", () => {
  test("keeps the 18 literal candidate Form IDs, and all pass ExactUrl", () => {
    const kinds = [
      "ActorNamespace",
      "AtLeastOnceQueue",
      "Container",
      "DurableWorkflow",
      "EdgeKVNamespace",
      "ModuleWorker",
      "ObjectBucket",
      "QueueConsumer",
      "SQLiteDatabase",
      "SQLiteMigrationApplication",
      "SQLiteMigrationSet",
      "StaticAssetBundle",
      "WorkerBundle",
      "WorkerCronTrigger",
      "WorkerCustomDomain",
      "WorkerDeployment",
      "WorkerEndpoint",
      "WorkerVersion",
    ];
    expect(Object.keys(EDGE_FORM_URLS).sort()).toEqual(kinds.sort());
    for (const [kind, url] of Object.entries(EDGE_FORM_URLS)) {
      expect<string>(url).toBe(`https://edge.forms.takoform.com/forms/${kind}/1.0.0/`);
      expect(isExactUrl(url)).toBe(true);
    }
  });

  test("all 23 versioned Meter identities pass ExactUrl unchanged", () => {
    const meters = [
      "worker-requests",
      "worker-cpu-ms",
      "egress-bytes",
      "kv-reads",
      "kv-writes",
      "kv-deletes",
      "kv-lists",
      "kv-storage-byte-seconds",
      "bucket-class-a-ops",
      "bucket-class-b-ops",
      "bucket-storage-byte-seconds",
      "sqlite-rows-read",
      "sqlite-rows-written",
      "sqlite-storage-byte-seconds",
      "queue-operations",
      "actor-requests",
      "actor-duration-ms",
      "actor-storage-byte-seconds",
      "workflow-steps",
      "container-vcpu-ms",
      "container-memory-mib-seconds",
      "container-egress-bytes",
      "container-image-storage-byte-seconds",
    ];
    expect(Object.keys(EDGE_METER_URLS).sort()).toEqual(meters.sort());
    for (const [slug, url] of Object.entries(EDGE_METER_URLS)) {
      expect<string>(url).toBe(`https://edge.forms.takoform.com/meters/${slug}/1.0.0`);
      expect(isExactUrl(url)).toBe(true);
    }
  });

  test("maps every hosted price key to an Edge meter", () => {
    for (const key of Object.keys(pricing.meters)) {
      expect(edgeMeterForPricingKey(key)).toBeDefined();
    }
    expect(edgeMeterForPricingKey("workers.requests")).toBe(EDGE_METER_URLS["worker-requests"]);
    expect(edgeMeterForPricingKey("wfp.requests")).toBe(edgeMeterForPricingKey("workers.requests"));
    expect(edgeMeterForPricingKey("container.cpu")).toBe(EDGE_METER_URLS["container-vcpu-ms"]);
    expect(edgeMeterForPricingKey("d1.storage")).toBe(
      EDGE_METER_URLS["sqlite-storage-byte-seconds"],
    );
    expect(edgeMeterForPricingKey("queue.operations")).toBe(EDGE_METER_URLS["queue-operations"]);
    expect(edgeMeterForPricingKey("actor.requests")).toBe(EDGE_METER_URLS["actor-requests"]);
    expect(edgeMeterForPricingKey("actor.duration-ms")).toBe(EDGE_METER_URLS["actor-duration-ms"]);
    expect(edgeMeterForPricingKey("actor.storage")).toBe(
      EDGE_METER_URLS["actor-storage-byte-seconds"],
    );
    expect(edgeMeterForPricingKey("workflow.steps")).toBe(EDGE_METER_URLS["workflow-steps"]);
    const mappedMeters = new Set(
      Object.keys(pricing.meters).map((key) => edgeMeterForPricingKey(key)),
    );
    expect([...mappedMeters].sort()).toEqual(Object.values(EDGE_METER_URLS).sort());
    for (const key of ["unknown", "constructor", "__proto__"])
      expect(edgeMeterForPricingKey(key)).toBeUndefined();
  });
});

test("the router matches literal static segments, decodes identifiers and preflights organization sessions", async () => {
  const baseUrl = "https://host.example/api/v1";
  const origin = "https://console.example";
  const sql = createMemorySql();
  await applyTakoformV1Schema(sql);
  const options = {
    baseUrl,
    sql,
    objects: createMemoryObjectStore(),
    cursorKey: new Uint8Array(32).fill(17),
    simulateMissingBackends: true as const,
    allowedOrigins: [origin],
    autoExecute: false,
  };
  const host = createTakoformV1Host({
    ...options,
    auth: {
      authenticate: async () => ({ principal: "p", label: null }),
      authorize: async () => true,
    },
  });
  const get = (path: string) => host.fetch(new Request(baseUrl + path));
  expect((await get("/me")).status).toBe(200);
  for (const path of ["/%6De", "/%72esources/uid", "/login/uid/%70oll"])
    expect((await get(path)).status).toBe(404);
  await sql.run(
    `INSERT INTO tf_v1_resources(uid,principal,form_url,name,generation,phase,spec_json,
       observed_json,output_json,last_operation,created_at,backend_id,target_key)
     VALUES ('x.abc','p',?,'example',1,'idle','{}','{}','{}','op',?,'backend','x.abc')`,
    [EDGE_FORM_URLS.EdgeKVNamespace, new Date().toISOString()],
  );
  const resource = await get("/resources/x%2Eabc");
  expect(resource.status).toBe(200);
  expect(await resource.json()).toMatchObject({ uid: "x.abc" });
  for (const path of ["/resources/a%2fb", "/resources/a%5Cb", "/resources/%FF"])
    expect((await get(path)).status).toBe(400);
  // Some Fetch implementations normalize dot segments while constructing Request.
  // Exercise the original request target when the transport preserves it.
  for (const part of [".", "..", "%2e", ".%2E", "%2e%2E"]) {
    const request = new Request(baseUrl);
    Object.defineProperty(request, "url", { value: `${baseUrl}/resources/${part}` });
    expect((await host.fetch(request)).status).toBe(400);
  }
  const preflight = () =>
    new Request(`${baseUrl}/me`, {
      method: "OPTIONS",
      headers: {
        Origin: origin,
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "Takoform-Organization",
      },
    });
  expect((await host.fetch(preflight())).headers.get("Access-Control-Allow-Headers")).not.toContain(
    "Takoform-Organization",
  );
  const accountHost = createTakoformV1Host({
    ...options,
    accounts: {
      authenticate: async () => null,
      requireOwner: async () => {
        throw new Error("Preflight must not authenticate");
      },
    },
  });
  const result = await accountHost.fetch(preflight());
  expect(result.status).toBe(204);
  expect(result.headers.get("Access-Control-Allow-Headers")).toContain("Takoform-Organization");
});
