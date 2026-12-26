import { expect, test } from "bun:test";
import { Host } from "../src/core/host.ts";
import { HostKeys } from "../src/core/keys.ts";
import { get, put } from "../src/storage/transaction.ts";
import { memoryStore } from "./memory.ts";
import { probeForms, probeTarget } from "./probe-fixtures.ts";

test("accepted management grant is private and rechecked before external dispatch", async () => {
  const store = memoryStore();
  const keys = await HostKeys.fromBytes(new Uint8Array(32).fill(71), new Uint8Array(32).fill(72));
  const principal = {
    organization: "org-grant",
    actor: "tsub_grant",
    sessionId: "hgr_0123456789abcdef0123456789abcdef_v1",
  };
  await store.transact(principal.organization, function* () {
    yield* put("test-grants", principal.actor, { write: true, billing: false });
  });
  let allowed = true;
  let executed = 0;
  const target = probeTarget();
  const host = new Host({
    store,
    keys,
    forms: probeForms,
    capacity: 5,
    authorize: function* (current) {
      const grant = yield* get<{ write: boolean; billing: boolean }>("test-grants", current.actor);
      if (!grant) throw new Error("Missing fixture authorization");
      return grant;
    },
    authorizeDispatchCredential: async (org, actor, credentialId) =>
      allowed &&
      org === principal.organization &&
      actor === principal.actor &&
      credentialId === principal.sessionId,
  });
  const guardedTarget = {
    ...target,
    execute: async (...args: Parameters<typeof target.execute>) => {
      executed++;
      return target.execute(...args);
    },
  };
  const first = await host.mutate(principal, "grant-test-create-00000001", {
    action: "create",
    body: { form: probeForms[1]!.form, name: "first", spec: { text: "first" } },
  });
  expect(first.status).toBe(202);
  if (first.status !== 202) throw new Error("Expected accepted operation");
  const pending = await store.transact(principal.organization, () =>
    get<{ managementCredentialId: string; managementActor: string }>("outbox", first.body.id),
  );
  expect(pending).toMatchObject({
    managementCredentialId: principal.sessionId,
    managementActor: principal.actor,
  });
  expect(JSON.stringify(first)).not.toContain(principal.sessionId);
  allowed = false;
  await host.dispatch(principal.organization, first.body.id, guardedTarget);
  expect(executed).toBe(0);
  expect((await host.operation(principal, first.body.id)).status).toBe("failed");
  allowed = true;
  const second = await host.mutate(principal, "grant-test-create-00000002", {
    action: "create",
    body: { form: probeForms[1]!.form, name: "second", spec: { text: "second" } },
  });
  expect(second.status).toBe(202);
  if (second.status !== 202) throw new Error("Expected accepted operation");
  await host.dispatch(principal.organization, second.body.id, guardedTarget);
  expect(executed).toBe(1);
  expect((await host.operation(principal, second.body.id)).status).toBe("succeeded");
});
