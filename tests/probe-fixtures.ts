import { canonical, type Document } from "../src/core/json.ts";
import type { Form, Job, Observation, Reference, Target } from "../src/core/model.ts";
import { invalidSpec } from "../src/core/problem.ts";

const FORM_KV = "https://forms.publisher.example/key-value-entry/1.0.0";
const FORM_NOTE = "https://forms.publisher.example/immutable-note/1.0.0";
const FORM_GREETING = "https://forms.publisher.example/rendered-greeting/1.0.0";
const FORM_LINK_NODE = "https://forms.publisher.example/link-node/1.0.0";
const IFACE_KV_READER = "https://interfaces.publisher.example/kv-entry-reader/1.0.0";
const IFACE_LINK_NODE = "https://interfaces.publisher.example/link-node/1.0.0";

function object(value: unknown): value is Document {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function exactKeys(value: Document, allowed: readonly string[]) {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function reference(value: unknown): value is { resourceUid: string } {
  return object(value) && Object.keys(value).length === 1 && typeof value.resourceUid === "string";
}

function immutable(prior: Document | null, field: string, value: unknown) {
  if (prior && canonical(prior[field]) !== canonical(value)) invalidSpec();
}

const kvForm: Form = {
  form: FORM_KV,
  update: true,
  privateInputs: false,
  interfaces: [IFACE_KV_READER],
  listed: true,
  validate(spec, privateNames, prior) {
    if (
      !exactKeys(spec, ["key", "value"]) ||
      typeof spec.key !== "string" ||
      spec.key.length < 1 ||
      spec.key.length > 128 ||
      typeof spec.value !== "string" ||
      spec.value.length > 4096 ||
      privateNames.length > 0
    )
      invalidSpec();
    immutable(prior, "key", spec.key);
    return { spec: { key: spec.key, value: spec.value }, references: [] };
  },
};

const noteForm: Form = {
  form: FORM_NOTE,
  update: false,
  privateInputs: false,
  interfaces: [],
  listed: true,
  validate(spec, privateNames) {
    if (
      !exactKeys(spec, ["text"]) ||
      typeof spec.text !== "string" ||
      spec.text.length < 1 ||
      spec.text.length > 256 ||
      privateNames.length > 0
    )
      invalidSpec();
    return { spec: { text: spec.text }, references: [] };
  },
};

const greetingForm: Form = {
  form: FORM_GREETING,
  update: true,
  privateInputs: true,
  interfaces: [],
  listed: true,
  validate(spec, privateNames, prior) {
    if (
      !exactKeys(spec, ["source", "note", "prefix", "signed"]) ||
      !reference(spec.source) ||
      (spec.note !== undefined && !reference(spec.note)) ||
      (spec.prefix !== undefined &&
        (typeof spec.prefix !== "string" || spec.prefix.length > 128)) ||
      (spec.signed !== undefined && typeof spec.signed !== "boolean")
    )
      invalidSpec();
    const prefix = spec.prefix ?? "";
    const signed = spec.signed ?? false;
    if (
      privateNames.some((name) => name !== "signingKey") ||
      (signed && !privateNames.includes("signingKey")) ||
      (!signed && privateNames.length > 0)
    )
      invalidSpec();
    immutable(prior, "source", spec.source);
    immutable(prior, "signed", signed);
    const normalized: Document = { source: spec.source, prefix, signed };
    const references: Reference[] = [{ uid: spec.source.resourceUid, interface: IFACE_KV_READER }];
    if (spec.note !== undefined) {
      normalized.note = spec.note;
      references.push({ uid: spec.note.resourceUid, forms: [FORM_NOTE] });
    }
    return { spec: normalized, references };
  },
};

const linkForm: Form = {
  form: FORM_LINK_NODE,
  update: true,
  privateInputs: false,
  interfaces: [IFACE_LINK_NODE],
  listed: true,
  validate(spec, privateNames) {
    if (
      !exactKeys(spec, ["label", "next"]) ||
      typeof spec.label !== "string" ||
      spec.label.length < 1 ||
      spec.label.length > 64 ||
      (spec.next !== undefined && !reference(spec.next)) ||
      privateNames.length > 0
    )
      invalidSpec();
    const normalized: Document = { label: spec.label };
    const references: Reference[] = [];
    if (spec.next !== undefined) {
      normalized.next = spec.next;
      references.push({ uid: spec.next.resourceUid, interface: IFACE_LINK_NODE });
    }
    return { spec: normalized, references };
  },
};

/** Disposable public-probe Forms; these are not released or production Forms. */
export const probeForms: Form[] = [kvForm, noteForm, greetingForm, linkForm];

type Entity = {
  form: string;
  generation: number;
  spec: Document;
  output: Document;
  observed: Document;
};
type StoredReceipt = Extract<
  Awaited<ReturnType<Target["execute"]>>,
  { status: "succeeded" | "failed" }
>;

function failedReceipt(): StoredReceipt {
  return { status: "failed", effect: "none", fenced: true };
}

async function sign(text: string, key: string): Promise<string> {
  const cryptoKey = await globalThis.crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = new Uint8Array(
    await globalThis.crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(text)),
  );
  return Array.from(signature, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Creates isolated, disposable in-memory target state for one test/Host. */
export function probeTarget(
  now: () => number = Date.now,
  options: { unreachable?: () => boolean } = {},
): Target {
  function observation(observed: Document, output: Document): Observation {
    return { observed, output, observedAt: new Date(now()).toISOString() };
  }
  const entities = new Map<string, Entity>();
  const generationByUid = new Map<string, number>();
  const receipts = new Map<string, StoredReceipt>();
  const fenced = new Set<string>();
  const fenceAndFail = (job: Job): StoredReceipt => {
    fenced.add(job.operationId);
    const generation = generationByUid.get(job.resourceUid) ?? 0;
    generationByUid.set(job.resourceUid, Math.max(generation, job.generation));
    const failed = failedReceipt();
    receipts.set(job.operationId, failed);
    return failed;
  };

  async function execute(job: Job, inputs: Record<string, string>): Promise<StoredReceipt> {
    const priorReceipt = receipts.get(job.operationId);
    if (priorReceipt) return priorReceipt;
    if (fenced.has(job.operationId)) return failedReceipt();
    const priorGeneration = generationByUid.get(job.resourceUid) ?? 0;
    if (job.generation <= priorGeneration) {
      return fenceAndFail(job);
    }

    let receipt: StoredReceipt;
    if (job.action === "delete") {
      entities.delete(job.resourceUid);
      generationByUid.set(job.resourceUid, job.generation);
      receipt = { status: "succeeded", observation: observation({}, {}) };
    } else {
      let output: Document;
      let observed: Document;
      switch (job.form) {
        case FORM_KV:
          output = { key: job.spec.key, value: job.spec.value };
          observed = { value: job.spec.value };
          break;
        case FORM_NOTE:
          output = { text: job.spec.text };
          observed = { text: job.spec.text };
          break;
        case FORM_GREETING: {
          const sourceRef = job.spec.source;
          if (!reference(sourceRef)) return fenceAndFail(job);
          const source = entities.get(sourceRef.resourceUid);
          if (!source || source.form !== FORM_KV || typeof source.spec.value !== "string")
            return fenceAndFail(job);
          let noteText = "";
          const noteRef = job.spec.note;
          if (noteRef !== undefined) {
            if (!reference(noteRef)) return fenceAndFail(job);
            const note = entities.get(noteRef.resourceUid);
            if (!note || note.form !== FORM_NOTE || typeof note.spec.text !== "string")
              return fenceAndFail(job);
            noteText = note.spec.text;
          }
          const text = `${typeof job.spec.prefix === "string" ? job.spec.prefix : ""}${source.spec.value}${noteText ? ` ${noteText}` : ""}`;
          output = { text };
          if (job.spec.signed === true) {
            if (typeof inputs.signingKey !== "string") return fenceAndFail(job);
            output.signature = await sign(text, inputs.signingKey);
          }
          observed = { text };
          break;
        }
        case FORM_LINK_NODE:
          output = { label: job.spec.label };
          observed = { label: job.spec.label };
          break;
        default:
          return fenceAndFail(job);
      }
      const savedOutput = structuredClone(output);
      const savedObserved = structuredClone(observed);
      entities.set(job.resourceUid, {
        form: job.form,
        generation: job.generation,
        spec: structuredClone(job.spec),
        output: savedOutput,
        observed: savedObserved,
      });
      generationByUid.set(job.resourceUid, job.generation);
      receipt = { status: "succeeded", observation: observation(savedObserved, savedOutput) };
    }
    receipts.set(job.operationId, receipt);
    return receipt;
  }

  return {
    execute,
    async reconcile(job) {
      const priorReceipt = receipts.get(job.operationId);
      if (priorReceipt) return priorReceipt;
      return fenceAndFail(job);
    },
    async observe(_organization, resource) {
      if (options.unreachable?.()) throw new Error("Target temporarily unreachable");
      const entity = entities.get(resource.uid);
      if (!entity) return observation({ exists: false }, {});
      return observation(structuredClone(entity.observed), structuredClone(entity.output));
    },
  };
}
