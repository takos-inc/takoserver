import assert from "node:assert/strict";
import test from "node:test";
import { createActorNamespaceBinding } from "../src/edge/actor-binding.ts";

test("Actor binding IDs are stable, scoped, and disjoint from unique IDs", async () => {
  const calls: string[] = [];
  const create = (namespaceUid: string) =>
    createActorNamespaceBinding({
      namespaceUid,
      dispatch: async (id, request) => {
        calls.push(`${id}:${request.url}`);
        return new Response("ok");
      },
    });
  const a = create("one"),
    b = create("two");
  const id = a.idFromName("astral 🐙");
  assert.equal(id, a.idFromName("astral 🐙"));
  assert.notEqual(id, b.idFromName("astral 🐙"));
  assert.notEqual(id, a.newUniqueId());
  assert.equal(calls.length, 0);
  assert.equal(await (await a.get(id).fetch("https://example.test/path")).text(), "ok");
  assert.deepEqual(calls, [`${id}:https://example.test/path`]);
  for (const name of ["", "a".repeat(2049), "\ud800"]) {
    assert.throws(() => a.idFromName(name), { name: "invalid_name" });
  }
  await assert.rejects(a.get(id).fetch("/relative"), TypeError);
});
