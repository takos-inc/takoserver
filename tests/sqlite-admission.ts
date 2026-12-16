import assert from "node:assert/strict";
import test from "node:test";
import { performance } from "node:perf_hooks";
import { SqliteAdmission } from "../src/sqlite/admission.ts";
import { SqliteInputBudget } from "../src/sqlite/input-budget.ts";
import { captureTransaction } from "../src/sqlite/input.ts";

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
  const scheduler = new SqliteAdmission({ database: 1, organization: 2, node: 4 });
  const first = held(scheduler, "org-a", "same-uid");
  // Same (org-a, same-uid) hits its own database limit (1), while (org-b, same-uid) and
  // (org-a, other-uid) remain completely independent and run without waiting for first.
  await assert.rejects(
    scheduler.submit("org-a", "same-uid", async () => "blocked"),
    { name: "backend_unavailable" },
  );
  const second = scheduler.submit("org-b", "same-uid", async () => "second");
  const third = scheduler.submit("org-a", "other-uid", async () => "third");

  assert.equal(await second, "second");
  assert.equal(await third, "third");
  first.gate.resolve("first");
  assert.equal(await first.promise, "first");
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

test("per-database queues do not serialize unrelated orgs or DBs while keeping per-DB FIFO exclusivity", async () => {
  const scheduler = new SqliteAdmission({ database: 4, organization: 8, node: 16 });
  const heldDb = held(scheduler, "org-a", "db-1");
  let sameDbSecondStarted = false;
  const sameDbSecond = scheduler.submit("org-a", "db-1", async () => {
    sameDbSecondStarted = true;
    return "same-db-second";
  });
  const otherOrg = scheduler.submit("org-b", "db-1", async () => "other-org-ok");
  const otherDbSameOrg = scheduler.submit("org-a", "db-2", async () => "other-db-ok");

  // Unrelated org and unrelated DB must complete even while (org-a, db-1) is still held!
  assert.deepEqual(await Promise.all([otherOrg, otherDbSameOrg]), ["other-org-ok", "other-db-ok"]);
  // The second task on (org-a, db-1) must remain strictly serialized behind the held first task.
  assert.equal(sameDbSecondStarted, false);

  heldDb.gate.resolve("first-done");
  assert.equal(await heldDb.promise, "first-done");
  assert.equal(await sameDbSecond, "same-db-second");
  assert.equal(sameDbSecondStarted, true);
});

test("invalid queue limits are rejected before any work is admitted", async () => {
  const scheduler = new SqliteAdmission({ database: 1, organization: 1, node: 1 });
  for (const value of [0, -1, 1.5, NaN, Infinity, 2_147_483_648]) {
    assert.throws(() => scheduler.submit("o", "d", async () => "invalid", value), RangeError);
  }
  assert.equal(await scheduler.submit("o", "d", async () => "ok", 2_147_483_647), "ok");
});

function queueClock(t: import("node:test").TestContext) {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  return (elapsed: number, timerStep = elapsed) => {
    now += elapsed;
    t.mock.timers.tick(timerStep);
  };
}

test("expiry releases a queued slot without interrupting active work or losing FIFO", async (t) => {
  const advance = queueClock(t);
  const scheduler = new SqliteAdmission({ database: 3, organization: 3, node: 3 });
  const gate = deferred<string>();
  const started = deferred<void>();
  const order: string[] = [];
  const selected: string[] = [];
  scheduler.observe((t) => selected.push(t.uid));
  const active = scheduler.submit(
    "a",
    "hot",
    () => {
      started.resolve();
      order.push("active");
      return gate.promise;
    },
    2,
  );
  await started.promise;
  const late = scheduler.submit("a", "hot", async () => order.push("late"), 5);
  const next = scheduler.submit("a", "hot", async () => order.push("next"));
  const refused = assert.rejects(late, { name: "backend_unavailable" });
  advance(3, 5); // Early timer. The actual wait is still below the limit.
  await assert.rejects(
    scheduler.submit("b", "free", async () => false),
    { name: "backend_unavailable" },
  );
  advance(2);
  await refused;
  assert.deepEqual(selected, []);
  assert.equal(await scheduler.submit("b", "free", async () => true), true);
  const last = scheduler.submit("a", "hot", async () => order.push("last"));
  assert.deepEqual(order, ["active"]);
  gate.resolve("completed");
  assert.equal(await active, "completed");
  await Promise.all([next, last]);
  assert.deepEqual(order, ["active", "next", "last"]);
  assert.deepEqual(selected, ["free", "hot", "hot", "hot"]);
});

test("expiry removes a waiting UID and organization before their first turn", async (t) => {
  const advance = queueClock(t);
  const scheduler = new SqliteAdmission({ database: 2, organization: 2, node: 3 });
  const order: string[] = [];
  const run = (org: string, uid: string, wait?: number) =>
    scheduler.submit(org, uid, async () => order.push(org + uid), wait);
  const expired = Promise.all([
    assert.rejects(run("a", "one", 7), { name: "backend_unavailable" }),
    assert.rejects(run("b", "one", 7), { name: "backend_unavailable" }),
  ]);
  const keep = run("b", "two");
  advance(7);
  await expired;
  await Promise.all([keep, run("a", "one"), run("b", "one")]);
  assert.deepEqual(order, ["btwo", "aone", "bone"]);
});

