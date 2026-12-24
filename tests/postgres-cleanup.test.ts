import { expect, test } from "bun:test";
import { releasePostgresFixture } from "../scripts/postgres-cleanup.ts";

const fixture = {
  name: "takoserver-next-test-sample",
  owner: "fixture-run",
  launchUncertain: false,
};
const id = "4".repeat(64);
function simulate(observations: string[], removeError?: Error) {
  const removed: string[][] = [];
  const delays: number[] = [];
  const command = (args: string[]) => {
    if (args[0] === "rm") {
      removed.push(args);
      if (removeError) throw removeError;
      return id;
    }
    expect(args).toEqual([
      "ps",
      "-aq",
      "--no-trunc",
      "--filter",
      `name=^/${fixture.name}$`,
      "--filter",
      `label=org.takoserver.test=${fixture.owner}`,
    ]);
    const next = observations.shift();
    if (next === undefined) throw new Error("Unexpected Docker lookup");
    return next;
  };
  const run = (launchUncertain = false) =>
    releasePostgresFixture({ ...fixture, launchUncertain }, command, async (ms) => {
      delays.push(ms);
    });
  return { removed, delays, run };
}

test("a launch timeout rechecks the daemon and removes a delayed owned container", async () => {
  const t = simulate(["", "", id, ""]);
  await t.run(true);
  expect(t.delays).toEqual([250, 750]);
  expect(t.removed).toEqual([["rm", "--force", "--volumes", id]]);
});

test("ordinary cleanup has no polling delay and checks removal", async () => {
  const absent = simulate([""]);
  await absent.run();
  expect(absent.delays).toEqual([]);
  expect(absent.removed).toEqual([]);
  const live = simulate([id, ""]);
  await live.run();
  expect(live.delays).toEqual([]);
  expect(live.removed).toHaveLength(1);
  await expect(simulate([id, id]).run()).rejects.toThrow("survived removal");
});

test("unknown launch outcome and ambiguous identities are reported without removal", async () => {
  const unknown = simulate(Array(8).fill(""));
  await expect(unknown.run(true)).rejects.toThrow("not observed");
  expect(unknown.delays.reduce((sum, ms) => sum + ms, 0)).toBe(60_000);
  expect(unknown.removed).toEqual([]);
  for (const malformed of ["abcd", [id, "5".repeat(64)].join("\n")]) {
    const t = simulate([malformed]);
    await expect(t.run()).rejects.toThrow("Ambiguous");
    expect(t.removed).toEqual([]);
  }
});

test("auto-removal can race the explicit cleanup, but a remaining fixture fails", async () => {
  const exited = new Error("docker rm failed");
  await simulate([id, ""], exited).run();
  await expect(simulate([id, id], exited).run()).rejects.toThrow("docker rm failed");
});

test("physical restore catches a delayed source or promoted copy by exact per-run label", async () => {
  const owner = "01234567-89ab-4cde-8f01-23456789abcd";
  for (const role of ["source", "copy"]) {
    const name = `next-restore-${role}-${owner.slice(0, 12)}`;
    const lookups = ["", "", id, ""],
      removed: string[] = [];
    await releasePostgresFixture(
      { name, owner, restore: true, launchUncertain: true },
      (args) => {
        if (args[0] === "rm") {
          expect(args).toEqual(["rm", "--force", "--volumes", id]);
          removed.push(id);
          return id;
        }
        expect(args).toEqual([
          "ps",
          "-aq",
          "--no-trunc",
          "--filter",
          `name=^/${name}$`,
          "--filter",
          `label=org.takoserver.restore-test=${owner}`,
        ]);
        const found = lookups.shift();
        if (found === undefined) throw new Error("Unexpected restore lookup");
        return found;
      },
      async () => {},
    );
    expect(removed).toEqual([id]);
    expect(lookups).toEqual([]);
  }
  let calls = 0;
  await expect(
    releasePostgresFixture(
      { name: "next-restore-source-foreign", owner, restore: true, launchUncertain: true },
      () => {
        calls++;
        return id;
      },
    ),
  ).rejects.toThrow("fixture identity");
  expect(calls).toBe(0);
});
test("an interrupted Docker removal is observed without sending another deletion", async () => {
  const timeout = Object.assign(new Error("removal timeout"), { code: "ETIMEDOUT" });
  const pending = simulate([id, id, id, ""], timeout);
  await pending.run();
  expect(pending.removed).toHaveLength(1);
  expect(pending.delays).toEqual([250, 750]);
  const replaced = simulate([id, "6".repeat(64)], timeout);
  await expect(replaced.run()).rejects.toThrow("removal timeout");
  expect(replaced.removed).toEqual([["rm", "--force", "--volumes", id]]);
  expect(replaced.delays).toHaveLength(0);
  const stalled = simulate(Array(7).fill(id), timeout);
  await expect(stalled.run()).rejects.toThrow("removal timeout");
  expect(stalled.removed).toHaveLength(1);
});
