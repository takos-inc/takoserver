import { describe, expect, test } from "bun:test";
import {
  type ArtifactFetcherOptions,
  createArtifactFetcher,
  customerText,
  EdgeV2PortError,
  MAX_ARTIFACT_FILE_BYTES,
  MAX_ARTIFACT_TOTAL_BYTES,
  type ResolvedArtifactFile,
  sha256Hex,
} from "../src/edge-v2/index.ts";

const utf8 = new TextEncoder();
const HOST = "https://artifacts.cloudflare.net";
const MANIFEST = `${HOST}/manifest.json`;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const PAUSES = [1, 1, 1];

type Call = { readonly path: string; readonly tries: number; readonly signal: AbortSignal };
type Answer = (body: Uint8Array<ArrayBuffer>, call: Call) => Response | Promise<Response>;
type Listed = { path: string; body?: Uint8Array<ArrayBuffer>; entry?: object };

const whole: Answer = (body) =>
  new Response(body, { headers: { "Content-Length": String(body.byteLength) } });
const status =
  (code: number, headers: Record<string, string> = {}): Answer =>
  () =>
    new Response(null, { status: code, headers });
/** The first tries of a file get these answers, and the later ones its body. */
const first =
  (...answers: Answer[]): Answer =>
  (body, call) =>
    (answers[call.tries - 1] ?? whole)(body, call);

/** A customer's host. `answer` may replace what it says for a file. */
async function host(
  files: readonly Listed[],
  answers: Readonly<Record<string, Answer>> = {},
  options: ArtifactFetcherOptions = {},
) {
  const bodies = new Map<string, Uint8Array<ArrayBuffer>>();
  const entries = [];
  for (const { path, body = utf8.encode(`body of ${path}`), entry } of files) {
    bodies.set(`${HOST}/${path}`, body);
    entries.push({ path, url: `${HOST}/${path}`, sha256: await sha256Hex(body), ...entry });
  }
  const manifest = utf8.encode(JSON.stringify({ files: entries }));
  bodies.set(MANIFEST, manifest);
  const tries: Record<string, number> = {};
  const checks: string[] = [];
  const open = new Set<AbortSignal>();
  let requests = 0;
  const artifacts = createArtifactFetcher({
    pauses: PAUSES,
    checkHost: async (name) => {
      checks.push(name);
    },
    fetch: (async (url: string, init: RequestInit) => {
      requests += 1;
      const path = url.slice(HOST.length + 1);
      tries[path] = (tries[path] ?? 0) + 1;
      const signal = init.signal!;
      open.add(signal);
      const call = { path, tries: tries[path], signal };
      return (answers[path] ?? whole)(bodies.get(url)!, call);
    }) as unknown as typeof fetch,
    ...options,
  });
  const ref = { url: MANIFEST, sha256: await sha256Hex(manifest) };
  return {
    ref,
    artifacts,
    tries,
    checks,
    signals: open,
    requests: () => requests,
    get: (take?: (file: ResolvedArtifactFile, signal: AbortSignal) => Promise<void>) =>
      artifacts.fetchManifest(ref, take),
  };
}
const named = (count: number): Listed[] =>
  Array.from({ length: count }, (_, index) => ({ path: `file-${index}.txt` }));
const cut: Answer = (body) =>
  new Response(body.slice(0, 3), { headers: { "Content-Length": String(body.byteLength) } });
const broken: Answer = (body) =>
  new Response(
    new ReadableStream({
      start: (controller) => controller.enqueue(body.slice(0, 3)),
      pull: (controller) => controller.error(new Error("Network connection lost.")),
    }),
  );
