import "./actor-service.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { ACTOR_NAMESPACE_FORM } from "../src/edge/actor-form.ts";
import { createActorTarget } from "../src/edge/actor-target.ts";
import {
  LocalActorRuntime,
  type ActorContext,
  type ActorSocketBroker,
  type ActorTurn,
} from "../src/edge/actor-runtime.ts";
import { memoryStore } from "./memory.ts";

const broker: ActorSocketBroker = {
  async list() {
    return [];
  },
  reserve() {
    throw new Error("upgrade not configured");
  },
  isReserved() {
    return false;
  },
  async commit() {},
  async discard() {},
  async closeNamespace() {},
  async count() {
    return 0;
  },
  async settleTerminal() {},
};
const spec = { worker: { resourceUid: "worker-a" }, className: "Counter" };
const job = (action: "create" | "update" | "delete", generation: number) => ({
  organization: "org-a",
  operationId: `${action}-${generation}`,
  resourceUid: "namespace-a",
  generation,
  action,
  form: ACTOR_NAMESPACE_FORM,
  spec,
});

class Counter {
  protected readonly context: ActorContext;
  constructor(context: ActorContext) {
    this.context = context;
  }
  async start(_turn: ActorTurn) {
    await this.context.storage.execute("CREATE TABLE IF NOT EXISTS item(n INTEGER NOT NULL)");
  }
  async fetch(_request: Request, _turn: ActorTurn) {
    await this.context.storage.execute("INSERT INTO item(n) VALUES (1)");
    const result = await this.context.storage.query("SELECT count(*) AS n FROM item");
    return new Response(String(result.rows[0]?.n));
  }
  async alarm(_turn: ActorTurn) {
    await this.context.storage.execute("INSERT INTO item(n) VALUES (2)");
  }
  async socketMessage(
    _socket: import("../src/edge/actor-runtime.ts").ActorSocket,
    _data: string | Uint8Array,
    _turn: ActorTurn,
  ) {}
  async socketClose(
    _socket: import("../src/edge/actor-runtime.ts").ActorSocket,
    _event: { code: number; reason: string; wasClean: boolean },
    _turn: ActorTurn,
  ) {}
  async socketError(
    _socket: import("../src/edge/actor-runtime.ts").ActorSocket,
    _event: { code: "transport_error" },
    _turn: ActorTurn,
  ) {}
}

