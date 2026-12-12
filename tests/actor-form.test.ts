import assert from "node:assert/strict";
import test from "node:test";
import {
  ACTOR_NAMESPACE_FORM,
  actorBindingReference,
  actorNamespaceForm,
  validateActorNamespaceSpec,
  validActorClassName,
} from "../src/edge/actor-form.ts";

const spec = { worker: { resourceUid: "worker-a" }, className: "Counter" };
test("Actor Form validates closed immutable spec and exact reference", () => {
  const value = validateActorNamespaceSpec(spec, [], null);
  assert.deepEqual(value.spec, spec);
  assert.deepEqual(value.references[0]?.forms, [
    "https://edge.forms.takoform.com/forms/ModuleWorker/1.0.0/",
  ]);
  assert.equal(actorNamespaceForm.form, ACTOR_NAMESPACE_FORM);
  assert.equal(actorNamespaceForm.listed, false);
  assert.deepEqual(actorBindingReference("namespace-a").forms, [ACTOR_NAMESPACE_FORM]);
  for (const bad of [
    { ...spec, extra: 1 },
    { ...spec, worker: { resourceUid: "worker-a", name: "x" } },
    { ...spec, className: "default" },
    { ...spec, className: "bad-name" },
  ])
    assert.throws(() => validateActorNamespaceSpec(bad, [], null), { code: "invalid-spec" });
  assert.throws(() => validateActorNamespaceSpec(spec, ["secret"], null), { code: "invalid-spec" });
  assert.throws(() => validateActorNamespaceSpec(spec, [], { ...spec, className: "Other" }), {
    code: "invalid-spec",
  });
  assert.equal(validActorClassName("Counter_1"), true);
  assert.equal(validActorClassName("__proto__"), false);
});