const lost: Answer = () => {
  throw new TypeError("Network connection lost.");
};
const failure = async (work: Promise<unknown>) => {
  const error = await work.then(
    () => null,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(EdgeV2PortError);
  const { code, effect, customer } = error as EdgeV2PortError;
  return { code, effect, text: customer?.text };
};

describe("an error that passes by itself", () => {
  test("does not fail an install of 323 files", async () => {
    const files = named(323);
    const site = await host(files, {
      "file-160.txt": first(status(503)),
      "file-161.txt": first(lost),
      "file-162.txt": first(cut),
      "file-163.txt": first(broken, status(429), status(500)),
      "manifest.json": first(status(502)),
    });
    const taken = new Map<string, string>();
    const manifest = await site.get(async (file) => {
      taken.set(file.path, new TextDecoder().decode(file.bytes));
    });
    expect(manifest.files.map((file) => file.path)).toEqual(files.map((file) => file.path));
    for (const { path } of files) expect(taken.get(path)).toBe(`body of ${path}`);
    const repeated = Object.entries(site.tries).filter(([, tries]) => tries > 1);
    expect(Object.fromEntries(repeated)).toEqual({
      "file-160.txt": 2,
      "file-161.txt": 2,
      "file-162.txt": 2,
      "file-163.txt": 4,
      "manifest.json": 2,
    });
    // The host is checked before every request, also before a repeated one.
    expect(site.checks).toHaveLength(site.requests());
  });

  test("is repeated for each status that can pass", async () => {
    for (const code of [408, 425, 429, 500, 502, 503, 504, 522, 530]) {
      const site = await host(named(1), { "file-0.txt": first(status(code)) });
      await site.get();
      expect(site.tries["file-0.txt"], String(code)).toBe(2);
    }
  });

  test("ends after four tries with the last reason and the name of the file", async () => {
    const site = await host(named(20), {
      "file-9.txt": first(status(503), lost, status(429), status(500), whole),
    });
    expect(await failure(site.get())).toEqual({
      code: "artifact_fetch_failed",
      effect: "none",
      text: "The host answered artifact file file-9.txt with HTTP 500",
    });
    expect(site.tries["file-9.txt"]).toBe(4);
    const always = await host(named(1), { "file-0.txt": cut });
    expect(await failure(always.get())).toEqual({
      code: "artifact_fetch_failed",
      effect: "none",
      text: "The host ended artifact file file-0.txt before its Content-Length",
    });
    expect(always.tries["file-0.txt"]).toBe(4);
  });

  test("waits as long as the host asks, within a bound", async () => {
    const asked = async (value: string) => {
      const site = await host(named(1), {
        "file-0.txt": first(status(429, { "Retry-After": value })),
      });
      const started = performance.now();
      const result = await site.get().then(
        () => "complete",
        (error: EdgeV2PortError) => error.customer?.text,
      );
      return { result, waited: performance.now() - started, tries: site.tries["file-0.txt"] };
    };
    const second = await asked("1");
    expect(second).toMatchObject({ result: "complete", tries: 2 });
    expect(second.waited).toBeGreaterThanOrEqual(995);
    const date = await asked(new Date(Date.now() + 2_000).toUTCString());
    expect(date).toMatchObject({ result: "complete", tries: 2 });
    expect(date.waited).toBeGreaterThanOrEqual(900);
    for (const value of ["soon", "-5", new Date(0).toUTCString()])
      expect((await asked(value)).waited).toBeLessThan(900);
    // Nobody would be served before that time.
    for (const value of ["61", new Date(Date.now() + 3_600_000).toUTCString()])
      expect(await asked(value)).toMatchObject({
        result: "The host answered artifact file file-0.txt with HTTP 429",
        tries: 1,
      });
  });

  test("includes a host that stops sending", async () => {
    const never: Answer = (_, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason));
      });
    const silent: Answer = (body) =>
      new Response(new ReadableStream({ start: (stream) => stream.enqueue(body.slice(0, 3)) }));
    const site = await host(
      named(3),
      { "file-0.txt": first(never), "file-1.txt": first(silent) },
      { stallMs: 30 },
    );
    expect((await site.get()).files).toHaveLength(3);
    expect(site.tries).toMatchObject({ "file-0.txt": 2, "file-1.txt": 2, "file-2.txt": 1 });
    const gone = await host(named(1), { "file-0.txt": never }, { stallMs: 5 });
    expect((await failure(gone.get())).text).toBe(
      "The host stopped sending artifact file file-0.txt",
    );
    expect(gone.tries["file-0.txt"]).toBe(4);
  });

  test("can be a failed lookup of the host, but never its refusal", async () => {
    const check = async (error: unknown) => {
      let checks = 0;
      const site = await host(
        named(1),
        {},
        {
          checkHost: async () => {
            checks += 1;
            if (checks === 2) throw error;
          },
        },
      );
      const result = await site.get().then(
        () => "complete",
        (reason: unknown) => reason,
      );
      return { result, checks, requests: site.requests() };
    };
    const said = customerText`The lookup failed`;
    const passing = new EdgeV2PortError("artifact_fetch_failed", said, "none", {
      repeatAfterMs: 0,
    });
    expect(await check(passing)).toEqual({ result: "complete", checks: 3, requests: 2 });
    const refused = new EdgeV2PortError("artifact_fetch_failed", said);
    expect(await check(refused)).toEqual({ result: refused, checks: 2, requests: 1 });
    expect(await check(new Error("private address"))).toMatchObject({ checks: 2, requests: 1 });
    // The verifier of a self-hosted server passes on what the resolver said.
    const resolver = (code: string) => Object.assign(new Error(`getaddrinfo ${code}`), { code });
    expect(await check(resolver("EAI_AGAIN"))).toMatchObject({ result: "complete", checks: 3 });
    expect(await check(resolver("ENOTFOUND"))).toMatchObject({ checks: 2, requests: 1 });
  });

  test("is told from a refusal by the default lookup", async () => {
    for (const [code, tries] of [
      ["EAI_AGAIN", 4],
      ["ESERVFAIL", 4],
      ["ETIMEOUT", 4],
      ["ENOTFOUND", 1],
      [undefined, 1],
    ] as const) {
      let lookups = 0;
      const artifacts = createArtifactFetcher({
        pauses: PAUSES,
        lookup: async () => {
          lookups += 1;
          throw Object.assign(new Error("lookup failed"), { code });
        },
      });
      const work = artifacts.fetchManifest({ url: MANIFEST, sha256: "a".repeat(64) });
      expect((await failure(work)).text).toBe(
        "The name of the artifact host could not be resolved",
      );
      expect(lookups, String(code)).toBe(tries);
    }
  });
});

