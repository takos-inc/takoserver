import type { Sql } from "../ports.ts";
import { rateLimited } from "./problem.ts";

const windowMs = 60_000;
// Anonymous ingress has no authenticated caller identity. Fixed Host-wide
// counters keep client names, headers and guessed challenge IDs out of storage.
const attemptsPerWindow = { start: 60, "failed-poll": 10 } as const;

async function admit(sql: Sql, scope: keyof typeof attemptsPerWindow, nowMs: number) {
  const windowStart = Math.floor(nowMs / windowMs) * windowMs;
  const admitted = await sql.run(
    `INSERT INTO tf_v1_login_rate_limits (scope,window_start_ms,attempts) VALUES (?,?,1)
     ON CONFLICT(scope) DO UPDATE SET
       attempts=CASE WHEN window_start_ms<excluded.window_start_ms THEN 1 ELSE attempts+1 END,
       window_start_ms=excluded.window_start_ms
     WHERE window_start_ms<excluded.window_start_ms
       OR (window_start_ms=excluded.window_start_ms AND attempts<?)`,
    [scope, windowStart, attemptsPerWindow[scope]],
  );
  if (admitted.changes !== 1) {
    throw rateLimited({ retryAfter: Math.ceil((windowStart + windowMs - nowMs) / 1000) });
  }
}

export async function admitLoginStart(sql: Sql, nowMs: number): Promise<void> {
  await admit(sql, "start", nowMs);
  // Each admitted start can insert one row. Reap more than one to drain an
  // older backlog as well, without an unbounded DELETE in the request path.
  await sql.run(
    `DELETE FROM tf_v1_login_pending WHERE rowid IN (
       SELECT rowid FROM tf_v1_login_pending WHERE expires_at_ms<=? ORDER BY expires_at_ms LIMIT 64
     )`,
    [nowMs],
  );
}

export function recordFailedLoginPoll(sql: Sql, nowMs: number): Promise<void> {
  return admit(sql, "failed-poll", nowMs);
}
