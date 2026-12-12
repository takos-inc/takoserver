import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
  appendFile,
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import postgres from "postgres";
import { BillingLedger } from "../src/billing/ledger.ts";
import type { Authorize, Principal } from "../src/core/access.ts";
import { postgresStore } from "../src/storage/postgres.ts";
import { get, put, type Store } from "../src/storage/transaction.ts";
import { create, fixture, key, operation, target } from "./host-contract.ts";

// This runner creates its own PostgreSQL 17 instances. It accepts no database
// URL, data directory, volume, or container name from the caller.
const image = "postgres:17-alpine";
const owner = randomUUID();
const sourceName = `next-restore-source-${owner.slice(0, 12)}`;
const restoreName = `next-restore-copy-${owner.slice(0, 12)}`;
const label = "org.takoserver.restore-test";
const organization = "physical-restore-fixture";
const database = `restore_${owner.replaceAll("-", "").slice(0, 16)}`;
const password = randomBytes(24).toString("base64url");
// This fixture must never follow a remote Docker context.
const localDocker = ["--host", "unix:///var/run/docker.sock"];
const tmpRoot = tmpdir();
const root = await mkdtemp(join(tmpRoot, "next-pg-restore-"));
const sourceData = join(root, "source-data");
const archive = join(root, "archive");
const backup = join(root, "backup");
const restoredData = join(root, "restored-data");
const principal: Principal = { organization, actor: "owner", sessionId: null };
const authorize: Authorize = function* () {
  yield* get("restore-marker", "authorization-check");
  return { write: true, billing: true };
};
let sourceSql: ReturnType<typeof postgres> | undefined;
let restoredSql: ReturnType<typeof postgres> | undefined;

