type Command = (args: string[], timeout: number) => string;
type Fixture = { name: string; owner: string; launchUncertain: boolean };

/** A killed Docker client can leave a delayed "created" container without a
 * running process to trigger --rm. Only remove a full ID matched by both the
 * generated name and the fixture's per-run label. */
export async function releasePostgresFixture(
  fixture: Fixture,
  command: Command,
  wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
) {
  const { name, owner, launchUncertain } = fixture;
  const lookup = () => {
    const id = command(
      [
        "ps",
        "-aq",
        "--no-trunc",
        "--filter",
        `name=^/${name}$`,
        "--filter",
        `label=org.takoserver.test=${owner}`,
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
    if (lookup()) throw error;
    return;
  }
  if (lookup()) throw new Error("Owned PostgreSQL container survived removal");
}
