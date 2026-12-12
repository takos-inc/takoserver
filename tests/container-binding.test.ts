import { expect, test } from "bun:test";
import {
  ContainerError,
  createContainerBinding,
  type ContainerBindingOptions,
  type ContainerExchange,
} from "../src/edge/container-binding.ts";

const digest = `sha256:${"a".repeat(64)}`;
function fixture() {
  let allowed = true;
  let calls = 0;
  let uploadCancels = 0;
  let aborts = 0;
  const revoked = new AbortController();
  let handler = async (_request: Request): Promise<Response> =>
    new Response("hello", { status: 200 });
  const options: ContainerBindingOptions = {
    containerUid: "container_1",
    workerVersionUid: "version_1",
    authorize: async (version, uid) => allowed && version === "version_1" && uid === "container_1",
    select: async (uid) =>
      uid === "container_1"
        ? { uid, generation: 7, executableDigest: digest, revoked: revoked.signal }
        : null,
    dispatch: async (_selection, request, _signal, framing) => {
      calls++;
      expect(framing.requestLength).toBeNull();
      const response = await handler(request);
      return {
        response,
        uploadDone: Promise.resolve(),
        cancelUpload: async () => {
          uploadCancels++;
        },
        abortAndWait: async () => {
          aborts++;
        },
      } satisfies ContainerExchange;
    },
  };
  return {
    binding: createContainerBinding(options),
    deny: () => {
      allowed = false;
    },
    revoke: () => revoked.abort(),
    setHandler: (next: typeof handler) => {
      handler = next;
    },
    calls: () => calls,
    uploadCancels: () => uploadCancels,
    aborts: () => aborts,
  };
}

test("binding exposes only fetch, pins a generation and preserves application status", async () => {
  const f = fixture();
  expect(Object.keys(f.binding)).toEqual(["fetch"]);
  f.setHandler(async (request) => {
    expect(request.url).toBe("http://container.invalid/private?q=1");
    expect(request.headers.get("authorization")).toBe("Bearer app");
    expect(request.headers.has("connection")).toBe(false);
    expect(request.headers.has("x-hop")).toBe(false);
    return new Response("unavailable", {
      status: 503,
      headers: { "set-cookie": "a=b", connection: "close" },
    });
  });
  const response = await f.binding.fetch(
    new Request("https://ignored.example/private?q=1", {
      headers: { authorization: "Bearer app", connection: "x-hop", "x-hop": "secret" },
    }),
  );
  expect(response.status).toBe(503);
  expect(response.headers.get("set-cookie")).toBe("a=b");
  expect(response.headers.has("connection")).toBe(false);
  expect(await response.text()).toBe("unavailable");
  expect(f.calls()).toBe(1);
  expect(f.uploadCancels()).toBe(1);
});

test("invalid input and denied authority never reach the native dispatch port", async () => {
  const f = fixture();
  for (const url of [
    "ftp://example.test/x",
    "https://user@example.test/x",
    "https://example.test/x#fragment",
    "https://example.test/%5cprivate",
  ])
    await expect(f.binding.fetch(new Request(url))).rejects.toMatchObject({
      name: "ContainerError",
      code: "invalid_request",
    });
  await expect(
    f.binding.fetch(new Request("https://example.test/", { headers: { upgrade: "websocket" } })),
  ).rejects.toMatchObject({ code: "invalid_request" });
  f.deny();
  await expect(f.binding.fetch(new Request("https://example.test/"))).rejects.toMatchObject({
    code: "backend_unavailable",
  });
  expect(f.calls()).toBe(0);
});

test("known oversized response is rejected before head; no automatic retry", async () => {
  const f = fixture();
  f.setHandler(async () => new Response("x", { headers: { "content-length": "104857601" } }));
  await expect(f.binding.fetch(new Request("https://example.test/"))).rejects.toMatchObject({
    code: "response_too_large",
  });
  expect(f.calls()).toBe(1);
  expect(f.aborts()).toBe(1);
});

test("revocation after response head errors the body and aborts native I/O", async () => {
  const f = fixture();
  f.setHandler(
    async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.enqueue(new TextEncoder().encode("data"));
          },
        }),
      ),
  );
  const response = await f.binding.fetch(new Request("https://example.test/"));
  f.revoke();
  await expect(response.text()).rejects.toBeInstanceOf(ContainerError);
  expect(f.aborts()).toBe(1);
  expect(f.calls()).toBe(1);
});
