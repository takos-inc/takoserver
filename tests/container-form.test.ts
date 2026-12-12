import { expect, test } from "bun:test";
import {
  CONTAINER_FORM,
  containerBindingReference,
  containerForm,
  normalizeContainerSpec,
  validContainerObservation,
  validContainerPrivateNames,
  validateContainerPrivateValues,
} from "../src/edge/container-form.ts";

const image = `registry.example.test/team/app@sha256:${"a".repeat(64)}`;
const base = { image, httpPort: 8080, healthPath: "/health", workloadRevision: "r1" };

test("Container form stays hidden and uses the frozen identity", () => {
  expect(containerForm.form).toBe(CONTAINER_FORM);
  expect(containerForm.listed).toBe(false);
  expect(containerForm.interfaces).toEqual([]);
  expect(containerForm.update).toBe(true);
  expect(containerBindingReference("container_1")).toMatchObject({
    uid: "container_1",
    forms: [CONTAINER_FORM],
  });
});

test("Container spec is closed, normalized and enforces image/path/environment syntax", () => {
  expect(normalizeContainerSpec(base)).toEqual({
    ...base,
    environment: {},
    requiredSensitiveVars: [],
    outboundInternet: false,
  });
  for (const bad of [
    { ...base, extra: true },
    { ...base, image: "docker.io/app:latest" },
    { ...base, image: image.toUpperCase() },
    { ...base, image: image.replace("registry.example.test", "registry") },
    { ...base, image: image.replace("/team/app", "/Team/app") },
    { ...base, healthPath: "/a/%2f" },
    { ...base, healthPath: "/a/%2e%2e" },
    { ...base, healthPath: "/a//b" },
    { ...base, healthPath: "/a?x=1" },
    { ...base, httpPort: 0 },
    { ...base, outboundInternet: "true" },
    { ...base, environment: { TAKOFORM_X: "x" } },
    { ...base, environment: { VALUE: "a\0b" } },
    { ...base, requiredSensitiveVars: ["S", "S"] },
    { ...base, environment: { S: "x" }, requiredSensitiveVars: ["S"] },
  ])
    expect(() => normalizeContainerSpec(bad)).toThrow();
  expect(
    normalizeContainerSpec({ ...base, healthPath: "/%E3%81%82", requiredSensitiveVars: ["Z", "A"] })
      .requiredSensitiveVars,
  ).toEqual(["A", "Z"]);
});

test("private names distinguish omitted subset retention from explicit replacement", () => {
  const old = normalizeContainerSpec({ ...base, requiredSensitiveVars: ["A", "B"] });
  const next = normalizeContainerSpec({ ...base, requiredSensitiveVars: ["A"] });
  expect(validContainerPrivateNames(next, ["A", "B"], old, false)).toBe(true);
  expect(validContainerPrivateNames(next, ["A", "B"], old, true)).toBe(false);
  expect(validContainerPrivateNames(next, ["A"], old, true)).toBe(true);
  expect(validContainerPrivateNames(next, ["A", "C"], old, false)).toBe(false);
  expect(containerForm.validate(next, ["A", "B"], old, false).retainedPrivateNames).toEqual(["A"]);
  expect(() => containerForm.validate(next, ["A", "B"], old, true)).toThrow();
  expect(() => validateContainerPrivateValues(next, { A: "" })).toThrow();
  expect(() => validateContainerPrivateValues(next, { A: "x\0y" })).toThrow();
  expect(() => validateContainerPrivateValues(next, { A: "🙂".repeat(16_385) })).toThrow();
  expect(() => validateContainerPrivateValues(next, { A: "a".repeat(65_537) })).toThrow();
});

test("observed and output shapes are closed", () => {
  const digest = `sha256:${"b".repeat(64)}`;
  expect(validContainerObservation({ ready: false }, {})).toBe(true);
  expect(
    validContainerObservation({ ready: true, servingGeneration: 2, imageDigest: digest }, {}),
  ).toBe(true);
  for (const observed of [
    {},
    { ready: true, servingGeneration: 2 },
    { ready: true, imageDigest: digest },
    { ready: true, servingGeneration: 0, imageDigest: digest },
    { ready: true, servingGeneration: 1, imageDigest: digest, nativePort: 8080 },
  ])
    expect(validContainerObservation(observed, {})).toBe(false);
  expect(validContainerObservation({ ready: false }, { endpoint: "x" })).toBe(false);
});
