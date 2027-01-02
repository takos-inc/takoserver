import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { Evidence, Job, Observation, Target } from "../src/core/model.ts";
import {
  createArtifactFetcher,
  createEdgeV2Target,
  createMemoryReceiptStore,
  customerText,
  EDGE_V2_KV_NAMESPACE_FORM,
  EdgeV2PortError,
  type EdgeV2TargetPorts,
  sha256Hex,
} from "../src/edge-v2/index.ts";
import { create, fixture, form, key, operation, target } from "./host-contract.ts";
import { memoryStore } from "./memory.ts";

const ORG = "reasons";
const SECRET = "synthetic-private-value-1";
const log = spyOn(console, "error").mockImplementation(() => undefined);
afterEach(() => {
  log.mockClear();
});
const lines = () => log.mock.calls.map(([text]) => JSON.parse(String(text)));

async function started(now: { at: number } = { at: Date.now() }) {
  const { host, principal } = await fixture(memoryStore(), ORG, 8, {
    clock: () => now.at,
    operationTimeoutSeconds: 60,
  });
  let step = 0;
  const run = async (attempt: Target, over: object = {}) => {
    step += 1;
    const accepted = operation(
      await host.mutate(principal, key(`reason-${step}`), {
        action: "create",
        body: {
          form: form.form,
          name: `record-${step}`,
          spec: { value: "customer-spec-value" },
          privateInputs: { key: SECRET },
          ...over,
        },
      }),
    );
    await host.dispatch(ORG, accepted.id, attempt);
    return host.operation(principal, accepted.id);
  };
  return { host, principal, run, now };
}
const failing = (evidence: () => Evidence): Target => ({
  ...target,
  execute: async () => evidence(),
});
const ended = (effect: "none" | "partial" | "unknown", message?: string): Evidence => ({
  status: "failed",
  effect,
  fenced: true,
  ...(message === undefined ? {} : { message }),
});

describe("the log of an attempt", () => {
  test("names the cause of an attempt without a result, once", async () => {
    const { run, host } = await started();
    const cause = new TypeError(`fetch https://user:pass@db.example/x failed\nfor ${SECRET}`);
    const pending = await run(
      failing(() => {
        throw new Error("Preparation failed", { cause });
      }),
    );
    expect(pending.status).toBe("pending");
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toMatchObject({
      event: "operation_attempt_failed",
      operationId: pending.id,
      resourceUid: pending.resourceUid,
      form: form.form,
      action: "create",
      step: "execute",
      status: "unknown",
      effect: "unknown",
      error: {
        class: "Error",
        message: "Preparation failed",
        cause: { class: "TypeError", message: "fetch <url> failed for <private>" },
      },
    });
    const text = String(log.mock.calls[0]?.[0]);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("customer-spec-value");
    expect(text).not.toContain("user:pass");
    // A later lookup that finds nothing yet is no failed attempt.
    await host.dispatch(ORG, pending.id, {
      ...target,
      reconcile: async () => ({ status: "unknown" }),
    });
    expect(lines()).toHaveLength(1);
  });

  test("never repeats a document that a parser quotes, and is bounded", async () => {
    const { run } = await started();
    for (const error of [
      (() => {
        try {
          return JSON.parse("customer-document");
        } catch (caught) {
          return caught;
        }
      })(),
      "a thrown string with customer data",
      new Error("x".repeat(10_000)),
    ])
      await run(
        failing(() => {
          throw error;
        }),
      );
    const [parsed, thrown, long] = lines();
    expect(parsed.error).toMatchObject({ class: "SyntaxError", message: "(withheld)" });
    expect(thrown.error).toEqual({ class: "string", message: "(withheld)" });
    expect(long.error.message.length).toBeLessThan(400);
  });

  test("names why a result could not be recorded", async () => {
    const { run } = await started();
    await expect(
      run(failing(() => ({ status: "failed", effect: "none" }) as unknown as Evidence)),
    ).rejects.toThrow("Missing final evidence");
    expect(lines().at(-1)).toMatchObject({
      step: "settle",
      error: { message: "Missing final evidence" },
    });
  });
});

