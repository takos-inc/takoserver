import { expect, test } from "bun:test";
import type { Host } from "../src/core/host.ts";
import { EDGE_V2_KV_NAMESPACE_FORM } from "../src/edge-v2/catalog.ts";
import { createEdgeV2ExportRoutes } from "../src/edge-v2/export.ts";
import type { KvExportEntry } from "../src/edge-v2/ports.ts";

const host = {
  read: async () => ({ form: EDGE_V2_KV_NAMESPACE_FORM, confirmed: {} }),
} as unknown as Host;

async function exported(entries: KvExportEntry[]): Promise<BodyInit> {
  const [route] = createEdgeV2ExportRoutes(host, {
    kv: { exportPage: async () => ({ entries, nextCursor: null }) },
  });
  const result = await route!.handle({
    principal: { organization: "org" },
    params: { uid: "res_kv" },
    query: {},
  } as never);
  expect(result.status).toBe(200);
  return result.rawBody as BodyInit;
}

const pattern = (size: number) => Uint8Array.from({ length: size }, (_, at) => (at * 7 + 3) % 256);
function pieces(bytes: Uint8Array, size: number) {
  const state = { read: 0, cancelled: false };
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (state.read >= bytes.length) return controller.close();
        controller.enqueue(bytes.slice(state.read, state.read + size));
        state.read += size;
      },
      cancel() {
        state.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { state, body };
}

test("a streamed value gives the same line as a held one", async () => {
  const entry = (valueBase64: KvExportEntry["valueBase64"]): KvExportEntry => ({
    key: 'a "b"\n\\ たこ',
    valueBase64,
    metadata: { note: '","metadata":"い"' },
    expiration: 99,
  });
  const other = { key: "z", valueBase64: "YQ==", metadata: null, expiration: null };
  for (const size of [0, 1, 2, 3, 0x6000 - 1, 0x6000, 0x6000 + 1, 200_000])
    for (const step of [1000, 0x6000, 1 << 20]) {
      const bytes = pattern(size);
      const streamed = await exported([entry(pieces(bytes, step).body), other]);
      expect(streamed).toBeInstanceOf(ReadableStream);
      expect(await new Response(streamed).text()).toBe(
        (await exported([entry(Buffer.from(bytes).toString("base64")), other])) as string,
      );
    }
});

test("a long value is read no faster than the customer takes it", async () => {
  const { state, body } = pieces(pattern(5_000_000), 10_000);
  const entry = { key: "k", valueBase64: body, metadata: null, expiration: null };
  const reader = ((await exported([entry])) as ReadableStream<Uint8Array>).getReader();
  for (let at = 0; at < 4; at += 1) await reader.read();
  expect(state.read).toBeLessThan(200_000);
  await reader.cancel();
  expect(state.cancelled).toBe(true);
});

test("a value that breaks off breaks the export, too", async () => {
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.error(new Error("cut short"));
    },
  });
  const entry = { key: "k", valueBase64: body, metadata: null, expiration: null };
  await expect(new Response(await exported([entry])).text()).rejects.toThrow("cut short");
});