function docker(args: string[], timeout = 15_000, env = process.env): string {
  return execFileSync("docker", [...localDocker, ...args], {
    encoding: "utf8",
    env,
    timeout,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

async function waitReady(name: string): Promise<void> {
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    try {
      docker(["exec", name, "pg_isready", "-q", "-h", "127.0.0.1", "-U", "postgres"], 5_000);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  throw new Error(`${name}: PostgreSQL did not become ready within 45 seconds`);
}

function port(name: string): number {
  const mapping = docker(["port", name, "5432/tcp"]);
  assert.match(mapping, /^127\.0\.0\.1:\d+$/);
  const value = Number(mapping.slice(mapping.lastIndexOf(":") + 1));
  assert.ok(Number.isInteger(value) && value > 0);
  return value;
}

async function connect(name: string): Promise<ReturnType<typeof postgres>> {
  await waitReady(name);
  const sql = postgres(`postgres://postgres:${password}@127.0.0.1:${port(name)}/${database}`, {
    max: 4,
    connect_timeout: 3,
    idle_timeout: 5,
    onnotice: () => {},
  });
  const [row] = await sql`SELECT current_setting('server_version_num')::integer / 10000 AS major`;
  assert.equal(row?.major, 17, "physical rehearsal requires PostgreSQL 17");
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    try {
      const [state] = await sql`SELECT pg_is_in_recovery() AS replaying`;
      if (state?.replaying === false) return sql;
    } catch {
      // The server can close an early read-only connection during promotion.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  await sql.end({ timeout: 5 });
  throw new Error(`${name}: archive recovery did not reach a writable promoted state`);
}

async function awaitArchived(file: string): Promise<void> {
  assert.match(file, /^[0-9A-F]{24}$/);
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    try {
      const row = await stat(join(archive, file));
      if (row.size > 0) return;
    } catch {
      // The archive process may not have copied this segment yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`WAL segment ${file} was not archived within 45 seconds`);
}

async function switchAndArchive(sql: ReturnType<typeof postgres>): Promise<string> {
  const [current] = await sql`SELECT pg_walfile_name(pg_current_wal_lsn()) AS file`;
  const file = String(current?.file ?? "");
  assert.match(file, /^[0-9A-F]{24}$/);
  await sql`SELECT pg_switch_wal()`;
  try {
    await awaitArchived(file);
  } catch (error) {
    const [archiver] = await sql`
      SELECT last_archived_wal, last_failed_wal, failed_count FROM pg_stat_archiver
    `;
    const files = await readdir(archive);
    throw new Error(
      `WAL archive incomplete: requested=${file}, files=${files.join(",")}, lastArchived=${archiver?.last_archived_wal}, lastFailed=${archiver?.last_failed_wal}, failedCount=${archiver?.failed_count}`,
      { cause: error },
    );
  }
  return file;
}

function run(name: string, data: string, withArchive: boolean): void {
  const args = [
    "run",
    "--pull=never",
    "--detach",
    "--rm",
    "--label",
    `${label}=${owner}`,
    "--name",
    name,
    "--env",
    "POSTGRES_PASSWORD",
    "--env",
    `POSTGRES_DB=${database}`,
    "--publish",
    "127.0.0.1::5432",
    "--mount",
    `type=bind,src=${data},dst=/var/lib/postgresql/data`,
    "--mount",
    `type=bind,src=${archive},dst=/archive`,
  ];
  if (withArchive) {
    args.push("--mount", `type=bind,src=${backup},dst=/backup`);
    args.push(
      image,
      "postgres",
      "-c",
      "archive_mode=on",
      "-c",
      "archive_command=cp %p /archive/%f",
      "-c",
      "wal_level=replica",
    );
  } else {
    args.push(image);
  }
  docker(args, 60_000, { ...process.env, POSTGRES_PASSWORD: password });
}

function exactOwned(name: string): boolean {
  const result = spawnSync(
    "docker",
    [...localDocker, "inspect", "--format", `{{index .Config.Labels "${label}"}}`, name],
    { encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "pipe"] },
  );
  if (result.status !== 0) {
    if (/no such object|no such container/iu.test(result.stderr ?? "")) return false;
    throw new Error(`Could not inspect exact test container ${name}`);
  }
  const observed = result.stdout.trim();
  if (observed !== owner) throw new Error(`Refusing to remove unowned container ${name}`);
  return true;
}

function removeOwned(name: string): void {
  if (!exactOwned(name)) return;
  docker(["rm", "--force", name], 20_000);
  if (exactOwned(name)) throw new Error(`Owned container ${name} survived removal`);
}

async function marker(store: Store, id: string): Promise<string | null> {
  return store.transact(organization, () => get<string>("restore-marker", id));
}

let failure: unknown;
let cleanupFailure: unknown;
try {
  for (const directory of [sourceData, archive, backup]) {
    await mkdir(directory);
    await chmod(directory, 0o777);
  }
  // The exact image must already be available locally. Docker never pulls here.
  docker(["image", "inspect", image, "--format", "{{.Id}}"]);
  run(sourceName, sourceData, true);
  sourceSql = await connect(sourceName);
  const sourceStore = await postgresStore(sourceSql);
  await sourceStore.transact(organization, () => put("restore-marker", "baseline", "base-only"));

  docker(
    [
      "exec",
      "--user",
      "postgres",
      sourceName,
      "pg_basebackup",
      "-h",
      "/var/run/postgresql",
      "-U",
      "postgres",
      "-D",
      "/backup/base",
      "-Fp",
      "-X",
      "none",
      "-c",
      "fast",
    ],
    90_000,
  );
  const backupCompletedAt = new Date().toISOString();
  assert.ok((await readdir(join(backup, "base"))).includes("backup_label"));
  const backupLabel = await readFile(join(backup, "base", "backup_label"), "utf8");
  const backupWal = /START WAL LOCATION:.*\(file ([0-9A-F]{24})\)/u.exec(backupLabel)?.[1];
  assert.ok(backupWal, "base backup must pin its starting WAL segment");
  await awaitArchived(backupWal);

  // These committed transactions occur strictly after the completed base backup.
  const { host, principal: hostPrincipal } = await fixture(sourceStore, organization);
  const completed = operation(
    await host.mutate(hostPrincipal, key("physical-restore-completed"), create("wal-completed")),
  );
  await host.dispatch(organization, completed.id, target);
  const pending = operation(
    await host.mutate(hostPrincipal, key("physical-restore-pending"), create("wal-pending")),
  );
  const ledger = new BillingLedger(sourceStore, authorize);
  const period = "2026-01-31T12:30:00.000Z";
  await ledger.consent(principal, organization, "restore-consent", {
    currency: "USD",
    taxMode: "inclusive",
    minimumMicros: 1_000_000,
    maximumMicros: 2_000_000,
    priceVersion: "restore-v1",
    paymentMethodId: "synthetic-postpaid",
  });
  await ledger.start(principal, organization, "restore-runtime-start", "runtime", period);
  await ledger.close(principal, organization, period, "2026-02-28T12:30:00.000Z");
  const invoice = await ledger.preparePayment(
    principal,
    organization,
    period,
    "restore-pending-payment",
  );
  assert.equal(invoice.payment, "pending");
  await sourceStore.transact(organization, () => put("restore-marker", "after-backup", "wal-only"));
  const laterCommittedAt = new Date().toISOString();
  assert.ok(laterCommittedAt >= backupCompletedAt);
  const laterWal = await switchAndArchive(sourceSql);
  assert.notEqual(
    laterWal,
    backupWal,
    "post-backup writes require a distinct archived WAL segment",
  );
  await sourceSql.end({ timeout: 5 });
  sourceSql = undefined;
  docker(["stop", "--time", "10", sourceName], 30_000);

  // The recovered server receives only the completed base image and archived
  // WAL, never the original live data directory or its pg_wal directory.
  await cp(join(backup, "base"), restoredData, { recursive: true, errorOnExist: true });
  await appendFile(
    join(restoredData, "postgresql.auto.conf"),
    "\nrestore_command = 'cp /archive/%f %p'\n",
  );
  await writeFile(join(restoredData, "recovery.signal"), "");
  run(restoreName, restoredData, false);
  restoredSql = await connect(restoreName);
  const recoveredStore = await postgresStore(restoredSql);
  assert.equal(await marker(recoveredStore, "baseline"), "base-only");
  assert.equal(await marker(recoveredStore, "after-backup"), "wal-only");
  const recoveredHost = await fixture(recoveredStore, organization);
  const recoveredCompleted = await recoveredHost.host.operation(
    recoveredHost.principal,
    completed.id,
  );
  const recoveredResource = await recoveredHost.host.read(
    recoveredHost.principal,
    completed.resourceUid,
  );
  const recoveredPending = await recoveredHost.host.operation(recoveredHost.principal, pending.id);
  assert.equal(recoveredCompleted.status, "succeeded");
  assert.equal(recoveredResource.phase, "idle");
  assert.equal(recoveredResource.confirmed?.generation, 1);
  assert.equal(recoveredPending.status, "pending");
  assert.equal(recoveredPending.resourceUid, pending.resourceUid);
  assert.ok((await recoveredHost.host.pending(organization)).includes(pending.id));
  const recoveredLedger = new BillingLedger(recoveredStore, authorize);
  const recoveredInvoice = await recoveredLedger.invoice(principal, organization, period);
  const recoveredView = await recoveredLedger.view(
    principal,
    organization,
    "2026-03-01T00:00:00.000Z",
  );
  assert.equal(recoveredInvoice.payment, "pending");
  assert.equal(recoveredInvoice.paymentIntentKey, "restore-pending-payment");
  assert.equal(recoveredInvoice.totalMicros, 1_000_000);
  assert.equal(recoveredView.active.runtime, true);
  const restoredAt = new Date().toISOString();
  console.log(
    JSON.stringify({
      result: "PostgreSQL 17 physical base backup plus archived WAL restore passed",
      backupCompletedAt,
      laterCommittedAt,
      restoredAt,
      backupWal,
      laterWal,
      recoveredCompletedOperation: completed.id,
      recoveredPendingOperation: pending.id,
      recoveredPaymentIntent: recoveredInvoice.paymentIntentKey,
    }),
  );
} catch (error) {
  failure = error;
} finally {
  await sourceSql?.end({ timeout: 5 }).catch(() => {});
  await restoredSql?.end({ timeout: 5 }).catch(() => {});
  for (const name of [restoreName, sourceName]) {
    try {
      removeOwned(name);
    } catch (error) {
      cleanupFailure ??= error;
    }
  }
  if (!cleanupFailure) await rm(root, { recursive: true, force: true });
}
if (cleanupFailure)
  throw new AggregateError(
    [failure, cleanupFailure].filter(Boolean),
    "Restore test cleanup failed",
  );
if (failure) throw failure;