describe("the message of a failed operation", () => {
  test("says what to do when the target gives no message", async () => {
    const { run, host, principal } = await started();
    const message = async (effect: "none" | "partial" | "unknown") =>
      (await run(failing(() => ended(effect)))).error;
    expect(await message("none")).toEqual({
      code: "execution_failed",
      message: "Nothing was created. Update the resource to try again, or delete it.",
    });
    expect((await message("partial"))?.message).toBe(
      "The resource may be created in part. Update it to repair it, or delete it.",
    );
    expect((await message("unknown"))?.message).toContain("may be created in part");

    const live = await run(target);
    const change = async (effect: "none" | "partial", generation: number) => {
      const accepted = operation(
        await host.mutate(principal, key(`change-${generation}`), {
          action: "update",
          uid: live.resourceUid,
          generation,
          body: { spec: { value: `next-${generation}` } },
        }),
      );
      await host.dispatch(
        ORG,
        accepted.id,
        failing(() => ended(effect)),
      );
      return (await host.operation(principal, accepted.id)).error?.message;
    };
    expect(await change("none", 1)).toBe("Nothing was changed. Try the update again.");
    expect(await change("partial", 2)).toContain("A new update repairs it.");
    expect((await host.read(principal, live.resourceUid)).lastError?.message).toContain(
      "A new update repairs it.",
    );
    const removal = operation(
      await host.mutate(principal, key("removal"), {
        action: "delete",
        uid: live.resourceUid,
        generation: 3,
      }),
    );
    await host.dispatch(
      ORG,
      removal.id,
      failing(() => ended("partial")),
    );
    expect((await host.operation(principal, removal.id)).error?.message).toContain(
      "Delete it again to finish.",
    );
  });

  test("shows the text of the target on one bounded line, and never a private input", async () => {
    const { run } = await started();
    const shown = await run(failing(() => ended("none", "The class Room\nis not exported")));
    expect(shown.error?.message).toBe("The class Room is not exported");
    const long = await run(failing(() => ended("none", "y".repeat(5_000))));
    expect(long.error?.message.length).toBeLessThan(600);
    const leaking = await run(failing(() => ended("none", `Refused ${SECRET}`)));
    expect(leaking.error?.message).toBe(
      "Nothing was created. Update the resource to try again, or delete it.",
    );
  });

  test("an operation that no attempt ever started changed nothing", async () => {
    const { host, principal, now } = await started();
    const accepted = operation(await host.mutate(principal, key("late"), create("late")));
    now.at += 61_000;
    await host.dispatch(ORG, accepted.id, { ...target, fence: async () => ended("unknown") });
    expect(await host.operation(principal, accepted.id)).toMatchObject({
      status: "failed",
      effect: "none",
    });
  });
});

test("an error before the target is asked ends the operation at once", async () => {
  const store = memoryStore();
  const { host, principal } = await fixture(store, ORG, 8, {
    authorizeDispatchCredential: async () => {
      throw new Error("The credential directory did not answer");
    },
  });
  const accepted = operation(
    await host.mutate(
      { ...principal, sessionId: "credential-1" },
      key("directory"),
      create("early"),
    ),
  );
  let asked = false;
  await host.dispatch(ORG, accepted.id, {
    ...target,
    execute: async () => {
      asked = true;
      return ended("unknown");
    },
  });
  expect(asked).toBe(false);
  expect(await host.operation(principal, accepted.id)).toMatchObject({
    status: "failed",
    effect: "none",
    error: { message: "Nothing was created. Update the resource to try again, or delete it." },
  });
  expect(lines()).toHaveLength(1);
  expect(lines()[0].error.message).toBe("The credential directory did not answer");
});

