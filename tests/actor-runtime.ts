import "./actor-service.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { ACTOR_NAMESPACE_FORM } from "../src/edge/actor-form.ts";
import {
  closeActorMeter,
  completeActorMeasurement,
  readActorMeter,
} from "../src/edge/actor-meter.ts";
import {
  claimActorExecution,
  stageActorCompletion,
  recordActorStop,
} from "../src/edge/actor-execution.ts";
import { createActorTarget } from "../src/edge/actor-target.ts";
import { put, type Store, type Transaction } from "../src/storage/transaction.ts";
import {
  LocalActorRuntime,
  type ActorContext,
  type ActorExecution,
  type RecoverActorExecution,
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
  const now = () => 123_456;
  class AlarmActor extends Counter {
    override async fetch(request: Request) {
      if (new URL(request.url).pathname === "/set") {
        await this.context.alarm.set(now() - 1);
        return new Response("set");
      }
      return super.fetch(request, {} as ActorTurn);
    }
    override async alarm() {
      await this.context.alarm.set(now() + 60_000);
      if (failures-- > 0) throw new Error("injected alarm failure");
    }
  }
  const runtime = new LocalActorRuntime({
    organization: "org-a",
    root,
    store,
    broker,
    now,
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
    const minute = 120_000;
    assert.equal((await runtime.meter("namespace-a", minute, minute + 60_000)).requests, "3");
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
    now: () => 123_456,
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
    const minute = 120_000;
    assert.equal((await runtime.meter("namespace-a", minute, minute + 60_000)).requests, "1");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Actor meter persists completed stream duration across minute, restart and deletion", async () => {
  const root = mkdtempSync(join(tmpdir(), "actor-meter-"));
  const store = memoryStore();
  let target!: ReturnType<typeof createActorTarget>;
  let now = 59_990;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  class Metered extends Counter {
    override async start() {}
    override async fetch(request: Request) {
      if (new URL(request.url).pathname === "/fail") {
        now += 5;
        throw new Error("Actor callback failure");
      }
      return new Response(
        new ReadableStream({
          async pull(controller) {
            await gate;
            controller.enqueue(new TextEncoder().encode("ok"));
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
    now: () => now,
    select: async () => ({
      constructor: Metered as never,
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
  const runtime = new LocalActorRuntime(options);
  target = createActorTarget({
    organization: "org-a",
    store,
    runtime,
    prepare: async () => "ready",
  });
  try {
    await target.execute(job("create", 1), {});
    const response = await runtime.fetch(
      "namespace-a",
      "u_meter",
      new Request("https://example.test/"),
    );
    assert.equal((await runtime.observe("namespace-a")).activeActorCount, 1);
    await assert.rejects(runtime.meter("namespace-a", 0, 60_000), /unresolved turn/);
    const restarted = new LocalActorRuntime(options);
    await assert.rejects(restarted.meter("namespace-a", 0, 60_000), /unresolved turn/);
    now = 60_010;
    release();
    assert.equal(await response.text(), "ok");
    // A subsequent same-ID turn can begin only after the prior meter end is durable.
    const failed = await runtime.fetch(
      "namespace-a",
      "u_meter",
      new Request("https://example.test/fail"),
    );
    assert.equal(failed.status, 500);
    await failed.text();
    // Reading the final HTTP byte precedes physical termination. Wait for
    // the same ID lease with a non-due alarm, which opens no new context.
    assert.equal(await runtime.deliverAlarm("namespace-a", "u_meter"), false);
    assert.deepEqual(await restarted.meter("namespace-a", 0, 60_000), {
      requests: "1",
      durationMs: "10",
    });
    assert.deepEqual(await restarted.closeMeter("namespace-a", 0, 60_000), {
      requests: "1",
      durationMs: "10",
    });
    assert.deepEqual(await restarted.meter("namespace-a", 60_000, 120_000), {
      requests: "1",
      durationMs: "15",
    });
    assert.deepEqual(await restarted.meter("namespace-a", 60_000, 60_012), {
      requests: "1",
      durationMs: "12",
    });
    assert.deepEqual(await restarted.meter("namespace-a", 60_012, 60_020), {
      requests: "0",
      durationMs: "3",
    });
    await assert.rejects(
      restarted.meter("namespace-a", 59_990, 60_010),
      /Invalid Actor meter range/,
    );
    assert.equal((await target.execute(job("delete", 2), {})).status, "succeeded");
    assert.deepEqual(await restarted.meter("namespace-a", 0, 60_000), {
      requests: "1",
      durationMs: "10",
    });
    assert.deepEqual(await restarted.closeMeter("namespace-a", 0, 60_000), {
      requests: "1",
      durationMs: "10",
    });
    await assert.rejects(
      restarted.fetch("namespace-a", "u_meter", new Request("https://example.test/")),
      {
        name: "backend_unavailable",
      },
    );
    assert.equal((await restarted.meter("namespace-a", 60_000, 120_000)).requests, "1");
  } finally {
    release();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Actor meter counts a broker-committed connection separately from its fetch", async () => {
  const root = mkdtempSync(join(tmpdir(), "actor-upgrade-meter-"));
  const store = memoryStore();
  let target!: ReturnType<typeof createActorTarget>;
  let committed = 0;
  let reserved: Response | null = null;
  const socketBroker: ActorSocketBroker = {
    ...broker,
    reserve() {
      reserved = new Response(null);
      return {
        response: reserved,
        socket: {
          id: "socket-a",
          send() {},
          close() {},
          getAttachment() {
            return null;
          },
          setAttachment() {},
        },
      };
    },
    isReserved(response) {
      return response === reserved;
    },
    async commit() {
      committed++;
    },
  };
  class Upgrading extends Counter {
    override async start() {}
    override async fetch(request: Request) {
      if (new URL(request.url).pathname === "/upgrade")
        return this.context.sockets.accept(request).response;
      return new Response("ok");
    }
  }
  const runtime = new LocalActorRuntime({
    organization: "org-a",
    root,
    store,
    broker: socketBroker,
    now: () => 123_456,
    select: async () => ({
      constructor: Upgrading as never,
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
    assert.equal(
      (
        await runtime.fetch(
          "namespace-a",
          "u_test",
          new Request("https://example.test/upgrade", {
            headers: { upgrade: "websocket" },
          }),
          true,
        )
      ).status,
      200,
    );
    assert.equal(
      await (
        await runtime.fetch("namespace-a", "u_test", new Request("https://example.test/other"))
      ).text(),
      "ok",
    );
    assert.equal(committed, 1);
    const minute = 120_000;
    let requests: string | undefined;
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        requests = (await runtime.meter("namespace-a", minute, minute + 60_000)).requests;
        break;
      } catch (error) {
        if (!(error instanceof Error) || !/unresolved turn/.test(error.message)) throw error;
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
    }
    assert.equal(requests, "3");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Actor meter minute indexing is atomic and reads no completed history from other minutes", async () => {
  const backing = memoryStore();
  const scans: string[] = [];
  let failFinalization = true;
  const store: Store = {
    transact<T>(organization: string, run: () => Transaction<T>): Promise<T> {
      return backing.transact(organization, function* (): Transaction<T> {
        const transaction = run();
        let step = transaction.next();
        while (!step.done) {
          const query = step.value;
          if (query.op === "scan") scans.push(query.bucket);
          if (
            failFinalization &&
            query.op === "put" &&
            query.bucket === "actor-meter-minute-v1:namespace-a:1"
          )
            throw new Error("injected Store write failure");
          step = transaction.next(yield query);
        }
        return step.value;
      });
    },
  };
  const ticket = await claimActorExecution(
    store,
    "org-a",
    "namespace-a",
    "synthetic",
    () => 59_990,
  );
  const usage = { startedAt: 59_990, events: [{ kind: "fetch" as const, at: 59_990 }] };
  await stageActorCompletion(store, ticket, usage);
  await assert.rejects(
    recordActorStop(store, ticket, 60_010, 60_010),
    /injected Store write failure/,
  );
  await assert.rejects(readActorMeter(store, "org-a", "namespace-a", 0, 60_000), /unresolved turn/);
  failFinalization = false;
  await recordActorStop(store, ticket, 60_010, 60_010);
  scans.length = 0;
  assert.deepEqual(await readActorMeter(store, "org-a", "namespace-a", 60_000, 120_000), {
    requests: "0",
    durationMs: "10",
  });
  assert.deepEqual(scans, [
    "actor-meter-open-v1:namespace-a",
    "actor-meter-minute-v1:namespace-a:1",
  ]);
  assert.deepEqual(await readActorMeter(store, "org-a", "namespace-a", 0, 60_000), {
    requests: "1",
    durationMs: "10",
  });
});

test("Actor source meter closure rejects unknown, future and unresolved ranges, then replays", async () => {
  const store = memoryStore();
  let now = 120_000;
  const runtime = new LocalActorRuntime({
    organization: "org-a",
    root: join(tmpdir(), "actor-close-unused"),
    store,
    broker,
    now: () => now,
    select: async () => null,
    authorize: async () => {},
  });
  await assert.rejects(runtime.closeMeter("unknown", 0, 60_000), /not initialized/);
  await store.transact("org-a", function* (): Transaction<void> {
    yield* put("actor-namespace-state-v1", "ns", { phase: "ready" });
    yield* put("actor-namespace-state-v1", "never-ready", { phase: "retired" });
  });
  await assert.rejects(runtime.closeMeter("never-ready", 0, 60_000), /not initialized/);
  now = 119_999;
  await assert.rejects(runtime.closeMeter("ns", 60_000, 120_000), /not closed/);
  now = 120_000;
  const ticket = await claimActorExecution(store, "org-a", "ns", "one", () => 100);
  await assert.rejects(runtime.closeMeter("ns", 0, 60_000), /unresolved turn/);
  await stageActorCompletion(store, ticket, {
    startedAt: 100,
    events: [{ kind: "fetch", at: 101 }],
  });
  await recordActorStop(store, ticket, 110, 110);
  const usage = { requests: "1", durationMs: "10" };
  assert.deepEqual(await runtime.closeMeter("ns", 0, 60_000), usage);
  assert.deepEqual(await runtime.closeMeter("ns", 0, 60_000), usage);
  await assert.rejects(
    store.transact("org-a", function* (): Transaction<void> {
      yield* completeActorMeasurement("ns", "late", 100, 110, {
        startedAt: 100,
        events: [{ kind: "fetch", at: 101 }],
      });
    }),
    /interval is closed/,
  );
  assert.deepEqual(await runtime.meter("ns", 0, 60_000), usage);
  now = 119_999;
  await assert.rejects(runtime.closeMeter("ns", 60_001, 120_000), /not closed/);
  now = 180_000;
  // A turn at the cutoff remains valid; rollback before the cutoff does not.
  const boundary = await claimActorExecution(store, "org-a", "ns", "boundary", () => 60_000);
  await stageActorCompletion(store, boundary, {
    startedAt: 60_000,
    events: [{ kind: "fetch", at: 60_000 }],
  });
  await recordActorStop(store, boundary, 60_010, 60_010);
  assert.deepEqual(await runtime.closeMeter("ns", 60_000, 120_000), {
    requests: "1",
    durationMs: "10",
  });
  now = 120_012;
  // An actual cutoff need not wait for the next UTC minute. A nonbillable
  // gap can be skipped and later reread without extending a grant.
  assert.deepEqual(await runtime.closeMeter("ns", 120_010, 120_012), {
    requests: "0",
    durationMs: "0",
  });
  assert.deepEqual(await runtime.closeMeter("ns", 120_000, 120_010), {
    requests: "0",
    durationMs: "0",
  });
  now = 1;
  await assert.rejects(
    claimActorExecution(store, "org-a", "ns", "rolled-back", () => now),
    { name: "backend_unavailable" },
  );
  assert.deepEqual(await runtime.meter("ns", 0, 60_000), usage);
});

test("Actor queued reservation reads its clock only after source closure", async () => {
  const backing = memoryStore();
  await backing.transact("org-a", function* (): Transaction<void> {
    yield* put("actor-namespace-state-v1", "ns", { phase: "ready" });
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let holdNext = true;
  const store: Store = {
    async transact<T>(organization: string, run: () => Transaction<T>): Promise<T> {
      if (holdNext) {
        holdNext = false;
        await gate;
      }
      return backing.transact(organization, run);
    },
  };
  let now = 100;
  let clockReads = 0;
  const queued = claimActorExecution(store, "org-a", "ns", "queued", () => {
    clockReads++;
    return now;
  });
  assert.equal(clockReads, 0);
  now = 120_000;
  assert.deepEqual(await closeActorMeter(store, "org-a", "ns", 0, 60_000, () => now), {
    requests: "0",
    durationMs: "0",
  });
  now = 100;
  release();
  await assert.rejects(queued, { name: "backend_unavailable" });
  assert.equal(clockReads, 1);
  assert.deepEqual(await readActorMeter(store, "org-a", "ns", 0, 60_000), {
    requests: "0",
    durationMs: "0",
  });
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

test("Actor admission revocation during meter reservation never enters guest code", async () => {
  const root = mkdtempSync(join(tmpdir(), "actor-meter-guard-"));
  const backing = memoryStore();
  let permitted = true;
  let activeTime = 1_000;
  let entered = 0;
  const store: Store = {
    async transact<T>(organization: string, run: () => Transaction<T>): Promise<T> {
      let opening = false;
      const out = await backing.transact(organization, function* (): Transaction<T> {
        const transaction = run();
        let step = transaction.next();
        while (!step.done) {
          const query = step.value;
          if (query.op === "put" && query.bucket === "actor-meter-open-v1:namespace-a")
            opening = true;
          step = transaction.next(yield query);
        }
        return step.value;
      });
      if (opening) {
        permitted = false;
        activeTime += 5;
      }
      return out;
    },
  };
  class Revoked extends Counter {
    constructor(context: ActorContext) {
      super(context);
      entered++;
    }
    override async start() {}
  }
  const runtime = new LocalActorRuntime({
    organization: "org-a",
    root,
    store,
    broker,
    now: () => activeTime,
    select: async () => ({
      constructor: Revoked as never,
      env: {},
      versionUid: "version-a",
      namespaceEpoch: 1,
      isCurrent: async () => permitted,
      async terminate() {},
    }),
    authorize: async () => {},
  });
  try {
    await assert.rejects(
      runtime.fetch("namespace-a", "u_test", new Request("https://example.test/")),
      { name: "backend_unavailable" },
    );
    assert.equal(permitted, false);
    assert.equal(entered, 0);
    assert.deepEqual(await runtime.meter("namespace-a", 0, 60_000), {
      requests: "0",
      durationMs: "0",
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

for (const problem of ["broker", "selection", "epoch", "grants"] as const) {
  test(`Actor selection is physically released on preflight ${problem} refusal`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), "actor-early-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    let opened = 0,
      retired = 0,
      constructions = 0;
    class Synthetic extends Counter {
      constructor(context: ActorContext) {
        super(context);
        constructions++;
      }
    }
    const runtime = new LocalActorRuntime({
      organization: "org-a",
      root,
      store: memoryStore(),
      broker: {
        ...broker,
        async list() {
          if (problem === "broker") throw new Error("Broker unavailable");
          return [];
        },
      },
      async select() {
        opened++;
        return {
          constructor: Synthetic as never,
          env: {},
          versionUid: "a",
          namespaceEpoch: problem === "epoch" ? 0 : 1,
          isCurrent: async () => problem !== "selection",
          async terminate() {
            retired++;
          },
        };
      },
      async authorize(_ns, _id, epoch) {
        if (problem === "grants" && epoch)
          throw Object.assign(new Error("Access changed"), { name: "backend_unavailable" });
      },
    });
    await assert.rejects(runtime.fetch("ns", "actor", new Request("https://example.test")), {
      name: "backend_unavailable",
    });
    assert.equal(retired, opened);
    assert.equal(constructions, 0);
  });
}

test("an uncertain physical stop fences the same actor and namespace deletion across restart", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "actor-lost-stop-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = memoryStore();
  let starts = 0,
    stops = 0;
  class Serving extends Counter {
    override async start() {}
    override async fetch() {
      return new Response("ok");
    }
  }
  const make = () =>
    new LocalActorRuntime({
      organization: "org-a",
      root,
      store,
      broker,
      async select() {
        starts++;
        return {
          constructor: Serving as never,
          env: {},
          versionUid: "a",
          namespaceEpoch: 1,
          isCurrent: async () => true,
          async terminate() {
            if (++stops === 1) throw new Error("Unknown child state");
          },
        };
      },
      async authorize() {},
    });
  const invoke = async (runtime: LocalActorRuntime, id: string) =>
    (await runtime.fetch("ns", id, new Request("https://example.test/"))).text();
  const runtime = make();
  assert.equal(await invoke(runtime, "same"), "ok");
  const reopened = make();
  await assert.rejects(invoke(reopened, "same"), { name: "backend_unavailable" });
  assert.equal(starts, 1);
  await assert.rejects(reopened.observe("ns"), { name: "backend_unavailable" });
  assert.equal(await invoke(reopened, "other"), "ok");
  assert.equal(starts, 2);
  assert.equal(await reopened.retire("ns"), false);
  assert.equal(await make().retire("ns"), false);
});

test("Actor only accepts the exact termination proof and preserves the original meter times", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "actor-proof-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = memoryStore();
  let at = 59_990,
    opened = 0,
    stopped = 0;
  const selected: ActorExecution[] = [];
  class App extends Counter {
    override async start() {}
    override async fetch() {
      return new Response("ok");
    }
  }
  const make = (recover?: RecoverActorExecution) =>
    new LocalActorRuntime({
      organization: "org-a",
      root,
      store,
      broker,
      now: () => at,
      ...(recover ? { recover } : {}),
      async select(_uid, _actor, ticket) {
        opened++;
        selected.push(ticket);
        return {
          constructor: App as never,
          env: {},
          versionUid: "one",
          namespaceEpoch: 1,
          isCurrent: async () => true,
          async terminate() {
            at += 20;
            if (++stopped === 1) throw new Error("lost termination response");
          },
        };
      },
      async authorize() {},
    });
  const request = async (runtime: LocalActorRuntime) =>
    (await runtime.fetch("ns", "id", new Request("https://example.test"))).text();
  const first = make();
  assert.equal(await request(first), "ok");
  const proof = (ticket: ActorExecution) => ({
    execution: ticket,
    kind: "recorded" as const,
    stoppedAt: 60_010,
    contextClosed: true as const,
    streamsClosed: true as const,
    upgradeReservationsClosed: true as const,
  });
  for (const corrupt of [
    (ticket: ActorExecution) => proof({ ...ticket, executionId: "other" }),
    (ticket: ActorExecution) => proof({ ...ticket, actorKey: "other" }),
    (ticket: ActorExecution) => proof({ ...ticket, namespaceUid: "foreign" }),
    (ticket: ActorExecution) => proof({ ...ticket, organization: "foreign" }),
    (ticket: ActorExecution) => ({ ...proof(ticket), stoppedAt: 1_000_000 }),
    (ticket: ActorExecution) => ({ ...proof(ticket), stoppedAt: 59_000 }),
    (ticket: ActorExecution) => ({ ...proof(ticket), kind: "never-entered" as const }),
  ]) {
    await assert.rejects(request(make(async (ticket) => corrupt(ticket))), {
      name: "backend_unavailable",
    });
    assert.equal(opened, 1);
  }
  await assert.rejects(first.meter("ns", 0, 60_000), /unresolved/);
  at = 180_000;
  const recovered = make(async (ticket) => {
    assert.deepEqual(ticket, selected[0]);
    return proof(ticket);
  });
  assert.equal(await request(recovered), "ok");
  assert.equal(await recovered.deliverAlarm("ns", "id"), false);
  assert.equal(opened, 2);
  assert.equal(stopped, 2);
  assert.notEqual(selected[0]?.executionId, selected[1]?.executionId);
  assert.deepEqual(await recovered.meter("ns", 0, 60_000), { requests: "1", durationMs: "10" });
  assert.deepEqual(await recovered.meter("ns", 60_000, 120_000), {
    requests: "0",
    durationMs: "10",
  });
  assert.deepEqual(await recovered.meter("ns", 180_000, 240_000), {
    requests: "1",
    durationMs: "20",
  });
  assert.equal(await recovered.retire("ns"), true);
});

test("Actor uncertain open protects even an empty namespace until independent proof", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "actor-unknown-open-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = memoryStore();
  let opened = 0;
  const make = (recover?: RecoverActorExecution) =>
    new LocalActorRuntime({
      organization: "org-a",
      root,
      store,
      broker,
      now: () => 123,
      ...(recover ? { recover } : {}),
      async select() {
        opened++;
        throw new Error("lost startup reply");
      },
      async authorize() {},
    });
  const invoke = (runtime: LocalActorRuntime) =>
    runtime.fetch("ns", "pending", new Request("https://example.test"));
  await assert.rejects(invoke(make()), { name: "backend_unavailable" });
  await assert.rejects(invoke(make()), { name: "backend_unavailable" });
  assert.equal(opened, 1);
  assert.equal(await make().retire("ns"), false);
  const runtime = make(async (execution) => ({
    kind: "never-entered",
    execution,
    stoppedAt: 123,
    contextClosed: true,
    streamsClosed: true,
    upgradeReservationsClosed: true,
  }));
  assert.equal(await runtime.retire("ns"), true);
  assert.deepEqual(await runtime.meter("ns", 0, 60_000), { requests: "0", durationMs: "0" });
});

test("Actor startup timeout returns 504 and waits for physical retirement before the next turn", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const root = mkdtempSync(join(tmpdir(), "actor-start-limit-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = memoryStore();
  const entered = Promise.withResolvers<void>();
  const physical = Promise.withResolvers<void>();
  let initialized = 0,
    opened = 0,
    calls = 0;
  class SlowStart extends Counter {
    override async start() {
      if (++initialized === 1) {
        entered.resolve();
        await new Promise<void>(() => {});
      }
    }
    override async fetch() {
      calls++;
      return new Response("ok");
    }
  }
  const runtime = new LocalActorRuntime({
    organization: "org-a",
    root,
    store,
    broker,
    async authorize() {},
    async select() {
      opened++;
      return {
        constructor: SlowStart as never,
        env: {},
        namespaceEpoch: 1,
        versionUid: "v1",
        isCurrent: async () => true,
        async terminate() {
          await physical.promise;
        },
      };
    },
  });
  const submit = () => runtime.fetch("ns", "slow", new Request("https://example.test/"));
  const pending = submit();
  await entered.promise;
  t.mock.timers.tick(29_999);
  assert.equal(calls, 0);
  t.mock.timers.tick(1);
  assert.equal((await pending).status, 504);
  const retry = submit();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(opened, 1);
  physical.resolve();
  assert.equal(await (await retry).text(), "ok");
  assert.equal(await runtime.deliverAlarm("ns", "slow"), false);
  assert.equal(calls, 1);
  assert.equal(opened, 2);
});

test("the Actor callback wall bound keeps a timed out alarm pending without a fetch wall timeout", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const root = mkdtempSync(join(tmpdir(), "actor-event-limit-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = memoryStore();
  const inside = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>(),
    fired = Promise.withResolvers<void>();
  let alarmRuns = 0,
    terminated = 0;
  class Bounded extends Counter {
    override async start() {}
    override async fetch() {
      await this.context.alarm.set(1);
      inside.resolve();
      await release.promise;
      return new Response("connected");
    }
    override async alarm() {
      if (++alarmRuns === 1) {
        fired.resolve();
        await new Promise<void>(() => {});
      }
    }
  }
  const runtime = new LocalActorRuntime({
    organization: "org-a",
    root,
    store,
    broker,
    async authorize() {},
    select: async () => ({
      constructor: Bounded as never,
      env: {},
      versionUid: "v",
      namespaceEpoch: 1,
      isCurrent: async () => true,
      async terminate() {
        terminated++;
      },
    }),
  });
  const response = runtime.fetch("ns", "id", new Request("https://example.test/"));
  await inside.promise;
  t.mock.timers.tick(1_000_000);
  release.resolve();
  assert.equal(await (await response).text(), "connected");
  const delivery = runtime.deliverAlarm("ns", "id");
  await fired.promise;
  t.mock.timers.tick(899_999);
  assert.equal(terminated, 1);
  t.mock.timers.tick(1);
  assert.equal(await delivery, false);
  assert.equal((await runtime.observe("ns")).pendingAlarmCount, 1);
  assert.equal(await runtime.deliverAlarm("ns", "id"), true);
  assert.equal(alarmRuns, 2);
  assert.equal(terminated, 3);
});

test("trusted CPU exhaustion, caller cancellation and a broken stream keep distinct outcomes", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "actor-stream-limit-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = memoryStore();
  let start = Promise.withResolvers<void>(),
    cpu = new AbortController(),
    physical = 0;
  class Budgeted extends Counter {
    override async start() {}
    override async fetch(request: Request) {
      const path = new URL(request.url).pathname;
      start.resolve();
      if (path === "/hold") await new Promise<void>(() => {});
      return new Response(
        new ReadableStream({
          pull(controller) {
            if (path === "/error") controller.error(new Error("application failure"));
            return new Promise<void>(() => {});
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
    async authorize() {},
    select: async () => ({
      constructor: Budgeted as never,
      env: {},
      versionUid: "v",
      namespaceEpoch: 1,
      cpuExhausted: cpu.signal,
      isCurrent: async () => true,
      async terminate() {
        physical++;
      },
    }),
  });
  const send = (path: string, signal?: AbortSignal) =>
    runtime.fetch(
      "ns",
      "id",
      new Request(`https://example.test${path}`, { ...(signal ? { signal } : {}) }),
    );
  const held = send("/hold");
  await start.promise;
  cpu.abort();
  assert.equal((await held).status, 504);
  cpu = new AbortController();
  start = Promise.withResolvers<void>();
  const cancel = new AbortController();
  const pending = send("/hold", cancel.signal);
  await start.promise;
  cancel.abort();
  await assert.rejects(pending, { name: "request_aborted" });
  const active = await send("/body");
  const read = active.text();
  cpu.abort();
  await assert.rejects(read, { name: "response_aborted" });
  cpu = new AbortController();
  await assert.rejects((await send("/error")).text(), { name: "response_aborted" });
  assert.equal(await runtime.deliverAlarm("ns", "id"), false);
  assert.equal(physical, 4);
});
