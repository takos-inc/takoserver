import { describe, expect, test } from "bun:test";
import type { Job } from "../src/core/model.ts";
import { probeForms, probeTarget } from "./probe-fixtures.ts";

const FORM_KV = "https://forms.publisher.example/key-value-entry/1.0.0";
const FORM_NOTE = "https://forms.publisher.example/immutable-note/1.0.0";
const FORM_GREETING = "https://forms.publisher.example/rendered-greeting/1.0.0";
const FORM_LINK_NODE = "https://forms.publisher.example/link-node/1.0.0";
const IFACE_KV_READER = "https://interfaces.publisher.example/kv-entry-reader/1.0.0";
const IFACE_LINK_NODE = "https://interfaces.publisher.example/link-node/1.0.0";
const form = (url: string) => {
  const found = probeForms.find((item) => item.form === url);
  if (!found) throw new Error(`Missing fixture ${url}`);
  return found;
};
const job = (
  values: Partial<Job> &
    Pick<Job, "operationId" | "resourceUid" | "generation" | "form" | "action" | "spec">,
): Job => ({
  organization: "probe-test",
  ...values,
});

describe("clean-room Core public-probe fixtures", () => {
  test("advertises KV, note, greeting, and link shapes with their immutable/update properties", () => {
    expect(probeForms.map(({ form: url }) => url)).toEqual([
      FORM_KV,
      FORM_NOTE,
      FORM_GREETING,
      FORM_LINK_NODE,
    ]);
    expect(form(FORM_KV)).toMatchObject({
      update: true,
      privateInputs: false,
      interfaces: [IFACE_KV_READER],
    });
    expect(form(FORM_NOTE)).toMatchObject({ update: false, privateInputs: false, interfaces: [] });
    expect(form(FORM_GREETING)).toMatchObject({
      update: true,
      privateInputs: true,
      interfaces: [],
    });
    expect(form(FORM_LINK_NODE)).toMatchObject({
      update: true,
      privateInputs: false,
      interfaces: [IFACE_LINK_NODE],
    });
  });

  test("KV key is immutable and immutable-note shape does not accept private inputs", () => {
    const kv = form(FORM_KV);
    const note = form(FORM_NOTE);
    expect(kv.validate({ key: "welcome", value: "hello" }, [], null)).toEqual({
      spec: { key: "welcome", value: "hello" },
      references: [],
    });
    expect(() =>
      kv.validate({ key: "changed", value: "hello" }, [], { key: "welcome", value: "old" }),
    ).toThrow();
    expect(() => kv.validate({ key: "welcome", value: "hello" }, ["key"], null)).toThrow();
    expect(note.update).toBe(false);
    expect(note.validate({ text: "a note" }, [], null)).toEqual({
      spec: { text: "a note" },
      references: [],
    });
    expect(() => note.validate({ text: "a note" }, ["secret"], null)).toThrow();
    expect(() => note.validate({ text: "" }, [], null)).toThrow();
  });

  test("greeting declares source/note references and requires private signingKey only when signed", () => {
    const greeting = form(FORM_GREETING);
    const normalized = greeting.validate(
      {
        source: { resourceUid: "res_kv" },
        note: { resourceUid: "res_note" },
        signed: true,
        prefix: "Hi ",
      },
      ["signingKey"],
      null,
    );
    expect(normalized.spec).toEqual({
      source: { resourceUid: "res_kv" },
      prefix: "Hi ",
      signed: true,
      note: { resourceUid: "res_note" },
    });
    expect(normalized.references).toEqual([
      { uid: "res_kv", interface: IFACE_KV_READER },
      { uid: "res_note", forms: [FORM_NOTE] },
    ]);
    expect(() =>
      greeting.validate({ source: { resourceUid: "res_kv" }, signed: true }, [], null),
    ).toThrow();
    expect(() =>
      greeting.validate({ source: { resourceUid: "res_kv", extra: true } }, [], null),
    ).toThrow();
    expect(() =>
      greeting.validate({ source: { resourceUid: "res_other" }, signed: true }, ["signingKey"], {
        source: { resourceUid: "res_kv" },
        prefix: "",
        signed: true,
      }),
    ).toThrow();
  });

  test("link-node returns its declared interface reference shape", () => {
    const result = form(FORM_LINK_NODE).validate(
      { label: "child", next: { resourceUid: "res_next" } },
      [],
      null,
    );
    expect(result).toEqual({
      spec: { label: "child", next: { resourceUid: "res_next" } },
      references: [{ uid: "res_next", interface: IFACE_LINK_NODE }],
    });
    expect(() =>
      form(FORM_LINK_NODE).validate(
        { label: "child", next: { resourceUid: "res_next", wrong: 1 } },
        [],
        null,
      ),
    ).toThrow();
  });

  test("target execution is idempotent, resolves greeting output, and keeps private input out of output", async () => {
    let now = Date.UTC(2026, 11, 13);
    const target = probeTarget(() => now);
    const sourceJob = job({
      operationId: "op-kv-1",
      resourceUid: "res_kv",
      generation: 1,
      form: FORM_KV,
      action: "create",
      spec: { key: "welcome", value: "world" },
    });
    const sourceReceipt = await target.execute(sourceJob, {});
    expect(await target.execute(sourceJob, {})).toEqual(sourceReceipt);
    if (sourceReceipt.status !== "succeeded") throw new Error("KV fixture did not execute");
    expect(sourceReceipt.observation.observed).toEqual({ value: "world" });

    const greetingJob = job({
      operationId: "op-greeting-1",
      resourceUid: "res_greeting",
      generation: 1,
      form: FORM_GREETING,
      action: "create",
      spec: { source: { resourceUid: "res_kv" }, prefix: "Hi ", signed: true },
    });
    const greetingReceipt = await target.execute(greetingJob, {
      signingKey: "private-test-secret",
    });
    if (greetingReceipt.status !== "succeeded") throw new Error("Greeting fixture did not execute");
    expect(greetingReceipt.observation.output).toMatchObject({ text: "Hi world" });
    expect(greetingReceipt.observation.output.signature).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(greetingReceipt)).not.toContain("private-test-secret");
    const resource = { uid: "res_greeting" } as Parameters<typeof target.observe>[1];
    expect(greetingReceipt.observation.observedAt).toBe(new Date(now).toISOString());
    now += 1000;
    // Replay returns the immutable receipt. A fresh observation carries
    // the same state and output but is timestamped at read time.
    expect(await target.reconcile(greetingJob)).toEqual(greetingReceipt);
    expect(await target.execute(greetingJob, {})).toEqual(greetingReceipt);
    expect(await target.observe("probe-test", resource)).toEqual({
      ...greetingReceipt.observation,
      observedAt: new Date(now).toISOString(),
    });
  });

  test("unstarted reconciliation fences the operation against later execution", async () => {
    const target = probeTarget();
    const unstarted = job({
      operationId: "op-never-started",
      resourceUid: "res_fenced",
      generation: 1,
      form: FORM_KV,
      action: "create",
      spec: { key: "k", value: "v" },
    });
    expect(await target.reconcile(unstarted)).toEqual({
      status: "failed",
      effect: "none",
      fenced: true,
    });
    expect(await target.execute(unstarted, {})).toEqual({
      status: "failed",
      effect: "none",
      fenced: true,
    });
    expect(
      await target.observe("probe-test", {
        uid: "res_fenced",
      } as Parameters<typeof target.observe>[1]),
    ).toMatchObject({
      observed: { exists: false },
      output: {},
    });

    const unreachable = probeTarget(Date.now, { unreachable: () => true });
    await expect(
      unreachable.observe("probe-test", {
        uid: "res_fenced",
      } as Parameters<typeof unreachable.observe>[1]),
    ).rejects.toThrow("Target temporarily unreachable");
  });
});
