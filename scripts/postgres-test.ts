import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import postgres from "postgres";
import type { Store } from "../src/storage/transaction";
import { postgresStore } from "../src/storage/postgres";

function docker(args: string[], timeout = 15_000, env = process.env): string {
  return execFileSync("docker", args, {
    encoding: "utf8",
    env,
    timeout,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export async function withPostgres<T>(
  fn: (store: Store, restart: () => Promise<Store>, connectInfo: () => string) => Promise<T>,
): Promise<T> {
  const name = `takoserver-next-test-${randomUUID().slice(0, 12)}`;
  const database = `test_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
  const user = "postgres";
  const password = randomBytes(24).toString("base64url");
  let sql: ReturnType<typeof postgres> | undefined;
  const owner = randomUUID();
  let testUrl = "";

  try {
    docker(
      [
        "run",
        "--pull=never",
        "--detach",
        "--rm",
        "--label",
        `org.takoserver.test=${owner}`,
        "--name",
        name,
        "--env",
        "POSTGRES_PASSWORD",
        "--env",
        `POSTGRES_USER=${user}`,
        "--env",
        `POSTGRES_DB=${database}`,
        "--publish",
        "127.0.0.1::5432",
        "postgres:17-alpine",
      ],
      60000,
      { ...process.env, POSTGRES_PASSWORD: password },
    );
    const connect = async (): Promise<Store> => {
      // During initdb the mapped port can reset connections while the
      // postmaster only accepts local sockets. Wait for the final TCP
      // listener in the disposable container, before opening our pool.
      docker(
        [
          "exec",
          name,
          "sh",
          "-ec",
          'until pg_isready -q -h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"; do sleep 0.2; done',
        ],
        60_000,
      );
      const mapping = docker(["port", name, "5432/tcp"]);
      const port = Number(mapping.slice(mapping.lastIndexOf(":") + 1));
      if (!Number.isInteger(port) || port < 1)
        throw new Error(`invalid Docker port mapping: ${mapping}`);
      const url = `postgres://${user}:${password}@127.0.0.1:${port}/${database}`;

      testUrl = url;
      sql = postgres(url, {
        max: 8,
        connect_timeout: 2,
        idle_timeout: 5,
        backoff: () => 0.1,
        onnotice: () => {},
      });
      // Never retry initialization or swallow a schema/version failure.
      const [version] =
        await sql`SELECT current_setting('server_version_num')::integer / 10000 AS major`;
      if (version?.major !== 17) throw new Error("Expected PostgreSQL 17");
      return postgresStore(sql);
    };

    const store = await connect();
    const restart = async (): Promise<Store> => {
      await sql?.end({ timeout: 5 });
      sql = undefined;
      docker(["restart", name], 30000);
      return connect();
    };
    return await fn(store, restart, () => testUrl);
  } finally {
    await sql?.end({ timeout: 5 }).catch(() => {});
    const owned = spawnSync(
      "docker",
      ["ps", "-aq", "--no-trunc", "--filter", `label=org.takoserver.test=${owner}`],
      { encoding: "utf8", timeout: 15000 },
    );
    if (owned.status !== 0) {
      console.error("Test instance cleanup could not be verified", name);
      process.exitCode = 1;
    }
    for (const id of (owned.stdout ?? "")
      .trim()
      .split("\n")
      .filter((id) => /^[a-f0-9]{64}$/.test(id))) {
      const result = spawnSync("docker", ["rm", "--force", id], {
        timeout: 15_000,
        stdio: "ignore",
      });
      if (result.error || result.status !== 0) {
        console.error("Failed to remove disposable PostgreSQL instance", name);
        process.exitCode = 1;
      }
    }
  }
}
