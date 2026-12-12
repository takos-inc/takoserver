import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createActorService, type ActorServiceOptions } from "../src/edge/actor-service.ts";
import { selectHandler } from "../src/edge/ingress.ts";
import type {
  ActorContext,
  ActorSocket,
  ActorSocketBroker,
  ActorTurn,
} from "../src/edge/actor-runtime.ts";
import { applicationIngress, deliverServingAccess, type FetchIdentity } from "../src/edge/index.ts";
import { ACTOR_NAMESPACE_FORM } from "../src/edge/actor-form.ts";
import { WORKER_ENDPOINT_FORM } from "../src/edge/static-forms.ts";
import {
  applicationFixture,
  clockStart,
  binding,
  compiler,
  distribution,
  organization,
  ref,
} from "./application-fixture.ts";
import { memoryStore } from "./memory.ts";

const broker: ActorSocketBroker = {
  async list() {
    return [];
  },
  reserve() {
    throw new Error("No local socket transport");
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
let streamGate: Promise<void> = Promise.resolve();
class Counter {
  protected readonly context: ActorContext;
  constructor(context: ActorContext) {
    this.context = context;
  }
  async start(_turn: ActorTurn) {
    await this.context.storage.execute("CREATE TABLE IF NOT EXISTS count(n INTEGER NOT NULL)");
  }
  async fetch(request: Request, _turn: ActorTurn): Promise<Response> {
    if (new URL(request.url).pathname === "/stream") {
      const context = this.context;
      return new Response(
        new ReadableStream({
          async pull(controller) {
            await streamGate;
            await context.storage.execute("INSERT INTO count(n) VALUES (1)");
            controller.enqueue(new TextEncoder().encode("old-stream"));
            controller.close();
          },
        }),
      );
    }
    await this.context.storage.execute("INSERT INTO count(n) VALUES (1)");
    const result = await this.context.storage.query("SELECT count(*) AS n FROM count");
    return new Response(`first:${result.rows[0]?.n}`);
  }
  async alarm(_turn: ActorTurn) {}
  async socketMessage(_socket: ActorSocket, _data: string | Uint8Array, _turn: ActorTurn) {}
  async socketClose(
    _socket: ActorSocket,
    _event: { code: number; reason: string; wasClean: boolean },
    _turn: ActorTurn,
  ) {}
  async socketError(_socket: ActorSocket, _event: { code: "transport_error" }, _turn: ActorTurn) {}
}
class CounterV2 extends Counter {
  override async fetch(_request: Request, _turn: ActorTurn): Promise<Response> {
    await this.context.storage.execute("INSERT INTO count(n) VALUES (1)");
    const result = await this.context.storage.query("SELECT count(*) AS n FROM count");
    return new Response(`second:${result.rows[0]?.n}`);
  }
}

test("Node Actor adapter uses current paid Version, retains SQL across restart, and fences suspension", async () => {
  const root = mkdtempSync(join(tmpdir(), "actor-service-"));
  const store = memoryStore();
  const classes = new Map<string, typeof Counter>();
  let service!: ReturnType<typeof createActorService>;
  let plane!: ActorServiceOptions["plane"];
  const makeService = () =>
    createActorService({
      plane,
      organization,
      store,
      root,
      broker,
      execution: {
        async open(selection, className) {
          assert.equal(className, "Counter");
          const implementation = classes.get(selection.identity.versionUid);
          if (!implementation) throw new Error("Missing test executable");
          return { constructor: implementation, env: {}, async terminate() {} };
        },
      },
    });
  try {
    const f = await applicationFixture((candidate) => {
      plane = candidate;
      service = makeService();
      return {
        actor: service.target,
        prepared: async (plan) => ({
          ...compiler(plan),
          actorClasses: ["Counter"],
        }),
      };
    });
    const actorWorker = await f.newWorker();
    const namespace = await f.install(ACTOR_NAMESPACE_FORM, {
      worker: ref(actorWorker),
      className: "Counter",
    });
    const first = await f.version(actorWorker);
    classes.set(first, Counter);
    const actorDeployment = await f.deploy(actorWorker, first);
    await f.grant(actorWorker, actorDeployment);

    const callerWorker = await f.newWorker();
    const callerVersion = await f.version(callerWorker, {
      actorBindings: [binding("COUNTER", namespace)],
    });
    const callerDeployment = await f.deploy(callerWorker, callerVersion);
    await f.grant(callerWorker, callerDeployment);
    const url = await f.endpoint(callerWorker);
    let caller: { identity: FetchIdentity; isCurrent: () => Promise<boolean> } | null = null;
    const ingress = applicationIngress(f.plane, async (identity, request, isCurrent) => {
      caller = { identity, isCurrent };
      const bound = await service.bindingFor(caller, "COUNTER");
      const id = bound.idFromName("shared");
      return bound.get(id).fetch(`https://actor.example.invalid${new URL(request.url).pathname}`);
    });
    assert.equal(await (await ingress(new Request(url))).text(), "first:1");
    assert.ok(caller);
    const oldBinding = await service.bindingFor(caller, "COUNTER");
    assert.equal(
      await (
        await oldBinding
          .get(oldBinding.idFromName("shared"))
          .fetch("https://actor.example.invalid/again")
      ).text(),
      "first:2",
    );

    service = makeService(); // Same store, SQL root and selector; no prior process state.
    assert.equal(await (await ingress(new Request(url))).text(), "first:3");
    let releaseStream!: () => void;
    streamGate = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });
    const id = oldBinding.idFromName("shared");
    const inFlight = await oldBinding.get(id).fetch("https://actor.example.invalid/stream");
    const queuedOnRestart = service.runtime
      .binding(namespace)
      .get(id)
      .fetch("https://actor.example.invalid/queued");
    const second = await f.version(actorWorker);
    classes.set(second, CounterV2);
    await f.settle(await f.revise(actorDeployment, distribution(actorWorker, [second])));
    assert.equal(
      await selectHandler(f.plane, organization, actorWorker, {
        kind: "actor",
        className: "Counter",
      }),
      null,
    );
    await f.grant(actorWorker, actorDeployment, 2, 2);
    releaseStream();
    assert.equal(await inFlight.text(), "old-stream");
    assert.equal(await (await queuedOnRestart).text(), "second:5");
    assert.equal(await (await ingress(new Request(url))).text(), "second:6");

    await f.stop(actorWorker);
    assert.equal((await ingress(new Request(url))).status, 503);
    await assert.rejects(
      oldBinding.get(oldBinding.idFromName("shared")).fetch("https://actor.example.invalid/paused"),
      { name: "backend_unavailable" },
    );
    const resumed = { organization, workerUid: actorWorker, allowanceId: "runtime-resume" };
    await deliverServingAccess(
      { ...f.plane, ...resumed },
      {
        ...resumed,
        deploymentUid: actorDeployment,
        generation: 2,
        sequence: 11,
        issuedAt: clockStart,
        expiresAt: clockStart + 60_000,
      },
    );
    assert.equal(await (await ingress(new Request(url))).text(), "second:7");

    await assert.rejects(f.remove(namespace), { code: "dependency-conflict" });
    const endpoints = await f.host.resources(
      { organization, actor: "owner", sessionId: null },
      { form: WORKER_ENDPOINT_FORM },
      null,
      100,
    );
    const endpoint = endpoints.items.find(
      (item) => (item.spec.worker as { resourceUid: string }).resourceUid === callerWorker,
    );
    assert.ok(endpoint);
    await f.remove(endpoint.uid);
    await f.remove(callerDeployment);
    await f.remove(callerVersion);
    await f.remove(namespace);
    await assert.rejects(
      service.runtime
        .binding(namespace)
        .get("u_test")
        .fetch("https://actor.example.invalid/retired"),
      { name: "backend_unavailable" },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
