import "./actor-service.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  claimActorExecution,
  noActorSelected,
  recordActorStop,
  stageActorCompletion,
} from "../src/edge/actor-execution.ts";
import { ACTOR_NAMESPACE_FORM } from "../src/edge/actor-form.ts";
import {
  ACTOR_STORAGE_METER,
  type ActorMeasurement,
  type ActorRequestBudget,
  closeActorMeter,
  closeFundedActorRequests,
  completeActorMeasurement,
  consumeActorRequest,
  preflightActorRequest,
  readActorMeter,
  registerActorRequestWindow,
  verifyActorStorage,
} from "../src/edge/actor-meter.ts";
import {
  type ActorContext,
  type ActorExecution,
  type ActorSocketBroker,
  type ActorTurn,
  LocalActorRuntime,
  type RecoverActorExecution,
} from "../src/edge/actor-runtime.ts";
import { createActorTarget } from "../src/edge/actor-target.ts";
import { get, put, type Store, type Transaction } from "../src/storage/transaction.ts";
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
function* immediate<T>(value: T): Transaction<T> {
  yield* [];
  return value;
}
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
  let now = 123_456;
  await store.transact("org-a", () =>
    registerActorRequestWindow("namespace-a", {
      holdId: "upgrade-hold",
      from: 120_000,
      to: 180_000,
      maxQuantity: "3",
    }),
  );
  let slot = 0;
  const requestBudget: ActorRequestBudget = {
    available() {
      return immediate(true);
    },
    consume(_organization, _uid, at) {
      slot++;
      return immediate({
        holdId: "upgrade-hold",
        slot: String(slot),
        admittedAt: at,
        expiresAt: 180_000,
      });
    },
  };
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
    async commitFunded(_response, execution, permit) {
      committed++;
      return { kind: "committed", execution, permit, committedAt: now };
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
    now: () => now,
    requestBudgetFor: () => requestBudget,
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
    assert.equal(slot, 3);
    now = 180_000;
    assert.equal(
      (
        await runtime.closeFundedRequests(
          "namespace-a",
          minute,
          minute + 60_000,
          "upgrade-hold",
          "3",
        )
      ).requests,
      "3",
    );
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

test("Actor paid requests consume before guest entry; free UID and paid fence survive restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "actor-paid-budget-"));
  const store = memoryStore();
  await store.transact("org-a", function* (): Transaction<void> {
    yield* put("actor-namespace-state-v1", "paid", { phase: "ready" });
    yield* registerActorRequestWindow("paid", {
      holdId: "hold-a",
      from: 0,
      to: 60_000,
      maxQuantity: "1",
    });
    yield* put("actor-namespace-state-v1", "free", { phase: "ready" });
  });
  let now = 59_999;
  let capacity = 1;
  let entered = 0;
  let terminated = 0;
  let waitSelection = false;
  const selected = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const budget: ActorRequestBudget = {
    available(_organization, _uid, at) {
      return immediate(at < 60_000);
    },
    *consume(_organization, uid, at) {
      const used = (yield* get<number>("test-actor-budget", uid)) ?? 0;
      if (at >= 60_000 || used >= capacity) return null;
      yield* put("test-actor-budget", uid, used + 1);
      return { holdId: "hold-a", slot: String(used + 1), admittedAt: at, expiresAt: 60_000 };
    },
  };
  class PaidActor extends Counter {
    constructor(context: ActorContext) {
      super(context);
      entered++;
    }
    override async start() {}
    override async fetch() {
      return new Response(null);
    }
  }
  const make = (funded: boolean) =>
    new LocalActorRuntime({
      organization: "org-a",
      root,
      store,
      broker,
      now: () => now,
      ...(funded
        ? {
            requestBudgetFor: (_organization: string, uid: string) =>
              uid === "paid" ? budget : null,
          }
        : {}),
      authorize: async () => {},
      select: async () => {
        if (waitSelection) {
          selected.resolve();
          await release.promise;
          waitSelection = false;
        }
        return {
          constructor: PaidActor as never,
          env: {},
          versionUid: "version-a",
          namespaceEpoch: 1,
          isCurrent: async () => true,
          async terminate() {
            terminated++;
          },
        };
      },
    });
  const runtime = make(true);
  const request = () => new Request("https://example.test/");
  try {
    assert.equal((await runtime.fetch("paid", "one", request())).status, 200);
    assert.equal(await runtime.deliverAlarm("paid", "one"), false);
    assert.equal(entered, 1);
    await assert.rejects(runtime.fetch("paid", "two", request()), { name: "backend_unavailable" });
    assert.equal(entered, 1);
    capacity = 2;
    waitSelection = true;
    const queued = runtime.fetch("paid", "queued", request());
    await selected.promise;
    now = 60_000;
    release.resolve();
    await assert.rejects(queued, { name: "backend_unavailable" });
    assert.equal(entered, 1);
    assert.ok(terminated >= 3);
    assert.equal((await runtime.fetch("free", "one", request())).status, 200);
    const restarted = make(false);
    await assert.rejects(restarted.fetch("paid", "restart", request()), {
      name: "backend_unavailable",
    });
    assert.equal((await restarted.fetch("free", "restart", request())).status, 200);
    const unresolved = await claimActorExecution(
      store,
      "org-a",
      "paid",
      "unresolved",
      () => 59_999,
    );
    now = 120_000;
    await assert.rejects(
      restarted.closeFundedRequests("paid", 0, 60_000, "hold-a", "1"),
      /unresolved turn/,
    );
    await noActorSelected(store, unresolved, now);
    assert.deepEqual(await restarted.closeFundedRequests("paid", 0, 60_000, "hold-a", "1"), {
      requests: "1",
      durationMs: "0",
      requestHoldId: "hold-a",
    });
    await assert.rejects(restarted.closeFundedRequests("paid", 0, 60_000, "other", "1"));
    await assert.rejects(restarted.closeFundedRequests("paid", 0, 60_000, "hold-a", "0"));
  } finally {
    release.resolve();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Actor upgrade refuses the connection when its second slot is unavailable", async () => {
  const root = mkdtempSync(join(tmpdir(), "actor-paid-upgrade-"));
  const store = memoryStore();
  await store.transact("org-a", () =>
    registerActorRequestWindow("ns", { holdId: "one-slot", from: 0, to: 60_000, maxQuantity: "1" }),
  );
  await store.transact("org-a", function* (): Transaction<void> {
    yield* put("actor-namespace-state-v1", "ns", { phase: "ready" });
  });
  let used = 0;
  let committed = 0;
  let now = 1_000;
  let reserved: Response | null = null;
  const budget: ActorRequestBudget = {
    available() {
      return immediate(true);
    },
    consume(_organization, _uid, at) {
      if (used === 1) return immediate(null);
      used++;
      return immediate({ holdId: "one-slot", slot: "1", admittedAt: at, expiresAt: 60_000 });
    },
  };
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
    async commitFunded() {
      committed++;
      throw new Error("second slot was not reserved");
    },
  };
  class Upgrade extends Counter {
    override async start() {}
    override async fetch(request: Request) {
      return this.context.sockets.accept(request).response;
    }
  }
  const runtime = new LocalActorRuntime({
    organization: "org-a",
    root,
    store,
    broker: socketBroker,
    now: () => now,
    requestBudgetFor: () => budget,
    authorize: async () => {},
    select: async () => ({
      constructor: Upgrade as never,
      env: {},
      versionUid: "v",
      namespaceEpoch: 1,
      isCurrent: async () => true,
      async terminate() {},
    }),
  });
  try {
    const response = await runtime.fetch(
      "ns",
      "id",
      new Request("https://example.test/", {
        headers: { upgrade: "websocket" },
      }),
      true,
    );
    assert.equal(response.status, 500);
    await response.text();
    assert.equal(await runtime.deliverAlarm("ns", "id"), false);
    assert.equal(committed, 0);
    assert.equal(used, 1);
    now = 60_000;
    assert.deepEqual(await runtime.closeFundedRequests("ns", 0, 60_000, "one-slot", "1"), {
      requests: "1",
      durationMs: "0",
      requestHoldId: "one-slot",
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Actor request slots cannot be consumed twice, even by another execution", async () => {
  const store = memoryStore();
  await assert.rejects(
    preflightActorRequest(
      store,
      "org-a",
      "undefined-mode",
      () => 1_000,
      () => undefined as never,
    ),
    { name: "backend_unavailable" },
  );
  const stopped: ActorRequestBudget = {
    available() {
      return immediate(false);
    },
    consume() {
      return immediate(null);
    },
  };
  await assert.rejects(
    preflightActorRequest(
      store,
      "org-a",
      "stopped",
      () => 1_000,
      () => stopped,
    ),
    { name: "backend_unavailable" },
  );
  await assert.rejects(
    preflightActorRequest(store, "org-a", "stopped", () => 1_001),
    {
      name: "backend_unavailable",
    },
  );
  const budget: ActorRequestBudget = {
    available() {
      return immediate(true);
    },
    consume(_organization, _uid, at) {
      return immediate({ holdId: "same", slot: "1", admittedAt: at, expiresAt: 60_000 });
    },
  };
  const budgetFor = () => budget;
  assert.deepEqual(
    await consumeActorRequest(store, "org-a", "ns", "execution-a", "fetch", () => 1_000, budgetFor),
    { holdId: "same", slot: "1", admittedAt: 1_000, expiresAt: 60_000 },
  );
  await assert.rejects(
    consumeActorRequest(store, "org-a", "ns", "execution-b", "fetch", () => 1_001, budgetFor),
    { name: "backend_unavailable" },
  );
});

test("Actor rechecks the original hold after start before entering a paid callback", async () => {
  const root = mkdtempSync(join(tmpdir(), "actor-revoked-budget-"));
  const store = memoryStore();
  let revoked = false;
  let entered = 0;
  let invoked = 0;
  let now = 1_000;
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const budget: ActorRequestBudget = {
    available(_organization, _uid, _at, holdId) {
      return immediate(!holdId || !revoked);
    },
    consume(_organization, _uid, at) {
      return immediate({ holdId: "revocable", slot: "1", admittedAt: at, expiresAt: 60_000 });
    },
  };
  class Revocable extends Counter {
    constructor(context: ActorContext) {
      super(context);
      entered++;
    }
    override async start() {
      started.resolve();
      await release.promise;
    }
    override async fetch() {
      invoked++;
      return new Response(null);
    }
  }
  const runtime = new LocalActorRuntime({
    organization: "org-a",
    root,
    store,
    broker,
    now: () => now,
    requestBudgetFor: () => budget,
    authorize: async () => {},
    select: async () => ({
      constructor: Revocable as never,
      env: {},
      versionUid: "v",
      namespaceEpoch: 1,
      isCurrent: async () => true,
      async terminate() {},
    }),
  });
  try {
    const pending = runtime.fetch("ns", "id", new Request("https://example.test/"));
    await started.promise;
    assert.equal(entered, 1);
    revoked = true;
    release.resolve();
    await assert.rejects(pending, { name: "backend_unavailable" });
    assert.equal(invoked, 0);
    now = 60_000;
    assert.deepEqual(await runtime.meter("ns", 0, 60_000), { requests: "0", durationMs: "0" });
  } finally {
    release.resolve();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Actor never closes a request whose original permit expired at the event", async () => {
  const store = memoryStore();
  await store.transact("org-a", function* (): Transaction<void> {
    yield* put("actor-namespace-state-v1", "ns", { phase: "ready" });
  });
  const budget: ActorRequestBudget = {
    available() {
      return immediate(true);
    },
    consume(_organization, _uid, at) {
      return immediate({ holdId: "expired", slot: "1", admittedAt: at, expiresAt: 2_000 });
    },
  };
  const ticket = await claimActorExecution(store, "org-a", "ns", "id", () => 1_000);
  const permit = await consumeActorRequest(
    store,
    "org-a",
    "ns",
    ticket.executionId,
    "fetch",
    () => 1_000,
    () => budget,
  );
  assert.ok(permit);
  await stageActorCompletion(store, ticket, {
    startedAt: 1_000,
    events: [{ kind: "fetch", at: 2_000, permit }],
  });
  await assert.rejects(recordActorStop(store, ticket, 2_001, 2_001), {
    name: "backend_unavailable",
  });
  await assert.rejects(
    closeFundedActorRequests(store, "org-a", "ns", 0, 60_000, "expired", "1", () => 60_000),
    /unresolved turn/,
  );
});

test("Actor funded broker proof uses physical commit time after a delayed reply or proves no connection", async () => {
  for (const outcome of ["committed", "not-committed", "revoked"] as const) {
    const root = mkdtempSync(join(tmpdir(), "actor-funded-proof-"));
    const store = memoryStore();
    await store.transact("org-a", function* (): Transaction<void> {
      yield* put("actor-namespace-state-v1", "ns", { phase: "ready" });
      yield* registerActorRequestWindow("ns", {
        holdId: "hold",
        from: 0,
        to: 60_000,
        maxQuantity: "2",
      });
    });
    let now = 59_990;
    let issued = 0;
    let legacyCommit = 0,
      paidCommit = 0;
    const called = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let reserved: Response | null = null;
    const budget: ActorRequestBudget = {
      available() {
        return immediate(outcome !== "revoked" || issued < 2);
      },
      consume(_organization, _uid, at) {
        issued++;
        return immediate({
          holdId: "hold",
          slot: String(issued),
          admittedAt: at,
          expiresAt: 60_000,
        });
      },
    };
    const socketBroker: ActorSocketBroker = {
      ...broker,
      reserve() {
        reserved = new Response(null);
        return {
          response: reserved,
          socket: {
            id: "socket",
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
        legacyCommit++;
      },
      async commitFunded(_response, execution, permit) {
        paidCommit++;
        called.resolve();
        await release.promise;
        return outcome === "committed"
          ? { kind: "committed", execution, permit, committedAt: 59_995 }
          : { kind: "not-committed", execution, permit };
      },
    };
    class Upgrade extends Counter {
      override async start() {}
      override async fetch(request: Request) {
        return this.context.sockets.accept(request).response;
      }
    }
    const runtime = new LocalActorRuntime({
      organization: "org-a",
      root,
      store,
      broker: socketBroker,
      now: () => now,
      requestBudgetFor: () => budget,
      authorize: async () => {},
      select: async () => ({
        constructor: Upgrade as never,
        env: {},
        versionUid: "v",
        namespaceEpoch: 1,
        isCurrent: async () => true,
        async terminate() {},
      }),
    });
    try {
      const pending = runtime.fetch(
        "ns",
        "id",
        new Request("https://example.test/", {
          headers: { upgrade: "websocket" },
        }),
        true,
      );
      if (outcome !== "revoked") {
        await called.promise;
        now = 60_010;
      }
      release.resolve();
      const response = await pending;
      assert.equal(response.status, outcome === "committed" ? 200 : 500);
      await response.text();
      assert.equal(await runtime.deliverAlarm("ns", "id"), false);
      now = 60_010;
      assert.equal(paidCommit, outcome === "revoked" ? 0 : 1);
      assert.equal(legacyCommit, 0);
      assert.equal(issued, 2);
      assert.deepEqual(await runtime.closeFundedRequests("ns", 0, 60_000, "hold", "2"), {
        requests: outcome === "committed" ? "2" : "1",
        durationMs: outcome === "revoked" ? "0" : "10",
        requestHoldId: "hold",
      });
    } finally {
      release.resolve();
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("Actor unknown funded commit keeps its owner through throw, mismatch, early proof and abort", async () => {
  for (const fault of ["throw", "mismatch", "permit", "early", "expired", "abort"] as const) {
    const root = mkdtempSync(join(tmpdir(), "actor-funded-unknown-"));
    const store = memoryStore();
    await store.transact("org-a", function* (): Transaction<void> {
      yield* put("actor-namespace-state-v1", "ns", { phase: "ready" });
      yield* registerActorRequestWindow("ns", {
        holdId: "hold",
        from: 0,
        to: 60_000,
        maxQuantity: "2",
      });
    });
    let now = 59_990;
    let issued = 0;
    let terminated = 0;
    const permits: NonNullable<ActorMeasurement["events"][number]["permit"]>[] = [];
    const called = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let reserved: Response | null = null;
    const budget: ActorRequestBudget = {
      available() {
        return immediate(true);
      },
      consume(_organization, _uid, at) {
        issued++;
        const permit = { holdId: "hold", slot: String(issued), admittedAt: at, expiresAt: 60_000 };
        permits.push(permit);
        return immediate(permit);
      },
    };
    const socketBroker: ActorSocketBroker = {
      ...broker,
      reserve() {
        reserved = new Response(null);
        return {
          response: reserved,
          socket: {
            id: "socket",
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
      async commitFunded(_response, execution, permit) {
        called.resolve();
        await release.promise;
        if (fault === "throw" || fault === "abort") throw new Error("broker reply lost");
        return fault === "mismatch"
          ? {
              kind: "committed",
              execution: { ...execution, executionId: "wrong" },
              permit,
              committedAt: 59_995,
            }
          : fault === "permit"
            ? {
                kind: "committed",
                execution,
                permit: { ...permit, slot: "999" },
                committedAt: 59_995,
              }
            : {
                kind: "committed",
                execution,
                permit,
                committedAt: fault === "expired" ? 60_000 : 59_989,
              };
      },
    };
    class Upgrade extends Counter {
      override async start() {}
      override async fetch(request: Request) {
        return this.context.sockets.accept(request).response;
      }
    }
    const options = {
      organization: "org-a",
      root,
      store,
      broker: socketBroker,
      now: () => now,
      requestBudgetFor: () => budget,
      authorize: async () => {},
      select: async () => ({
        constructor: Upgrade as never,
        env: {},
        versionUid: "v",
        namespaceEpoch: 1,
        isCurrent: async () => true,
        async terminate() {
          terminated++;
        },
      }),
    };
    const runtime = new LocalActorRuntime(options);
    const abort = new AbortController();
    try {
      const pending = runtime.fetch(
        "ns",
        "id",
        new Request("https://example.test/", {
          headers: { upgrade: "websocket" },
          signal: abort.signal,
        }),
        true,
      );
      await called.promise;
      if (fault === "abort") abort.abort();
      now = 60_010;
      release.resolve();
      if (fault === "abort") await assert.rejects(pending, { name: "request_aborted" });
      else {
        const response = await pending;
        assert.equal(response.status, 500);
        await response.text();
      }
      assert.equal(await runtime.deliverAlarm("ns", "id"), false);
      assert.equal(terminated, 1);
      await assert.rejects(runtime.meter("ns", 0, 60_000), /unresolved turn/);
      const recovered = new LocalActorRuntime({
        ...options,
        recover: async (execution) => ({
          kind: "measured",
          execution,
          stoppedAt: 60_010,
          contextClosed: true as const,
          streamsClosed: true as const,
          upgradeReservationsClosed: true as const,
          measurement: {
            startedAt: 59_990,
            events: [{ kind: "fetch" as const, at: 59_990, permit: permits[0] }],
          },
        }),
      });
      await assert.rejects(recovered.fetch("ns", "id", new Request("https://example.test/")), {
        name: "backend_unavailable",
      });
      await assert.rejects(recovered.meter("ns", 0, 60_000), /unresolved turn/);
      // A termination receipt cannot replace the independent broker lookup.
      // Recover through retirement without making a second connection.
      let queries = 0;
      const inspect: RecoverActorExecution = async (execution) => ({
        kind: "recorded",
        execution,
        stoppedAt: 60_010,
        contextClosed: true,
        streamsClosed: true,
        upgradeReservationsClosed: true,
      });
      const rebuild = () =>
        new LocalActorRuntime({
          ...options,
          recover: inspect,
          broker: {
            ...socketBroker,
            async lookupFunded(execution, permit) {
              queries++;
              assert.deepEqual(permit, permits[1]);
              if (queries === 1) return null;
              if (queries === 2)
                return {
                  kind: "committed",
                  execution,
                  permit: { ...permit, slot: "42" },
                  committedAt: 59_995,
                };
              return fault === "abort"
                ? { kind: "not-committed", execution, permit }
                : { kind: "committed", execution, permit, committedAt: 59_995 };
            },
          },
        });
      for (let i = 0; i < 2; i++) {
        assert.equal(await rebuild().retire("ns"), false);
        await assert.rejects(rebuild().meter("ns", 0, 60_000), /unresolved turn/);
      }
      const final = rebuild();
      assert.equal(await final.retire("ns"), true);
      const usage = {
        requests: fault === "abort" ? "1" : "2",
        durationMs: "10",
        requestHoldId: "hold",
      };
      for (let i = 0; i < 2; i++) {
        assert.deepEqual(await final.closeFundedRequests("ns", 0, 60_000, "hold", "2"), usage);
      }
      assert.equal(issued, 2);
      assert.equal(terminated, 1);
      assert.equal(queries, 3);
    } finally {
      release.resolve();
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("Actor keeps legacy broker commits free and refuses paid commits without proof port", async () => {
  const root = mkdtempSync(join(tmpdir(), "actor-legacy-broker-"));
  const store = memoryStore();
  const now = 1_000;
  let used = 0;
  let legacyCommits = 0;
  let reserved: Response | null = null;
  const budget: ActorRequestBudget = {
    available() {
      return immediate(true);
    },
    consume(_organization, _uid, at) {
      used++;
      return immediate({ holdId: "hold", slot: String(used), admittedAt: at, expiresAt: 60_000 });
    },
  };
  const socketBroker: ActorSocketBroker = {
    ...broker,
    reserve() {
      reserved = new Response(null);
      return {
        response: reserved,
        socket: {
          id: "socket",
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
      legacyCommits++;
    },
  };
  class Upgrade extends Counter {
    override async start() {}
    override async fetch(request: Request) {
      return this.context.sockets.accept(request).response;
    }
  }
  const runtime = new LocalActorRuntime({
    organization: "org-a",
    root,
    store,
    broker: socketBroker,
    now: () => now,
    requestBudgetFor: (_organization, uid) => (uid === "paid" ? budget : null),
    authorize: async () => {},
    select: async () => ({
      constructor: Upgrade as never,
      env: {},
      versionUid: "v",
      namespaceEpoch: 1,
      isCurrent: async () => true,
      async terminate() {},
    }),
  });
  const request = () => new Request("https://example.test/", { headers: { upgrade: "websocket" } });
  try {
    const paid = await runtime.fetch("paid", "id", request(), true);
    assert.equal(paid.status, 500);
    await paid.text();
    assert.equal(await runtime.deliverAlarm("paid", "id"), false);
    assert.equal(legacyCommits, 0);
    assert.equal(used, 1);
    const free = await runtime.fetch("free", "id", request(), true);
    assert.equal(free.status, 200);
    await free.text();
    assert.equal(await runtime.deliverAlarm("free", "id"), false);
    assert.equal(legacyCommits, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a delivered idle Actor window can close after restart without claiming an unrelated zero", async () => {
  const store = memoryStore();
  const grant = { holdId: "unused", from: 0, to: 60_000, maxQuantity: "7" };
  const close = (id = "unused", capacity = "7", from = 0, to = 60_000) =>
    closeFundedActorRequests(store, "org-a", "ns", from, to, id, capacity, () => 60_000);
  await store.transact("org-a", () => put("actor-namespace-state-v1", "ns", { phase: "ready" }));
  await assert.rejects(close());
  await store.transact("org-a", () => registerActorRequestWindow("ns", grant));
  await store.transact("org-a", () => registerActorRequestWindow("ns", grant));
  await assert.rejects(
    store.transact("org-a", () => registerActorRequestWindow("ns", { ...grant, maxQuantity: "8" })),
  );
  await assert.rejects(close("unissued"));
  await assert.rejects(close("unused", "8"));
  await assert.rejects(close("unused", "7", 1));
  assert.deepEqual(await close(), { requests: "0", durationMs: "0", requestHoldId: "unused" });
  assert.deepEqual(await close(), { requests: "0", durationMs: "0", requestHoldId: "unused" });
  await assert.rejects(
    store.transact("org-a", () => registerActorRequestWindow("ns", { ...grant, holdId: "late" })),
  );
});

test("a free Actor UID cannot be silently switched to paid by a restarted selector", async () => {
  const store = memoryStore();
  await preflightActorRequest(
    store,
    "org-a",
    "free",
    () => 1_000,
    () => null,
  );
  const budget: ActorRequestBudget = {
    available: () => immediate(true),
    consume: () => immediate(null),
  };
  await assert.rejects(
    preflightActorRequest(
      store,
      "org-a",
      "free",
      () => 1_001,
      () => budget,
    ),
    { name: "backend_unavailable" },
  );
  await assert.rejects(
    store.transact("org-a", () =>
      registerActorRequestWindow("free", {
        holdId: "paid",
        from: 0,
        to: 60_000,
        maxQuantity: "3",
      }),
    ),
    { name: "backend_unavailable" },
  );
  await preflightActorRequest(
    store,
    "org-a",
    "free",
    () => 1_002,
    () => null,
  );
});

test("LocalActorRuntime lock acquisition uses injected clock for timeout", async () => {
  const { createHash } = await import("node:crypto");
  const { mkdirSync } = await import("node:fs");
  const { DatabaseSync } = await import("node:sqlite");
  const root = mkdtempSync(join(tmpdir(), "actor-lock-clock-"));
  const store = memoryStore();
  let clock = 1_000;
  let reads = 0;
  const runtime = new LocalActorRuntime({
    organization: "org-clock",
    root,
    store,
    select: async () => null,
    authorize: async () => {},
    broker,
    now: () => {
      reads += 1;
      if (reads >= 2) clock = 31_000;
      return clock;
    },
  });
  const dir = join(
    root,
    ".actor-turn-locks",
    createHash("sha256").update("org-clock\0ns").digest("hex"),
  );
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lockFile = join(dir, `${createHash("sha256").update("actor-1").digest("hex")}.sqlite`);
  const rival = new DatabaseSync(lockFile);
  try {
    rival.exec("BEGIN IMMEDIATE");
    const started = Date.now();
    await assert.rejects(runtime.fetch("ns", "actor-1", new Request("https://actor.test/")), {
      name: "backend_unavailable",
    });
    assert.ok(Date.now() - started < 5_000, "lock timeout should respect injected clock");
  } finally {
    if (rival.isTransaction) rival.exec("ROLLBACK");
    rival.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("LocalActorRuntime tracks persisted SQLite storage byte-seconds across actors, restart, and retirement", async () => {
  const root = mkdtempSync(join(tmpdir(), "actor-storage-meter-"));
  const store = memoryStore();
  const minute = Date.UTC(2026, 11, 15, 0, 0);
  let tick = minute + 1_000;
  const maxBytes = 10_000_000;
  class SqlStorageActor {
    readonly context: ActorContext;
    constructor(context: ActorContext) {
      this.context = context;
    }
    async fetch(request: Request, _turn: ActorTurn): Promise<Response> {
      const payload = await request.text();
      await this.context.storage.execute(
        "CREATE TABLE IF NOT EXISTS blobs(id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL)",
      );
      await this.context.storage.execute("INSERT INTO blobs(body) VALUES (?)", [payload]);
      return new Response("stored");
    }
    async alarm(): Promise<void> {}
    async socketMessage(): Promise<void> {}
    async socketClose(): Promise<void> {}
    async socketError(): Promise<void> {}
  }
  let target!: ReturnType<typeof createActorTarget>;
  const openRuntime = (withMeter = false) =>
    new LocalActorRuntime({
      organization: "org-storage",
      root,
      store,
      broker,
      now: () => tick,
      ...(withMeter ? { storageMeter: { maximumBytes: maxBytes } } : {}),
      authorize: async (uid, _id, epoch) => {
        await target.assertActive(uid, epoch);
      },
      select: async (uid) => {
        const state = await target.assertActive(uid);
        return {
          constructor: SqlStorageActor,
          env: {},
          versionUid: "ver-1",
          namespaceEpoch: state.epoch,
          isCurrent: async () => true,
          terminate: async () => {},
        };
      },
    });
  try {
    const runtime = openRuntime(true);
    target = createActorTarget({
      organization: "org-storage",
      store,
      runtime,
      now: () => tick,
      storageMeter: { maximumBytes: maxBytes },
      prepare: async () => "ready",
    });
    const createJob = {
      organization: "org-storage",
      resourceUid: "ns-sql",
      form: ACTOR_NAMESPACE_FORM,
      spec: { worker: { resourceUid: "w-1" }, className: "SqlStorageActor" },
      action: "create" as const,
      generation: 1,
      operationId: "create-ns-sql",
    };
    assert.equal((await target.execute(createJob, {})).status, "succeeded");
    assert.deepEqual(await runtime.storagePolicy("ns-sql"), {
      resourceUid: "ns-sql",
      since: minute + 1_000,
      maximumBytes: maxBytes,
      retiredAt: null,
    });

    // Actor 1 writes 32 KiB at +2s
    tick = minute + 2_000;
    const res1 = await runtime.fetch(
      "ns-sql",
      "actor-1",
      new Request("https://actor.test/", { method: "POST", body: "a".repeat(32_768) }),
    );
    assert.equal(await res1.text(), "stored");
    const sizeAfterActor1 = await runtime.syncStorage("ns-sql");
    assert.ok(sizeAfterActor1 >= 32_768, `expected >= 32768 bytes, got ${sizeAfterActor1}`);

    // Actor 2 writes 32 KiB at +10s using a restarted runtime (no storageMeter option needed!)
    tick = minute + 10_000;
    const restarted = openRuntime(false);
    const res2 = await restarted.fetch(
      "ns-sql",
      "actor-2",
      new Request("https://actor.test/", { method: "POST", body: "b".repeat(32_768) }),
    );
    assert.equal(await res2.text(), "stored");
    const sizeAfterActor2 = await restarted.syncStorage("ns-sql");
    assert.ok(
      sizeAfterActor2 > sizeAfterActor1,
      `expected total storage to grow (${sizeAfterActor2} > ${sizeAfterActor1})`,
    );

    // Retire namespace at +20s (deletes SQLite files and zeroes storage meter)
    tick = minute + 20_000;
    const deleteJob = {
      ...createJob,
      action: "delete" as const,
      generation: 2,
      operationId: "del-ns-sql",
    };
    assert.equal((await target.execute(deleteJob, {})).status, "succeeded");
    assert.equal((await restarted.storagePolicy("ns-sql")).retiredAt, minute + 20_000);

    tick = minute + 60_000;
    const cuts = [minute + 10_000];
    const reading = await restarted.closeStorage("ns-sql", minute, cuts);
    assert.equal(reading.meter, ACTOR_STORAGE_METER);
    assert.equal(reading.from, minute + 1_000);
    assert.equal(reading.to, minute + 20_000);
    const expectedPart1 = BigInt(sizeAfterActor1) * 8_000n;
    const expectedPart2 = BigInt(sizeAfterActor2) * 10_000n;
    assert.equal(reading.parts[0]?.byteMilliseconds, String(expectedPart1));
    assert.equal(reading.parts[1]?.byteMilliseconds, String(expectedPart2));
    assert.equal(reading.byteMilliseconds, String(expectedPart1 + expectedPart2));
    verifyActorStorage(reading, "ns-sql", maxBytes, minute + 1_000, minute + 20_000, cuts);
    // Idempotent replay after retirement
    assert.deepEqual(await restarted.closeStorage("ns-sql", minute, cuts), reading);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("LocalActorRuntime enforces actor storage capacity with storage_full rollback and always records actor stop", async () => {
  const root = mkdtempSync(join(tmpdir(), "actor-storage-full-"));
  const store = memoryStore();
  const minute = Date.UTC(2026, 11, 15, 1, 0);
  let tick = minute;
  class OverflowActor {
    readonly context: ActorContext;
    constructor(context: ActorContext) {
      this.context = context;
    }
    async fetch(request: Request, _turn: ActorTurn): Promise<Response> {
      const url = new URL(request.url);
      if (url.pathname === "/read") {
        const res = await this.context.storage.query("SELECT body FROM items ORDER BY id ASC");
        return Response.json(res.rows);
      }
      if (url.pathname === "/noop") {
        await this.context.storage.query("SELECT 1 AS ok");
        return new Response("noop");
      }
      const payload = await request.text();
      try {
        await this.context.storage.execute(
          "CREATE TABLE IF NOT EXISTS items(id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL)",
        );
        await this.context.storage.execute("INSERT INTO items(body) VALUES (?)", [payload]);
        return new Response("written", { status: 200 });
      } catch (error) {
        if (error instanceof Error && error.name === "storage_full") {
          return new Response("storage_full", { status: 507 });
        }
        throw error;
      }
    }
    async alarm(): Promise<void> {}
    async socketMessage(): Promise<void> {}
    async socketClose(): Promise<void> {}
    async socketError(): Promise<void> {}
  }
  let target!: ReturnType<typeof createActorTarget>;
  const runtime = new LocalActorRuntime({
    organization: "org-c1",
    root,
    store,
    broker,
    now: () => tick,
    authorize: async (uid, _id, epoch) => {
      await target.assertActive(uid, epoch);
    },
    select: async (uid) => {
      const state = await target.assertActive(uid);
      return {
        constructor: OverflowActor,
        env: {},
        versionUid: "ver-1",
        namespaceEpoch: state.epoch,
        isCurrent: async () => true,
        terminate: async () => {},
      };
    },
  });
  target = createActorTarget({
    organization: "org-c1",
    store,
    runtime,
    now: () => tick,
    prepare: async () => "ready",
  });
  try {
    // 1a: Overflow during SQLite write returns storage_full, rolls back, and keeps meters closable.
    const nsCap = "ns-cap";
    const capBytes = 32_768;
    const createCap = {
      organization: "org-c1",
      resourceUid: nsCap,
      form: ACTOR_NAMESPACE_FORM,
      spec: { worker: { resourceUid: "w-1" }, className: "OverflowActor" },
      action: "create" as const,
      generation: 1,
      operationId: "create-ns-cap",
    };
    assert.equal((await target.execute(createCap, {})).status, "succeeded");
    await runtime.startStorageMeter(nsCap, capBytes);

    tick = minute + 1_000;
    const okRes = await runtime.fetch(
      nsCap,
      "actor-1",
      new Request("https://actor.test/write", { method: "POST", body: "small" }),
    );
    assert.equal(okRes.status, 200);
    assert.equal(await okRes.text(), "written");

    tick = minute + 2_000;
    const fullRes = await runtime.fetch(
      nsCap,
      "actor-1",
      new Request("https://actor.test/write", { method: "POST", body: "x".repeat(65_536) }),
    );
    assert.equal(fullRes.status, 507);
    assert.equal(await fullRes.text(), "storage_full");

    // Verify rollback preserved prior row and discarded oversized insert.
    tick = minute + 3_000;
    const readRes = await runtime.fetch(nsCap, "actor-1", new Request("https://actor.test/read"));
    assert.deepEqual(await readRes.json(), [{ body: "small" }]);

    // 1b: Even when recordActorFileStorage throws storage_full inside withInstance's finally
    // (maximumBytes smaller than an empty SQLite page), recordActorStop still runs so meters close!
    const nsTiny = "ns-tiny";
    tick = minute + 5_000;
    assert.equal(
      (
        await target.execute(
          {
            ...createCap,
            resourceUid: nsTiny,
            operationId: "create-ns-tiny",
          },
          {},
        )
      ).status,
      "succeeded",
    );
    await runtime.startStorageMeter(nsTiny, 128);
    tick = minute + 6_000;
    const tinyRes = await runtime.fetch(
      nsTiny,
      "actor-tiny",
      new Request("https://actor.test/noop"),
    );
    await tinyRes.text();
    for (let attempt = 0; attempt < 50; attempt += 1) {
      if (
        (await runtime.observe(nsCap)).activeActorCount === 0 &&
        (await runtime.observe(nsTiny)).activeActorCount === 0
      )
        break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal((await runtime.observe(nsCap)).activeActorCount, 0);
    assert.equal((await runtime.observe(nsTiny)).activeActorCount, 0);

    // Advance past minute boundary and confirm BOTH closeMeter and closeStorage succeed for both namespaces!
    tick = minute + 60_000;
    const capMeter = await runtime.closeMeter(nsCap, minute, minute + 60_000);
    assert.equal(capMeter.requests, "3");
    const capStorage = await runtime.closeStorage(nsCap, minute);
    assert.ok(BigInt(capStorage.byteMilliseconds) > 0n);
    verifyActorStorage(capStorage, nsCap, capBytes, minute, minute + 60_000, []);

    const tinyMeter = await runtime.closeMeter(nsTiny, minute, minute + 60_000);
    assert.equal(tinyMeter.requests, "1");
    const tinyStorage = await runtime.closeStorage(nsTiny, minute);
    assert.equal(tinyStorage.byteMilliseconds, "0");
    verifyActorStorage(tinyStorage, nsTiny, 128, minute + 5_000, minute + 60_000, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("LocalActorRuntime.syncStorage defers while a turn is actively streaming and succeeds once complete", async () => {
  const root = mkdtempSync(join(tmpdir(), "actor-sync-guard-"));
  const store = memoryStore();
  const minute = Date.UTC(2026, 11, 15, 2, 0);
  let tick = minute;
  const gate = Promise.withResolvers<void>();
  class StreamingActor {
    readonly context: ActorContext;
    constructor(context: ActorContext) {
      this.context = context;
    }
    async fetch(): Promise<Response> {
      await this.context.storage.execute("CREATE TABLE IF NOT EXISTS t(v TEXT)");
      await this.context.storage.execute("INSERT INTO t(v) VALUES (?)", ["hello"]);
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(new TextEncoder().encode("chunk-1"));
          await gate.promise;
          controller.close();
        },
      });
      return new Response(body);
    }
    async alarm(): Promise<void> {}
    async socketMessage(): Promise<void> {}
    async socketClose(): Promise<void> {}
    async socketError(): Promise<void> {}
  }
  let target!: ReturnType<typeof createActorTarget>;
  const runtime = new LocalActorRuntime({
    organization: "org-m8",
    root,
    store,
    broker,
    now: () => tick,
    storageMeter: { maximumBytes: 1_000_000 },
    authorize: async (uid, _id, epoch) => {
      await target.assertActive(uid, epoch);
    },
    select: async (uid) => {
      const state = await target.assertActive(uid);
      return {
        constructor: StreamingActor,
        env: {},
        versionUid: "ver-1",
        namespaceEpoch: state.epoch,
        isCurrent: async () => true,
        terminate: async () => {},
      };
    },
  });
  target = createActorTarget({
    organization: "org-m8",
    store,
    runtime,
    now: () => tick,
    storageMeter: { maximumBytes: 1_000_000 },
    prepare: async () => "ready",
  });
  try {
    assert.equal(
      (
        await target.execute(
          {
            organization: "org-m8",
            resourceUid: "ns-stream",
            form: ACTOR_NAMESPACE_FORM,
            spec: { worker: { resourceUid: "w-1" }, className: "StreamingActor" },
            action: "create",
            generation: 1,
            operationId: "create-ns-stream",
          },
          {},
        )
      ).status,
      "succeeded",
    );
    tick = minute + 1_000;
    const response = await runtime.fetch(
      "ns-stream",
      "actor-s",
      new Request("https://actor.test/"),
    );
    // Turn is actively holding the open response stream -> syncStorage must reject immediately.
    await assert.rejects(
      () => runtime.syncStorage("ns-stream"),
      /Actor storage sync deferred while turn is active/,
    );
    // Complete the stream and immediately syncStorage -> drains cleanup and succeeds.
    gate.resolve();
    assert.equal(await response.text(), "chunk-1");
    tick = minute + 2_000;
    const synced = await runtime.syncStorage("ns-stream");
    assert.ok(synced > 0);
  } finally {
    gate.resolve();
    rmSync(root, { recursive: true, force: true });
  }
});
