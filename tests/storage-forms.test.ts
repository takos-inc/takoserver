import { describe, expect, test } from "bun:test";
import type { Form } from "../src/core/model.ts";
import { Problem } from "../src/core/problem.ts";
import {
  EDGE_KV_NAMESPACE_FORM,
  OBJECT_BUCKET_FORM,
  edgeKvBindingReference,
  edgeKvNamespaceObservation,
  objectBucketBindingReference,
  objectBucketObservation,
  storageForms,
  validEdgeKvNamespaceObservation,
  validObjectBucketObservation,
} from "../src/edge/storage-forms.ts";

const form = (url: string): Form => {
  const found = storageForms.find((candidate) => candidate.form === url);
  if (!found) throw new Error(`Missing Form ${url}`);
  return found;
};

describe("hidden storage Forms", () => {
  test("exports exact v1 identities while keeping both Forms hidden", () => {
    expect(storageForms.map((item) => item.form)).toEqual([
      EDGE_KV_NAMESPACE_FORM,
      OBJECT_BUCKET_FORM,
    ]);
    expect(
      storageForms.every(
        (item) => !item.listed && !item.privateInputs && item.interfaces.length === 0,
      ),
    ).toBe(true);
  });

  test.each([EDGE_KV_NAMESPACE_FORM, OBJECT_BUCKET_FORM])(
    "%s accepts only an empty immutable public spec",
    (url) => {
      expect(form(url).validate({}, [], null)).toEqual({ spec: {}, references: [] });
      expect(form(url).validate({}, [], {})).toEqual({ spec: {}, references: [] });
      expect(() => form(url).validate({ extra: true }, [], null)).toThrow(Problem);
      expect(() => form(url).validate({}, ["secret"], null)).toThrow(Problem);
      expect(() => form(url).validate({}, [], { extra: true })).toThrow(Problem);
    },
  );

  test("constructs and validates exact EdgeKVNamespace observation and output", () => {
    const observation = edgeKvNamespaceObservation(true);
    expect(observation).toEqual({
      observed: {
        namespaceExists: true,
        maxKeyBytes: 467,
        maxValueBytes: 26_214_400,
        maxMetadataBytes: 1024,
        consistency: "eventual",
      },
      output: {},
    });
    expect(validEdgeKvNamespaceObservation(observation.observed, observation.output)).toBe(true);
    expect(
      validEdgeKvNamespaceObservation(
        { ...observation.observed, maxKeyBytes: 468 },
        observation.output,
      ),
    ).toBe(false);
    expect(
      validEdgeKvNamespaceObservation(
        { ...observation.observed, extension: true },
        observation.output,
      ),
    ).toBe(false);
    expect(validEdgeKvNamespaceObservation(observation.observed, { private: "output" })).toBe(
      false,
    );
    expect(
      validEdgeKvNamespaceObservation(
        { ...observation.observed, namespaceExists: "false" },
        observation.output,
      ),
    ).toBe(false);
  });

  test("constructs and validates exact ObjectBucket observation and output", () => {
    const observation = objectBucketObservation(false);
    expect(observation).toEqual({
      observed: {
        bucketExists: false,
        maxKeyBytes: 979,
        maxObjectBytes: 5_368_709_120,
        maxSinglePutBytes: 314_572_800,
        maxMultipartParts: 10_000,
        consistency: "strong-read-after-write",
      },
      output: {},
    });
    expect(validObjectBucketObservation(observation.observed, observation.output)).toBe(true);
    expect(
      validObjectBucketObservation(
        { ...observation.observed, maxObjectBytes: 5_368_709_119 },
        observation.output,
      ),
    ).toBe(false);
    expect(
      validObjectBucketObservation(
        { ...observation.observed, extension: true },
        observation.output,
      ),
    ).toBe(false);
    expect(validObjectBucketObservation(observation.observed, { object: "data" })).toBe(false);
    expect(
      validObjectBucketObservation(
        { ...observation.observed, bucketExists: 0 },
        observation.output,
      ),
    ).toBe(false);
  });

  test("binding helpers retain the exact Form URL and reject malformed UIDs", () => {
    expect(edgeKvBindingReference("kv-1")).toEqual({
      uid: "kv-1",
      forms: [EDGE_KV_NAMESPACE_FORM],
    });
    expect(objectBucketBindingReference("bucket-1")).toEqual({
      uid: "bucket-1",
      forms: [OBJECT_BUCKET_FORM],
    });
    expect(() => edgeKvBindingReference("../kv")).toThrow(Problem);
    expect(() => objectBucketBindingReference("")).toThrow(Problem);
  });
});
