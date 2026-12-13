import assert from "node:assert/strict";
import test from "node:test";
import { SqliteAdmission } from "../src/sqlite/admission.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function held(scheduler: SqliteAdmission, organization: string, uid: string) {
  const gate = deferred<string>();
  const promise = scheduler.submit(organization, uid, () => gate.promise);
  return { gate, promise };
}

test("dispatches FIFO per UID with organization then UID round robin", async () => {
  const scheduler = new SqliteAdmission({ database: 8, organization: 8, node: 16 });
  const order: string[] = [];
  const submit = (organization: string, uid: string, label: string) =>
    scheduler.submit(organization, uid, async () => {
      order.push(label);
      return label;
    });

  const results = [
    submit("org-a", "uid-1", "a1"),
    submit("org-a", "uid-1", "a2"),
    submit("org-a", "uid-2", "b1"),
    submit("org-b", "uid-1", "c1"),
    submit("org-a", "uid-1", "a3"),
  ];
  assert.deepEqual(await Promise.all(results), ["a1", "a2", "b1", "c1", "a3"]);
  assert.deepEqual(order, ["a1", "c1", "b1", "a2", "a3"]);
});

test("round-robins UIDs when one UID has a backlog", async () => {
  const scheduler = new SqliteAdmission({ database: 8, organization: 8, node: 16 });
  const order: string[] = [];
  const submit = (uid: string, label: string) =>
    scheduler.submit("org", uid, async () => {
      order.push(label);
      return label;
    });

  const tasks = [
    submit("busy", "busy-1"),
    submit("busy", "busy-2"),
    submit("busy", "busy-3"),
    submit("quiet", "quiet-1"),
    submit("busy", "busy-4"),
    submit("quiet", "quiet-2"),
  ];
  await Promise.all(tasks);
  assert.deepEqual(order, ["busy-1", "quiet-1", "busy-2", "quiet-2", "busy-3", "busy-4"]);
});

test("keeps identical UID keys independent across organizations", async () => {
  const scheduler = new SqliteAdmission({ database: 2, organization: 2, node: 4 });
  const first = held(scheduler, "org-a", "same-uid");
  let secondInvoked = false;
  const second = scheduler.submit("org-b", "same-uid", async () => {
    secondInvoked = true;
    return "second";
  });
  let thirdInvoked = false;
  const third = scheduler.submit("org-a", "other-uid", async () => {
    thirdInvoked = true;
    return "third";
  });

  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(secondInvoked, false);
  assert.equal(thirdInvoked, false);
  first.gate.resolve("first");
  assert.equal(await first.promise, "first");
  assert.equal(await second, "second");
  assert.equal(await third, "third");
});

test("enforces the database limit including active work", async () => {
  const scheduler = new SqliteAdmission({ database: 1, organization: 2, node: 2 });
  const first = held(scheduler, "org", "db");
  let rejectedInvoked = false;
  await assert.rejects(
    scheduler.submit("org", "db", async () => {
      rejectedInvoked = true;
      return "over";
    }),
    { name: "backend_unavailable" },
  );
  assert.equal(rejectedInvoked, false);
  first.gate.resolve("released");
  assert.equal(await first.promise, "released");
  assert.equal(await scheduler.submit("org", "db", async () => "accepted"), "accepted");
});

test("enforces the organization limit including active work", async () => {
  const scheduler = new SqliteAdmission({ database: 1, organization: 1, node: 2 });
  const first = held(scheduler, "org", "db-a");
  await assert.rejects(
    scheduler.submit("org", "db-b", async () => "over"),
    { name: "backend_unavailable" },
  );
  first.gate.resolve("released");
  assert.equal(await first.promise, "released");
  assert.equal(await scheduler.submit("org", "db-b", async () => "accepted"), "accepted");
});

test("enforces the node limit including active work", async () => {
  const scheduler = new SqliteAdmission({ database: 1, organization: 1, node: 1 });
  const first = held(scheduler, "org-a", "db");
  await assert.rejects(
    scheduler.submit("org-b", "db", async () => "over"),
    { name: "backend_unavailable" },
  );
  first.gate.resolve("released");
  assert.equal(await first.promise, "released");
  assert.equal(await scheduler.submit("org-b", "db", async () => "accepted"), "accepted");
});

test("releases capacity after synchronous throws and asynchronous rejection", async () => {
  const scheduler = new SqliteAdmission({ database: 1, organization: 1, node: 1 });
  const syncError = new Error("sync");
  await assert.rejects(
    scheduler.submit("org", "db", () => {
      throw syncError;
    }),
    syncError,
  );
  await assert.rejects(
    scheduler.submit("org", "db", async () => Promise.reject(new Error("async"))),
    { message: "async" },
  );
  assert.equal(await scheduler.submit("org", "db", async () => "slot released"), "slot released");
});

test("does not invoke in the submit turn and isolates and unsubscribes observers", async () => {
  const scheduler = new SqliteAdmission({ database: 3, organization: 3, node: 3 });
  const timings: Array<{ organization: string; uid: string; waitMs: number; runMs: number }> = [];
  scheduler.observe(() => {
    throw new Error("observer failure");
  });
  const unsubscribe = scheduler.observe((timing) => timings.push(timing));
  let invoked = false;
  const failure = new Error("task failure");
  const rejected = scheduler.submit("org", "db", () => {
    invoked = true;
    return Promise.reject(failure);
  });
  assert.equal(invoked, false);
  await assert.rejects(rejected, failure);
  assert.equal(invoked, true);
  assert.equal(timings.length, 1);
  assert.equal(timings[0]?.organization, "org");
  assert.equal(timings[0]?.uid, "db");
  assert.ok((timings[0]?.waitMs ?? -1) >= 0);
  assert.ok((timings[0]?.runMs ?? -1) >= 0);

  unsubscribe();
  assert.equal(await scheduler.submit("org", "db", async () => "ok"), "ok");
  assert.equal(timings.length, 1);
});