test("Actor target, Binding, SQL and alarm survive context recreation and scoped delete", async () => {
  const root = mkdtempSync(join(tmpdir(), "actor-runtime-"));
  const store = memoryStore();
  let target!: ReturnType<typeof createActorTarget>;
  const runtime = new LocalActorRuntime({
    organization: "org-a",
    root,
    store,
    broker,
    select: async () => ({
      constructor: Counter as never,
      env: {},
      versionUid: "version-a",
      namespaceEpoch: 1,
      isCurrent: async () => true,
      async terminate() {},
    }),
    authorize: async (uid, _id, epoch) => {
      await target.assertActive(uid, epoch);
    },
  });
  target = createActorTarget({
    organization: "org-a",
    store,
    runtime,
    prepare: async () => "ready",
  });
  try {
    assert.equal((await target.execute(job("create", 1), {})).status, "succeeded");
    const binding = runtime.binding("namespace-a");
    const id = binding.idFromName("counter");
    assert.equal(await (await binding.get(id).fetch("https://example.test/")).text(), "1");
    assert.equal(await (await binding.get(id).fetch("https://example.test/")).text(), "2");
    assert.equal((await target.execute(job("delete", 2), {})).status, "succeeded");
    await assert.rejects(binding.get(id).fetch("https://example.test/"), {
      name: "backend_unavailable",
    });
    assert.equal((await target.reconcile(job("delete", 2))).status, "succeeded");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Actor response body holds the next same-ID turn until stream completion", async () => {
  const root = mkdtempSync(join(tmpdir(), "actor-stream-"));
  const store = memoryStore();
  let target!: ReturnType<typeof createActorTarget>;
  let release!: () => void;
  let starts = 0;
  class Streaming extends Counter {
    override async fetch() {
      starts++;
      if (starts > 1) return new Response("second");
      return new Response(
        new ReadableStream({
          async pull(controller) {
            await new Promise<void>((resolve) => {
              release = resolve;
            });
            controller.enqueue(new TextEncoder().encode("first"));
            controller.close();
          },
        }),
      );
    }
  }
  const runtime = new LocalActorRuntime({
    organization: "org-a",
    root,
    store,
    broker,
    select: async () => ({
      constructor: Streaming as never,
      env: {},
      versionUid: "version-a",
      namespaceEpoch: 1,
      isCurrent: async () => true,
      async terminate() {},
    }),
    authorize: async (uid, _id, epoch) => {
      await target.assertActive(uid, epoch);
    },
  });
  target = createActorTarget({
    organization: "org-a",
    store,
    runtime,
    prepare: async () => "ready",
  });
  try {
    await target.execute(job("create", 1), {});
    const stub = runtime.binding("namespace-a").get("u_test");
    const first = await stub.fetch("https://example.test/1");
    const second = stub.fetch("https://example.test/2");
    await Promise.resolve();
    assert.equal(starts, 1);
    release();
    assert.equal(await first.text(), "first");
    assert.equal(await (await second).text(), "second");
    assert.equal(starts, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Actor IDs run independently while retirement drains another runtime's stream", async () => {
  const root = mkdtempSync(join(tmpdir(), "actor-process-"));
  const store = memoryStore();
  let target!: ReturnType<typeof createActorTarget>;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  class Streaming extends Counter {
    override async fetch(request: Request) {
      if (new URL(request.url).pathname !== "/stream") return super.fetch(request, {} as ActorTurn);
      return new Response(
        new ReadableStream({
          async pull(controller) {
            await gate;
            controller.enqueue(new TextEncoder().encode("finished"));
            controller.close();
          },
        }),
      );
    }
  }
  const options = {
    organization: "org-a",
    root,
    store,
    broker,
    select: async () => ({
      constructor: Streaming as never,
      env: {},
      versionUid: "version-a",
      namespaceEpoch: 1,
      isCurrent: async () => true,
      async terminate() {},
    }),
    authorize: async (uid: string, _id: string, epoch?: number) => {
      await target.assertActive(uid, epoch);
    },
  };
  const firstRuntime = new LocalActorRuntime(options);
  const secondRuntime = new LocalActorRuntime(options);
  target = createActorTarget({
    organization: "org-a",
    store,
    runtime: secondRuntime,
    prepare: async () => "ready",
  });
  try {
    await target.execute(job("create", 1), {});
    const first = await firstRuntime.fetch(
      "namespace-a",
      "u_first",
      new Request("https://example.test/stream"),
    );
    assert.equal(
      await (
        await secondRuntime.fetch(
          "namespace-a",
          "u_second",
          new Request("https://example.test/other"),
        )
      ).text(),
      "1",
    );
    let retired = false;
    const deleting = target.execute(job("delete", 2), {}).then((result) => {
      retired = true;
      return result;
    });
    let fenced = false;
    for (let attempt = 0; attempt < 100 && !fenced; attempt++) {
      try {
        await target.assertActive("namespace-a");
      } catch (error) {
        assert.equal((error as Error).name, "backend_unavailable");
        fenced = true;
      }
      if (!fenced) await new Promise<void>((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(fenced, true);
    assert.equal(retired, false);
    release();
    assert.equal(await first.text(), "finished");
    assert.equal((await deleting).status, "succeeded");
    await assert.rejects(
      firstRuntime.fetch("namespace-a", "u_first", new Request("https://example.test/again")),
      { name: "backend_unavailable" },
    );
  } finally {
    release();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Actor alarm keeps failed delivery separate from a newly scheduled alarm", async () => {
  const root = mkdtempSync(join(tmpdir(), "actor-alarm-"));
  const store = memoryStore();
  let target!: ReturnType<typeof createActorTarget>;
  let failures = 1;
  class AlarmActor extends Counter {
    override async fetch(request: Request) {
      if (new URL(request.url).pathname === "/set") {
        await this.context.alarm.set(Date.now() - 1);
        return new Response("set");
      }
      return super.fetch(request, {} as ActorTurn);
    }
    override async alarm() {
      await this.context.alarm.set(Date.now() + 60_000);
      if (failures-- > 0) throw new Error("injected alarm failure");
    }
  }
  const runtime = new LocalActorRuntime({
    organization: "org-a",
    root,
    store,
    broker,
    select: async () => ({
      constructor: AlarmActor as never,
      env: {},
      versionUid: "version-a",
      namespaceEpoch: 1,
      isCurrent: async () => true,
      async terminate() {},
    }),
    authorize: async (uid, _id, epoch) => {
      await target.assertActive(uid, epoch);
    },
  });
  target = createActorTarget({
    organization: "org-a",
    store,
    runtime,
    prepare: async () => "ready",
  });
  try {
    await target.execute(job("create", 1), {});
    const id = runtime.binding("namespace-a").idFromName("alarm");
    await (await runtime.binding("namespace-a").get(id).fetch("https://example.test/set")).text();
    assert.equal((await runtime.observe("namespace-a")).pendingAlarmCount, 1);
    assert.equal(await runtime.deliverAlarm("namespace-a", id), false);
    assert.equal((await runtime.observe("namespace-a")).pendingAlarmCount, 1);
    assert.equal(await runtime.deliverAlarm("namespace-a", id), true);
    assert.equal((await runtime.observe("namespace-a")).pendingAlarmCount, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Actor socket callbacks cold wake with attachment and settle terminal once", async () => {
  const root = mkdtempSync(join(tmpdir(), "actor-socket-"));
  const store = memoryStore();
  let target!: ReturnType<typeof createActorTarget>;
  let attachment: Uint8Array = new Uint8Array([1]);
  const sends: string[] = [];
  let closeCount = 0;
  let starts = 0;
  const live = new Map<string, import("../src/edge/actor-runtime.ts").ActorSocket>();
  const socket = {
    id: "socket-a",
    send(data: string | Uint8Array) {
      sends.push(String(data));
    },
    close() {},
    getAttachment() {
      return attachment;
    },
    setAttachment(bytes: Uint8Array | null) {
      attachment = bytes ?? new Uint8Array();
    },
  };
  live.set(socket.id, socket);
  const socketBroker: ActorSocketBroker = {
    ...broker,
    async list() {
      return [...live.values()];
    },
    async count() {
      return live.size;
    },
    async settleTerminal(_uid, _id, socketId) {
      live.delete(socketId);
    },
  };
  class SocketActor extends Counter {
    override async start() {
      starts++;
      assert.equal(this.context.sockets.get("socket-a")?.getAttachment()?.[0], attachment[0]);
    }
    override async socketMessage(
      socket: import("../src/edge/actor-runtime.ts").ActorSocket,
      data: string | Uint8Array,
    ) {
      socket.send(data);
      socket.setAttachment(new Uint8Array([2]));
    }
    override async socketClose(socket: import("../src/edge/actor-runtime.ts").ActorSocket) {
      assert.equal(socket.getAttachment()?.[0], 2);
      closeCount++;
    }
  }
  const runtime = new LocalActorRuntime({
    organization: "org-a",
    root,
    store,
    broker: socketBroker,
    select: async () => ({
      constructor: SocketActor as never,
      env: {},
      versionUid: "version-a",
      namespaceEpoch: 1,
      isCurrent: async () => true,
      async terminate() {},
    }),
    authorize: async (uid, _id, epoch) => {
      await target.assertActive(uid, epoch);
    },
  });
  target = createActorTarget({
    organization: "org-a",
    store,
    runtime,
    prepare: async () => "ready",
  });
  try {
    await target.execute(job("create", 1), {});
    await runtime.socketMessage("namespace-a", "u_test", "socket-a", "hello");
    assert.deepEqual(sends, ["hello"]);
    assert.equal(attachment[0], 2);
    await runtime.socketClose("namespace-a", "u_test", "socket-a", {
      code: 1000,
      reason: "",
      wasClean: true,
    });
    await runtime.socketError("namespace-a", "u_test", "socket-a");
    assert.equal(closeCount, 1);
    assert.equal(starts, 2);
    assert.equal((await runtime.observe("namespace-a")).openSocketCount, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Actor target stays unready without Deployment and reports later ABI mismatch", async () => {
  const root = mkdtempSync(join(tmpdir(), "actor-target-"));
  const store = memoryStore();
  let target!: ReturnType<typeof createActorTarget>;
  let preparation: "ready" | "no-deployment" | "class-abi-mismatch" = "no-deployment";
  const runtime = new LocalActorRuntime({
    organization: "org-a",
    root,
    store,
    broker,
    select: async () => null,
    authorize: async (uid, _id, epoch) => {
      await target.assertActive(uid, epoch);
    },
  });
  target = createActorTarget({
    organization: "org-a",
    store,
    runtime,
    prepare: async () => preparation,
  });
  try {
    const created = await target.execute(job("create", 1), {});
    assert.equal(created.status, "succeeded");
    if (created.status === "succeeded") assert.equal(created.observation.observed.ready, false);
    await assert.rejects(
      runtime.binding("namespace-a").get("u_test").fetch("https://example.test/"),
      { name: "backend_unavailable" },
    );
    preparation = "class-abi-mismatch";
    const mismatch = await target.execute(job("update", 2), {});
    assert.deepEqual(mismatch, {
      status: "failed",
      effect: "none",
      fenced: true,
      code: "class_abi_mismatch",
    });
    preparation = "ready";
    const recovered = await target.execute(job("update", 3), {});
    assert.equal(recovered.status, "succeeded");
    if (recovered.status === "succeeded") assert.equal(recovered.observation.observed.ready, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
