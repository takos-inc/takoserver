type Command = (args: string[], timeout: number) => string;
type Fixture = { name: string; owner: string; launchUncertain: boolean; restore?: boolean };

/** After a timeout or a signal the daemon may still finish creating a container. */
export function uncertainDockerResult(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const failure = error as { code?: unknown; signal?: unknown };
  return failure.code === "ETIMEDOUT" || Boolean(failure.signal);
}

/** A killed Docker client can leave a delayed "created" container without a
 * running process to trigger --rm. Only remove a full ID matched by both the
 * generated name and the fixture's per-run label. */
export async function releasePostgresFixture(
  fixture: Fixture,
  command: Command,
  wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
) {
  const { name, owner, launchUncertain } = fixture;
  const label = fixture.restore ? "org.takoserver.restore-test" : "org.takoserver.test";
  if (
    fixture.restore &&
    (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(owner) ||
      !["source", "copy"].some((role) => name === `next-restore-${role}-${owner.slice(0, 12)}`))
  )
    throw new Error("Unexpected physical restore fixture identity");
  const lookup = () => {
    const id = command(
      [
        "ps",
        "-aq",
        "--no-trunc",
        "--filter",
        `name=^/${name}$`,
        "--filter",
        `label=${label}=${owner}`,
      ],
      15_000,
    );
    if (id && !/^[a-f0-9]{64}$/.test(id)) throw new Error("Ambiguous test container identity");
    return id;
  };
  // Preserve the normal single lookup. Only an interrupted launch needs a
  // bounded observation window for a late daemon response.
  let id = lookup();
  if (!id && launchUncertain) {
    for (const delay of [250, 750, 2_000, 4_000, 8_000, 15_000, 30_000]) {
      await wait(delay);
      id = lookup();
      if (id) break;
    }
    if (!id) throw new Error("Interrupted launch was not observed during cleanup");
  }
  if (!id) return;
  try {
    command(["rm", "--force", "--volumes", id], 60_000);
  } catch (error) {
    // --rm may have won the race. A command failure alone is inconclusive.
    let remaining = lookup();
    if (remaining && uncertainDockerResult(error)) {
      // Observe the one removal already sent. Never retarget a name or
      // issue another force-remove against an uncertain replacement.
      for (const ms of [250, 750, 2_000, 4_000, 8_000]) {
        if (remaining !== id) break;
        await wait(ms);
        remaining = lookup();
        if (!remaining) return;
      }
    }
    if (remaining) throw error;
    return;
  }
  if (lookup()) throw new Error("Owned PostgreSQL container survived removal");
}