test("a refusal is never repeated", async () => {
  const refusals: [Answer, string][] = [
    [status(301, { Location: `${HOST}/other` }), "artifact_fetch_failed"],
    [status(304), "artifact_fetch_failed"],
    [status(400), "artifact_fetch_failed"],
    [status(401), "artifact_fetch_failed"],
    [status(403), "artifact_fetch_failed"],
    [status(404), "artifact_fetch_failed"],
    [status(410), "artifact_fetch_failed"],
    [status(451), "artifact_fetch_failed"],
    [status(206), "artifact_fetch_failed"],
    // Without a length, a wrong body looks the same whether it is cut or not.
    [() => new Response("other bytes"), "artifact_integrity_failed"],
    [(body) => whole(body.slice(1), {} as Call), "artifact_integrity_failed"],
    [
      (body) => new Response(body, { headers: { "Content-Encoding": "gzip" } }),
      "artifact_integrity_failed",
    ],
    [
      (body) => new Response(body, { headers: { "Content-Length": "many" } }),
      "artifact_integrity_failed",
    ],
    [
      () => new Response("x", { headers: { "Content-Length": String(2 ** 40) } }),
      "artifact_integrity_failed",
    ],
    [
      (body) => new Response(body, { headers: { "Content-Length": "3" } }),
      "artifact_integrity_failed",
    ],
  ];
  for (const [index, [answer, code]] of refusals.entries()) {
    const site = await host(named(3), { "file-1.txt": answer });
    const error = await failure(site.get());
    expect(error, String(index)).toMatchObject({ code, effect: "none" });
    expect(error.text).toContain("artifact file file-1.txt");
    expect(site.tries["file-1.txt"], String(index)).toBe(1);
  }
});

