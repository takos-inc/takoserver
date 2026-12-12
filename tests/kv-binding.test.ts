import { describe, expect, test } from "bun:test";
import { createEdgeKvBinding, removeEdgeKvPage } from "../src/edge/kv-binding.ts";
import type { Store, Transaction } from "../src/storage/transaction.ts";
import { memoryStore } from "./memory.ts";

function makeBinding(
  options: {
    store?: Store;
    organization?: string;
    resourceUid?: string;
    now?: () => number;
    authorize?: (access: "read" | "write") => void | Transaction<void>;
  } = {},
) {
  return createEdgeKvBinding({
    store: options.store ?? memoryStore(),
    organization: options.organization ?? "org-a",
    resourceUid: options.resourceUid ?? "kv-a",
    now: options.now ?? (() => 1_800_000_000_000),
    authorize: options.authorize ?? (() => {}),
  });
}

const fromBuffer = (buffer: ArrayBuffer) => new Uint8Array(buffer);

describe("local EdgeKVNamespace 1.0 binding", () => {
  test("copies strings, buffers and views; distinguishes omitted and empty metadata", async () => {
    const binding = makeBinding();
    const source = new Uint8Array([9, 1, 2, 3, 8]);
    await binding.put("view", source.subarray(1, 4), { metadata: {} });
    source.fill(0);
    const stored = await binding.getWithMetadata("view");
    expect(stored && [...fromBuffer(stored.value)]).toEqual([1, 2, 3]);
    expect(stored?.metadata).toEqual({});
    await binding.put("text", "héllo");
    const text = await binding.getWithMetadata("text");
    expect(text && new TextDecoder().decode(text.value)).toBe("héllo");
    expect(text && Object.hasOwn(text, "metadata")).toBe(false);
    expect(await binding.get("missing")).toBeNull();
  });

  test("retains chunked values across binding restart and replaces metadata and TTL", async () => {
    const store = memoryStore();
    let now = 1_800_000_000_000;
    const first = makeBinding({ store, now: () => now });
    const bytes = new Uint8Array(70_000);
    bytes[0] = 12;
    bytes[32_766] = 34;
    bytes[69_999] = 56;
    await first.put("large", bytes, { metadata: { version: "old" }, expirationTtlSeconds: 60 });
    const restarted = makeBinding({ store, now: () => now });
    const roundTrip = await restarted.getWithMetadata("large");
    expect(roundTrip && [...fromBuffer(roundTrip.value)]).toEqual([...bytes]);
    expect(roundTrip?.metadata).toEqual({ version: "old" });
    await restarted.put("large", "new", { metadata: { version: "new" } });
    expect((await restarted.getWithMetadata("large"))?.metadata).toEqual({ version: "new" });
    now += 61_000;
    expect(new TextDecoder().decode((await restarted.get("large")) as ArrayBuffer)).toBe("new");
  });

  test("scopes values, cursor records and transactions by organization and resource UID", async () => {
    const store = memoryStore();
    const a = makeBinding({ store, organization: "org-a", resourceUid: "one" });
    const sameOrgOtherUid = makeBinding({ store, organization: "org-a", resourceUid: "two" });
    const otherOrg = makeBinding({ store, organization: "org-b", resourceUid: "one" });
    await a.put("key", "a");
    expect(await sameOrgOtherUid.get("key")).toBeNull();
    expect(await otherOrg.get("key")).toBeNull();
    await sameOrgOtherUid.put("key", "b");
    expect(new TextDecoder().decode((await sameOrgOtherUid.get("key")) as ArrayBuffer)).toBe("b");
    expect(new TextDecoder().decode((await a.get("key")) as ArrayBuffer)).toBe("a");
  });

  test("authorizes every read and write inside the store transaction", async () => {
    const accesses: string[] = [];
    let writesAllowed = true;
    const binding = makeBinding({
      authorize: (access) => {
        accesses.push(access);
        if (access === "write" && !writesAllowed) throw new Error("write revoked");
      },
    });
    await binding.put("key", "kept");
    writesAllowed = false;
    expect(new TextDecoder().decode((await binding.get("key")) as ArrayBuffer)).toBe("kept");
    await expect(binding.put("key", "blocked")).rejects.toThrow("write revoked");
    await expect(binding.delete("key")).rejects.toThrow("write revoked");
    expect(accesses).toEqual(["write", "read", "write", "write"]);
    expect(new TextDecoder().decode((await binding.get("key")) as ArrayBuffer)).toBe("kept");
  });

  test("lists in UTF-8 byte order, paginates across restart, and omits final cursor", async () => {
    const store = memoryStore();
    const first = makeBinding({ store });
    for (const key of ["z", "aあ", "aa", "a ", "a\u0000", "A", "a"]) await first.put(key, key);
    const one = await first.list({ prefix: "a", limit: 2 });
    expect(one).toEqual({
      keys: [{ name: "a" }, { name: "a\u0000" }],
      listComplete: false,
      cursor: expect.any(String),
    });
    const afterRestart = makeBinding({ store });
    const two = await afterRestart.list({ prefix: "a", limit: 2, cursor: one.cursor });
    expect(two).toEqual({
      keys: [{ name: "a " }, { name: "aa" }],
      listComplete: false,
      cursor: expect.any(String),
    });
    const three = await afterRestart.list({ prefix: "a", limit: 2, cursor: two.cursor });
    expect(three).toEqual({ keys: [{ name: "aあ" }], listComplete: true });
    const all = await first.list({ limit: 3 });
    expect(all.keys.map((item) => item.name)).toEqual(["A", "a", "a\u0000"]);
    expect(all.listComplete).toBe(false);
    const rest = await first.list({ limit: 3, cursor: all.cursor });
    expect(rest.keys.map((item) => item.name)).toEqual(["a ", "aa", "aあ"]);
    expect(rest.listComplete).toBe(false);
    const last = await first.list({ limit: 3, cursor: rest.cursor });
    expect(last.keys.map((item) => item.name)).toEqual(["z"]);
    expect(last.listComplete).toBe(true);
  });

  test("enforces key, value, TTL, metadata, option and cursor boundaries", async () => {
    const binding = makeBinding();
    await binding.put("x".repeat(467), "");
    expect(await binding.get("x".repeat(467))).toBeInstanceOf(ArrayBuffer);
    await expect(binding.get("x".repeat(468))).rejects.toMatchObject({ name: "invalid_key" });
    await expect(binding.get("\uD800")).rejects.toBeInstanceOf(TypeError);
    await expect(binding.put("v", "\uD800")).rejects.toBeInstanceOf(TypeError);
    await expect(binding.put("v", new Uint8Array(26_214_401))).rejects.toMatchObject({
      name: "value_too_large",
    });
    await expect(binding.put("v", "x", { expirationTtlSeconds: 59 })).rejects.toMatchObject({
      name: "invalid_ttl",
    });
    await expect(binding.put("v", "x", { expirationTtlSeconds: 1.5 })).rejects.toBeInstanceOf(
      TypeError,
    );
    await expect(binding.put("v", "x", { extra: true } as never)).rejects.toBeInstanceOf(TypeError);
    await expect(binding.put("v", "x", { metadata: { value: 1 } as never })).rejects.toBeInstanceOf(
      TypeError,
    );
    await expect(
      binding.put("v", "x", { metadata: { x: "z".repeat(1024) } }),
    ).rejects.toMatchObject({ name: "metadata_too_large" });
    await expect(binding.list({ limit: 1001 })).rejects.toMatchObject({ name: "invalid_limit" });
    await expect(binding.list({ cursor: "拒否" })).rejects.toMatchObject({
      name: "invalid_cursor",
    });
    await expect(binding.list({ cursor: "" })).rejects.toMatchObject({ name: "invalid_cursor" });
    await expect(
      binding.list({ cursor: "cur_00000000000000000000000000000000" }),
    ).rejects.toMatchObject({ name: "invalid_cursor" });
  });

  test("expires values lazily and can delete a namespace in bounded cleanup pages", async () => {
    const store = memoryStore();
    let now = 1_800_000_000_000;
    const binding = makeBinding({ store, now: () => now });
    await binding.put("short", "v", { expirationTtlSeconds: 60 });
    await binding.put("long", "v");
    await binding.put("longer", "v");
    now += 60_001;
    expect(await binding.get("short")).toBeNull();
    const page = await binding.list({ limit: 1 });
    expect(page.listComplete).toBe(false);
    const complete = await store.transact("org-a", function* () {
      return yield* removeEdgeKvPage("kv-a", 1);
    });
    expect(complete).toBe(false);
    let allGone = false;
    while (!allGone) {
      allGone = await store.transact("org-a", function* () {
        return yield* removeEdgeKvPage("kv-a", 1);
      });
    }
    expect(await binding.get("long")).toBeNull();
  });
});
