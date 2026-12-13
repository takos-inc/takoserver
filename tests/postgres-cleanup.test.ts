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