describe("the target of Edge Forms", () => {
  const job = (generation = 1): Job => ({
    organization: ORG,
    operationId: `op_reason_${generation}`,
    resourceUid: "res_reason",
    generation,
    form: EDGE_V2_KV_NAMESPACE_FORM,
    action: "create",
    spec: {},
  });
  const observation: Observation = {
    observed: { exists: true },
    output: {},
    observedAt: new Date(0).toISOString(),
  };
  const ports = (create: () => Promise<Observation>) =>
    ({ kv: { create } }) as unknown as EdgeV2TargetPorts;

  test("passes on only text that was written for the customer, and keeps it", async () => {
    const receipts = createMemoryReceiptStore();
    const run = (generation: number, error: Error) =>
      createEdgeV2Target({
        receipts,
        ports: ports(async () => {
          throw error;
        }),
      }).execute(job(generation), { key: SECRET });
    const own = new EdgeV2PortError("binding_conflict", customerText`Binding ${"ROOM"} exists`);
    expect(await run(1, own)).toMatchObject({ message: "Binding ROOM exists", effect: "none" });
    expect(own.logText).toBe("Binding <value> exists");
    expect(await createEdgeV2Target({ receipts, ports: {} }).reconcile(job(1))).toEqual({
      status: "failed",
      effect: "none",
      fenced: true,
      code: "binding_conflict",
      message: "Binding ROOM exists",
    });
    const internal = await run(2, new EdgeV2PortError("target_unavailable", "Shard 7 is closed"));
    expect(internal).toEqual({
      status: "failed",
      effect: "none",
      fenced: true,
      code: "target_unavailable",
    });
    const leaking = new EdgeV2PortError("binding_conflict", customerText`Value ${SECRET} exists`);
    expect(await run(3, leaking)).not.toHaveProperty("message");
  });

  test("a lost attempt is never reported as one that changed nothing", async () => {
    const lost = () =>
      createEdgeV2Target({
        ports: ports(async () => {
          throw new Error("The connection was lost");
        }),
      });
    const first = lost();
    expect(await first.execute(job(), {})).toEqual({ status: "unknown" });
    expect(await first.fence?.(job())).toMatchObject({ status: "failed", effect: "unknown" });
    // A newer generation took over while the outcome was open.
    const receipts = createMemoryReceiptStore();
    const second = createEdgeV2Target({ receipts, ports: ports(async () => observation) });
    await receipts.advanceFence(ORG, "res_reason", 2);
    expect(await second.reconcile(job())).toMatchObject({ status: "failed", effect: "unknown" });
    // The execution itself refuses such a job before it changes anything.
    expect(await second.execute(job(2), {})).toMatchObject({ status: "failed", effect: "none" });
  });

  test("an artifact that breaks off is a failed fetch and names its file", async () => {
    const bytes = new TextEncoder().encode("export default {}");
    const manifest = new TextEncoder().encode(
      JSON.stringify({
        entrypoint: "index.js",
        files: [
          {
            path: "index.js",
            url: "https://artifacts.cloudflare.net/index.js",
            sha256: await sha256Hex(bytes),
          },
        ],
      }),
    );
    const ref = {
      url: "https://artifacts.cloudflare.net/manifest.json",
      sha256: await sha256Hex(manifest),
    };
    const fetchWith = (file: () => Response) =>
      createArtifactFetcher({
        pauses: [1],
        checkHost: async () => undefined,
        fetch: (async (url: string) =>
          url === ref.url ? new Response(manifest) : file()) as unknown as typeof fetch,
      }).fetchManifest(ref);
    await expect(
      fetchWith(
        () =>
          new Response(
            new ReadableStream({
              pull(controller) {
                controller.error(new Error("socket closed"));
              },
            }),
          ),
      ),
    ).rejects.toMatchObject({
      code: "artifact_fetch_failed",
      effect: "none",
      customer: { text: "Fetching artifact file index.js failed" },
    });
    await expect(fetchWith(() => new Response(null, { status: 404 }))).rejects.toMatchObject({
      customer: { text: "The host answered artifact file index.js with HTTP 404" },
      logText: "The host answered artifact file <value> with HTTP 404",
    });
  });
});