describe("several files at the same time", () => {
  test("run at most six at once, and each starts its work with the others", async () => {
    let now = 0;
    let most = 0;
    const slow: Answer = async (body, call) => {
      now += 1;
      most = Math.max(most, now);
      await sleep(5);
      now -= 1;
      return whole(body, call);
    };
    const files = named(60);
    const site = await host(files, Object.fromEntries(files.map(({ path }) => [path, slow])));
    await site.get();
    expect(most).toBe(6);
  });

  test("a failure stops the later files, and nothing runs on after it", async () => {
    const files = named(50);
    let working = 0;
    const waiting: Answer = async (_, { signal }) => {
      working += 1;
      try {
        return await new Promise<Response>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason));
        });
      } finally {
        working -= 1;
      }
    };
    const stopped: string[] = [];
    const slow: Answer = async (body, call) => {
      await sleep(15);
      return whole(body, call);
    };
    const site = await host(files, {
      ...Object.fromEntries(files.map(({ path }) => [path, slow])),
      "file-2.txt": async () => {
        await sleep(20);
        return new Response(null, { status: 404 });
      },
      "file-3.txt": waiting,
      "file-4.txt": first(status(429, { "Retry-After": "50" })),
    });
    let storing = 0;
    const error = await failure(
      site.get(async ({ path }, signal) => {
        if (path !== "file-5.txt") return;
        storing += 1;
        // Storage that waits for its next try.
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
        stopped.push(path);
        await sleep(10);
        storing -= 1;
      }),
    );
    expect(error.text).toBe("The host answered artifact file file-2.txt with HTTP 404");
    expect({ working, storing, stopped }).toEqual({
      working: 0,
      storing: 0,
      stopped: ["file-5.txt"],
    });
    const before = site.requests();
    expect(before).toBeLessThan(20);
    await sleep(30);
    expect(site.requests()).toBe(before);
  });

  test("a deadline ends all of them and names the first open file", async () => {
    const files = named(40);
    const trickle: Answer = (_, { signal }) => {
      const timer = setInterval(() => undefined, 5);
      signal.addEventListener("abort", () => clearInterval(timer));
      return new Response(
        new ReadableStream({
          async pull(stream) {
            await sleep(5);
            if (!signal.aborted) stream.enqueue(new Uint8Array(1));
          },
        }),
      );
    };
    const site = await host(
      files,
      { "file-11.txt": trickle, "file-12.txt": trickle },
      { timeoutMs: 1_000 },
    );
    const started = performance.now();
    expect(await failure(site.get())).toEqual({
      code: "artifact_fetch_failed",
      effect: "none",
      text: "The artifact was not complete after 1 seconds. It waited for artifact file file-11.txt",
    });
    expect(performance.now() - started).toBeLessThan(3_000);
    const slow = await host(named(1), { "manifest.json": trickle }, { timeoutMs: 50 });
    expect((await failure(slow.get())).text).toContain("waited for the artifact manifest");
  });

  /** What the fetcher did when it took one file after another. */
  async function oneByOne(
    files: readonly { path: string; size: number; fault: string | null }[],
  ): Promise<string> {
    const seen = new Set<string>();
    for (const [index, { path, fault }] of files.entries()) {
      if (fault === "entry" || seen.has(path))
        return `File ${index + 1} of the artifact manifest has an invalid or repeated path, URL or SHA-256 digest`;
      seen.add(path);
      if (fault === "404") return `The host answered artifact file ${path} with HTTP 404`;
      if (fault === "digest")
        return `The content of artifact file ${path} does not match its SHA-256 digest`;
      if (fault === "take") return `No room for ${path}`;
    }
    return `complete: ${files.map(({ path }) => path).join()}`;
  }

  test("keep the order and the error of one file after another", async () => {
    // A fixed sequence, so that a failure can be repeated.
    let seed = 20270102;
    const random = () => {
      seed = (Math.imul(seed, 1_103_515_245) + 12_345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    const faults = ["entry", "404", "digest", "take", "passing"] as const;
    for (let round = 0; round < 120; round += 1) {
      const count = 1 + Math.floor(random() * 30);
      const bad = random() * 0.2;
      const files = Array.from({ length: count }, (_, index) => ({
        path: random() < bad / 4 ? "file-0" : `file-${index}`,
        size: 1,
        fault: random() < bad ? faults[Math.floor(random() * faults.length)]! : null,
      }));
      const late = files.map(() => Math.floor(random() * 4));
      const faultOf = (path: string) => files.find((file) => file.path === path)?.fault;
      const answers = Object.fromEntries(
        files.map(({ path }, index): [string, Answer] => [
          path,
          async (body, call) => {
            await sleep(late[index]!);
            const fault = faultOf(path);
            if (fault === "404") return new Response(null, { status: 404 });
            if (fault === "digest") return new Response("other");
            if (fault === "passing" && call.tries === 1) return new Response(null, { status: 503 });
            return whole(body, call);
          },
        ]),
      );
      const site = await host(
        files.map(({ path, fault }) => ({
          path,
          ...(fault === "entry" ? { entry: { sha256: "wrong" } } : {}),
        })),
        answers,
      );
      const result = await site
        .get(async ({ path }) => {
          await sleep(Math.floor(Math.random() * 3));
          if (faultOf(path) === "take") throw new Error(`No room for ${path}`);
        })
        .then(
          (manifest) => `complete: ${manifest.files.map(({ path }) => path).join()}`,
          (error: Error) => error.message,
        );
      expect(result, `round ${round}`).toBe(await oneByOne(files));
    }
  }, 60_000);

  test("keep the total limit, and refuse the same file for it", async () => {
    const body = new Uint8Array(MAX_ARTIFACT_FILE_BYTES);
    const count = MAX_ARTIFACT_TOTAL_BYTES / MAX_ARTIFACT_FILE_BYTES;
    const files: Listed[] = Array.from({ length: count }, (_, index) => ({
      path: `part-${index}`,
      body,
    }));
    const full = await host(files);
    expect((await full.get(async () => undefined)).files).toHaveLength(count);
    const small = new Uint8Array(1_000);
    const late: Answer = async (bytes, call) => {
      await sleep(40);
      return whole(bytes, call);
    };
    const large = new Uint8Array(MAX_ARTIFACT_FILE_BYTES + 1);
    // Its length is known long after the file that it pushes over the limit, also
    // when that one is refused at once.
    for (const last of [body, large]) {
      const over = await host(
        [
          ...files.slice(0, -1),
          { path: "late", body: small },
          { path: "last", body: last },
          ...named(3),
        ],
        { late },
      );
      expect(await failure(over.get(async () => undefined))).toEqual({
        code: "artifact_integrity_failed",
        effect: "none",
        text: `The size of artifact file last is over the ${MAX_ARTIFACT_FILE_BYTES - 1_000} bytes allowed for it`,
      });
    }
    for (const answer of [whole, (bytes: Uint8Array<ArrayBuffer>) => new Response(bytes)]) {
      const site = await host([{ path: "large", body: large }], { large: answer });
      expect((await failure(site.get())).text).toBe(
        `The size of artifact file large is over the ${MAX_ARTIFACT_FILE_BYTES} bytes allowed for it`,
      );
    }
  }, 60_000);
});