test("dispatch enforces the exact queue boundary when timer delivery is late", async (t) => {
  const advance = queueClock(t);
  const scheduler = new SqliteAdmission({ database: 2, organization: 2, node: 2 });
  const calls: string[] = [];
  const late = assert.rejects(
    scheduler.submit("a", "db", async () => calls.push("late"), 10),
    { name: "backend_unavailable" },
  );
  const onTime = scheduler.submit("a", "db", async () => calls.push("valid"), 11);
  advance(10, 0);
  await Promise.all([late, onTime]);
  advance(10);
  assert.deepEqual(calls, ["valid"]);
  assert.equal(await scheduler.submit("a", "db", async () => true), true);
});

test("input capacity uses exact normalized UTF-8 bytes across all values and statements", async () => {
  const rows = captureTransaction([
    {
      sql: "SELECT '魚', ? AS txt, ? AS bin",
      params: ['a"\\\n\u0000🦑', { encoding: "base64", data: "AP8=" }],
    },
    { sql: "SELECT ?, ?, ?, ?", params: [null, -0, 1e-7, -123.25] },
    { sql: "SELECT 1" },
  ]);
  const bytes = Buffer.byteLength(JSON.stringify(rows));
  const budget = new SqliteInputBudget({ database: bytes, organization: bytes, node: bytes });
  const pending = () => budget.pending("one", "db");
  let reached = 0;
  await budget.run("one", "db", rows, async () => {
    assert.deepEqual(pending(), { node: bytes, organization: bytes, database: bytes });
    reached++;
  });
  assert.equal(pending().node, 0);
  const small = new SqliteInputBudget({ database: bytes - 1, organization: bytes, node: bytes });
  await assert.rejects(
    small.run("one", "db", rows, async () => reached++),
    { name: "backend_unavailable" },
  );
  assert.equal(reached, 1);
  assert.equal(small.pending("one", "db").node, 0);
});

test("byte budgets count active and queued calls by tenant and UID and release in any order", async () => {
  const input = captureTransaction([{ sql: "SELECT 1" }]);
  const bytes = Buffer.byteLength(JSON.stringify(input));
  const capacity = { database: bytes * 2, organization: bytes * 3, node: bytes * 4 };
  const budget = new SqliteInputBudget(capacity);
  capacity.database = bytes * 4; // The original limits were captured at construction.
  const hold = (org: string, uid: string) => {
    const gate = deferred<number>();
    const task = budget.run(org, uid, input, () => gate.promise);
    return async () => {
      gate.resolve(1);
      assert.equal(await task, 1);
    };
  };
  const reject = (org: string, uid: string) =>
    assert.rejects(
      budget.run(org, uid, input, async () => assert.fail("over-budget task started")),
      { name: "backend_unavailable" },
    );
  const first = hold("a", "shared"),
    second = hold("a", "shared");
  await reject("a", "shared");
  const third = hold("a", "other");
  await reject("a", "new");
  const fourth = hold("b", "shared");
  await reject("c", "new");
  assert.deepEqual(budget.pending("b", "shared"), {
    node: 4 * bytes,
    organization: bytes,
    database: bytes,
  });
  await second();
  const replacement = hold("c", "new");
  await third();
  await first();
  assert.deepEqual(budget.pending("a", "shared"), {
    node: 2 * bytes,
    organization: 0,
    database: 0,
  });
  await Promise.all([replacement(), fourth()]);
  assert.deepEqual(budget.pending("b", "shared"), { node: 0, organization: 0, database: 0 });
});

test("invalid byte policies fail and all enqueue failures release their capacity", async () => {
  const limits = { database: 100, organization: 200, node: 300 };
  for (const patch of [
    { database: 0 },
    { database: 300 },
    { organization: 301 },
    { node: 1.5 },
    { database: -1 },
    { node: Infinity },
    { node: Number.MAX_SAFE_INTEGER + 1 },
  ])
    assert.throws(() => new SqliteInputBudget({ ...limits, ...patch }), RangeError);
  const budget = new SqliteInputBudget(limits);
  const request = captureTransaction([{ sql: "SELECT 1" }]);
  const scheduler = new SqliteAdmission({ database: 1, organization: 1, node: 1 });
  const first = held(scheduler, "org", "db");
  await assert.rejects(
    budget.run("org", "db", request, () => scheduler.submit("org", "db", async () => 2)),
    { name: "backend_unavailable" },
  );
  assert.equal(budget.pending("org", "db").node, 0);
  first.gate.resolve("done");
  await first.promise;
  for (const mode of ["synchronous", "asynchronous"]) {
    const failure = new Error(mode);
    const fail = () => {
      if (mode === "synchronous") throw failure;
      return Promise.reject(failure);
    };
    await assert.rejects(budget.run("org", "db", request, fail), (error) => error === failure);
    assert.deepEqual(budget.pending("org", "db"), { node: 0, organization: 0, database: 0 });
  }
});