describe("the bytes in memory", () => {
  const MIB = 1_048_576;
  /** Counts what the host has sent and the receiver has not finished yet. */
  function counted(size: number, length: boolean) {
    const held = { now: 0, most: 0 };
    const sent = new Map<string, number>();
    const answer: Answer = (body, { path }) => {
      let at = 0;
      return new Response(
        new ReadableStream<Uint8Array>(
          {
            async pull(stream) {
              await sleep(0);
              const piece = body.subarray(at, at + 65_536);
              if (piece.byteLength === 0) return stream.close();
              at += piece.byteLength;
              held.now += piece.byteLength;
              held.most = Math.max(held.most, held.now);
              sent.set(path, at);
              stream.enqueue(piece.slice());
            },
          },
          { highWaterMark: 0 },
        ),
        length ? { headers: { "Content-Length": String(size) } } : {},
      );
    };
    const done = (path: string) => {
      held.now -= sent.get(path) ?? 0;
    };
    return { held, answer, done };
  }

  for (const length of [true, false])
    test(`stay bounded for large files ${length ? "with" : "without"} a length`, async () => {
      const size = 5 * MIB;
      const { held, answer, done } = counted(size, length);
      const body = new Uint8Array(size);
      const files = Array.from({ length: 12 }, (_, index) => ({ path: `part-${index}`, body }));
      const site = await host(files, Object.fromEntries(files.map(({ path }) => [path, answer])));
      await site.get(async ({ path }) => {
        await sleep(5);
        done(path);
      });
      expect(held.now).toBe(0);
      // One file, 8 MiB of the others, and a piece of each that waits. Without a
      // length the pieces are joined at the end, which needs them twice.
      const others = length ? 8 * MIB : 4 * MIB;
      expect(held.most).toBeLessThanOrEqual(size + others + 6 * 65_536);
      expect(held.most).toBeGreaterThan(size);
    }, 30_000);

  test("do not grow with the number of installs beyond one file each", async () => {
    const size = 4 * MIB;
    const { held, answer, done } = counted(size, true);
    const body = new Uint8Array(size);
    const installs = await Promise.all(
      ["a", "b", "c"].map((name) => {
        const files = Array.from({ length: 6 }, (_, at) => ({ path: `${name}-${at}`, body }));
        return host(files, Object.fromEntries(files.map(({ path }) => [path, answer])));
      }),
    );
    await Promise.all(
      installs.map((site) =>
        site.get(async ({ path }) => {
          await sleep(5);
          done(path);
        }),
      ),
    );
    expect(held.most).toBeLessThanOrEqual(3 * size + 8 * MIB);
  }, 30_000);

  test("come back after a failure, so the next install has all of them", async () => {
    const size = 7 * MIB;
    const body = new Uint8Array(size);
    const open: Answer = (bytes) =>
      new Response(
        new ReadableStream({ start: (controller) => controller.enqueue(bytes.slice(0, 3)) }),
        { headers: { "Content-Length": String(size) } },
      );
    for (let round = 0; round < 4; round += 1) {
      const files = Array.from({ length: 4 }, (_, index) => ({ path: `part-${index}`, body }));
      const site = await host(files, {
        "part-0": first(broken, broken, broken, broken),
        "part-1": open,
        "part-2": open,
      });
      expect((await failure(site.get())).text).toBe("Fetching artifact file part-0 failed");
    }
    const { held, answer, done } = counted(size, true);
    const files = Array.from({ length: 2 }, (_, index) => ({ path: `part-${index}`, body }));
    const site = await host(files, { "part-0": answer, "part-1": answer });
    await site.get(async ({ path }) => {
      await sleep(20);
      done(path);
    });
    expect(held.most).toBe(2 * size);
  }, 30_000);
});
