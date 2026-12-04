import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { Sql } from "../../src/ports.ts";
import { createMemorySql } from "../../src/sql-sqlite.ts";
import {
  applyTakoformV1Schema,
  TAKOFORM_V1_MIGRATION_SQL,
  TAKOFORM_V1_SCHEMA_STATEMENTS,
} from "../../src/takoform-v1/schema.ts";

const now = "2026-12-04T00:00:00Z";

async function freshDatabase() {
  const sql = createMemorySql();
  await applyTakoformV1Schema(sql);
  return sql;
}

function resource(sql: Sql, uid: string, principal = "p", name = uid, ref: string | null = null) {
  return sql.run(
    `INSERT INTO tf_v1_resources
       (uid, principal, name, client_reference, form_url, generation, phase, spec_json, observed_json,
        output_json, last_operation, created_at, backend_id, target_key)
     VALUES (?, ?, ?, ?, 'https://example.org/forms/1', 1, 'pending', '{}', '{}', '{}', ?, ?, 'b', ?)`,
    [uid, principal, name, ref, `create-${uid}`, now, uid],
  );
}

function operation(sql: Sql, id: string) {
  return sql.run(
    `INSERT INTO tf_v1_operations
       (id, principal, resource_uid, client_reference, action, generation, status, effect, created_at,
        updated_at, retain_until_ms, accepted_spec_json, backend_key)
     SELECT ?, principal, uid, client_reference, 'create', generation, 'pending', 'none', ?, ?,
            12345, spec_json, backend_id FROM tf_v1_resources WHERE uid = 'r'`,
    [id, now, now],
  );
}

function allowance(sql: Sql, cap = "100") {
  return sql.run(
    `INSERT INTO tf_v1_allowances
       (id, principal, method, asset, state, max_amount_scaled, spent_amount_scaled, held_amount_scaled, created_at, updated_at)
     VALUES ('a', 'p', 'https://example.org/method/1', 'USD', 'active', ?, '0', '0', ?, ?)`,
    [cap, now, now],
  );
}

test("batch and migration SQL create the same additive schema and preserve rows on reapplication", async () => {
  const sql = await freshDatabase();
  expect(await sql.query("PRAGMA foreign_keys")).toEqual([{ foreign_keys: 1 }]);
  const catalog = "SELECT type, name, sql FROM sqlite_schema ORDER BY name";
  const before = await sql.query(catalog);
  expect(before.filter((row) => row.type === "table").map((row) => row.name)).toEqual([
    "tf_v1_allowance_fundings",
    "tf_v1_allowances",
    "tf_v1_close_invoice_reservations",
    "tf_v1_idempotency",
    "tf_v1_invoice_months",
    "tf_v1_login_pending",
    "tf_v1_login_rate_limits",
    "tf_v1_login_sessions",
    "tf_v1_meter_quantities",
    "tf_v1_meter_readings",
    "tf_v1_operations",
    "tf_v1_payment_rail_journal",
    "tf_v1_private_inputs",
    "tf_v1_receipts",
    "tf_v1_resource_billing",
    "tf_v1_resource_references",
    "tf_v1_resources",
    "tf_v1_usage_records",
  ]);
  await resource(sql, "r");
  await applyTakoformV1Schema(sql);
  expect(await sql.query(catalog)).toEqual(before);
  expect(await sql.query("SELECT uid FROM tf_v1_resources")).toEqual([{ uid: "r" }]);

  for (const statement of TAKOFORM_V1_SCHEMA_STATEMENTS) {
    expect(statement).toMatch(/^CREATE (?:TABLE|(?:UNIQUE )?INDEX) IF NOT EXISTS tf_v1_/);
    expect(statement).not.toContain(";");
  }
  expect(new TextEncoder().encode(TAKOFORM_V1_MIGRATION_SQL).byteLength).toBeLessThan(65536);
  using migration = new Database(":memory:");
  migration.exec("PRAGMA foreign_keys = ON");
  migration.exec(TAKOFORM_V1_MIGRATION_SQL);
  expect(migration.query(catalog).all()).toEqual([...before]);
});

test("upgrading a ledger treats pre-existing pending funding as possibly dispatched", async () => {
  const sql = await freshDatabase();
  for (const [table, column] of [
    ["tf_v1_allowances", "public_visible"],
    ["tf_v1_allowances", "meter_overflow_pending"],
    ["tf_v1_allowance_fundings", "dispatch_possible"],
  ])
    await sql.run(`ALTER TABLE ${table} DROP COLUMN ${column}`);
  await allowance(sql);
  await sql.run(
    `INSERT INTO tf_v1_allowance_fundings
      (attempt_id, allowance_id, principal, kind, amount_scaled, status, created_at, updated_at, retain_until_ms)
      VALUES ('legacy', 'a', 'p', 'fund', '1', 'pending', ?, ?, 1)`,
    [now, now],
  );
  await resource(sql, "r");
  for (const id of ["one", "two"]) {
    await sql.run(
      `INSERT INTO tf_v1_usage_records(
        id,principal,allowance_id,resource_uid,offering_id,offering_revision,kind,meter,
        period_start,period_end,quantity,amount_scaled,asset,dedupe_key,created_at,component_id)
       VALUES (?,'p','a','r','off','1','metered','https://example.org/meter',
        ?,?,'999999999999999999','1','USD',?,?,'reads')`,
      [id, now, now, id, now],
    );
  }
  await applyTakoformV1Schema(sql);
  expect(await sql.query("SELECT quantity FROM tf_v1_meter_quantities")).toEqual([
    { quantity: "1999999999999999998" },
  ]);
  expect(await sql.query("SELECT dispatch_possible FROM tf_v1_allowance_fundings")).toEqual([
    { dispatch_possible: 1 },
  ]);
  expect(
    await sql.query("SELECT public_visible, meter_overflow_pending FROM tf_v1_allowances"),
  ).toEqual([{ public_visible: 1, meter_overflow_pending: 0 }]);
  await sql.run("UPDATE tf_v1_allowance_fundings SET dispatch_possible=0");
  await applyTakoformV1Schema(sql);
  expect(await sql.query("SELECT dispatch_possible FROM tf_v1_allowance_fundings")).toEqual([
    { dispatch_possible: 0 },
  ]);
});

test("live names are unique per Principal through failed deletes, and reusable after deletion", async () => {
  const sql = await freshDatabase();
  await resource(sql, "r", "p", "app", "deployment");
  await operation(sql, "create-r");
  await resource(sql, "other", "other-principal", "app");
  await resource(sql, "case", "p", "App");
  for (const phase of ["pending", "deleting", "error"]) {
    await sql.run("UPDATE tf_v1_resources SET phase = ? WHERE uid = 'r'", [phase]);
    await expect(resource(sql, "replacement", "p", "app")).rejects.toThrow(/UNIQUE/);
  }
  await sql.run("UPDATE tf_v1_operations SET status = 'succeeded', effect = 'complete'");
  await sql.run("UPDATE tf_v1_resources SET deleted_at = ? WHERE uid = 'r'", [now]);
  await resource(sql, "replacement", "p", "app");
  expect(
    await sql.query("SELECT resource_uid FROM tf_v1_operations WHERE client_reference = ?", [
      "deployment",
    ]),
  ).toEqual([{ resource_uid: "r" }]);
  await expect(resource(sql, "r", "p", "new-name")).rejects.toThrow(/UNIQUE/);
});

test("Resource bounds count Unicode scalars, pair confirmed fields, and reject invalid phases", async () => {
  const sql = await freshDatabase();
  const ref = `${"🌊".repeat(125)}\u0000\\x`;
  await resource(sql, "r", "p", "name", ref);
  await expect(resource(sql, "long", "p", "other", `${ref}x`)).rejects.toThrow(/CHECK/);
  for (const change of [
    "phase = 'ready'",
    "generation = 0",
    "generation = 1000000000000000",
    "confirmed_generation = 1",
    "confirmed_spec_json = '{}'",
    "confirmed_generation = 2, confirmed_spec_json = '{}'",
  ]) {
    await expect(sql.run(`UPDATE tf_v1_resources SET ${change}`)).rejects.toThrow(/CHECK/);
  }
});

test("reference sets coexist, reject invalid sets and isolate both ends by Principal", async () => {
  const sql = await freshDatabase();
  await resource(sql, "source");
  await resource(sql, "target");
  await resource(sql, "foreign", "other");
  const reference = (source: string, set: string, target: string) =>
    sql.run("INSERT INTO tf_v1_resource_references VALUES (?, 'p', ?, ?)", [source, set, target]);
  for (const set of ["confirmed", "pending", "unresolved"]) {
    await reference("source", set, "target");
  }
  await expect(reference("source", "confirmed", "target")).rejects.toThrow(/UNIQUE/);
  await expect(reference("source", "old", "target")).rejects.toThrow(/CHECK/);
  await expect(reference("source", "pending", "foreign")).rejects.toThrow(/FOREIGN KEY/);
  await expect(reference("foreign", "pending", "target")).rejects.toThrow(/FOREIGN KEY/);
});

test("Operation state, effects, errors and concurrent claims obey the Core matrix", async () => {
  const sql = await freshDatabase();
  await resource(sql, "r");
  await operation(sql, "op");
  await expect(operation(sql, "second")).rejects.toThrow(/UNIQUE/);
  for (const change of [
    "status = 'idle'",
    "effect = 'complete'",
    "reconciling = 1",
    "status = 'failed'",
    "status = 'succeeded', effect = 'complete', error_code = 'bad', error_message = 'bad'",
  ]) {
    await expect(sql.run(`UPDATE tf_v1_operations SET ${change}`)).rejects.toThrow(/CHECK/);
  }
  await sql.run("UPDATE tf_v1_operations SET reconciling = 1, effect = 'unknown'");
  await sql.run(
    "UPDATE tf_v1_operations SET reconciling = 0, status = 'failed', error_code = 'execution_failed', error_message = 'fenced'",
  );
  await operation(sql, "second");
});

test("replay keys cover routes per Principal and preserve a bodyless 204", async () => {
  const sql = await freshDatabase();
  const insert = (principal: string, route: string) =>
    sql.run(
      `INSERT INTO tf_v1_idempotency
         (principal, key, method, route_path, query_canonical, body_fingerprint, private_inputs_hmac,
          response_kind, target_id, status_code, created_at_ms, retain_until_ms)
       VALUES (?, 'idempotency-key-1', 'PUT', ?, '', 'normalized', 'hmac', 'no_content', 'r', 204, 1, 2)`,
      [principal, route],
    );
  await insert("p", "/resources/r");
  await expect(insert("p", "/resources/s")).rejects.toThrow(/UNIQUE/);
  await insert("q", "/resources/s");
  await expect(sql.run("UPDATE tf_v1_idempotency SET response_json = '{}'")).rejects.toThrow(
    /CHECK/,
  );
});

test("staged secrets coexist with confirmed secrets and collected logins clear the bearer", async () => {
  const sql = await freshDatabase();
  await resource(sql, "r");
  const input = (slot: string, op: string | null) =>
    sql.run("INSERT INTO tf_v1_private_inputs VALUES ('r', ?, 'p', ?, 'sealed', NULL, ?)", [
      slot,
      op,
      now,
    ]);
  await input("staged", "op");
  await input("confirmed", null);
  await expect(input("staged", "later")).rejects.toThrow(/UNIQUE/);
  await expect(input("previous", null)).rejects.toThrow(/CHECK/);
  await sql.run(
    `INSERT INTO tf_v1_login_pending
       (id, poll_secret_hash, user_code, client_name, state, issued_token_sealed, expires_at_ms, created_at)
     VALUES ('l', 'hash', 'USER-CODE', 'client', 'approved', 'sealed', 12345, ?)`,
    [now],
  );
  await expect(sql.run("UPDATE tf_v1_login_pending SET state = 'collected'")).rejects.toThrow(
    /CHECK/,
  );
  await sql.run("UPDATE tf_v1_login_pending SET state = 'collected', issued_token_sealed = NULL");
});

test("an exit deadline requires a confirmed Resource and an Allowance", async () => {
  const sql = await freshDatabase();
  await resource(sql, "r");
  await allowance(sql);
  await sql.run(
    `INSERT INTO tf_v1_resource_billing
       (resource_uid, principal, offering_id, offering_revision, pricing, allowance_id, updated_at)
     VALUES ('r', 'p', 'offer', '1', 'included', 'a', ?)`,
    [now],
  );
  const deadline = "UPDATE tf_v1_resource_billing SET exit_deadline = ?";
  await expect(sql.run(deadline, [now])).rejects.toThrow(/FOREIGN KEY/);
  await sql.run("UPDATE tf_v1_resources SET confirmed_generation = 1, confirmed_spec_json = '{}'");
  await sql.run("UPDATE tf_v1_allowances SET state = 'exhausted', stopped_at = ?", [now]);
  await sql.run(deadline, [now]);
  await expect(
    sql.run("UPDATE tf_v1_resources SET confirmed_generation = NULL, confirmed_spec_json = NULL"),
  ).rejects.toThrow(/FOREIGN KEY/);
  await expect(sql.run("UPDATE tf_v1_resource_billing SET allowance_id = NULL")).rejects.toThrow(
    /CHECK/,
  );
});

test("scaled balances and receipt totals reject a single excess unit beyond 64 bits", async () => {
  const sql = await freshDatabase();
  const cap = "9".repeat(26);
  await allowance(sql, cap);
  await sql.run("UPDATE tf_v1_allowances SET spent_amount_scaled = ?, held_amount_scaled = '1'", [
    (BigInt(cap) - 1n).toString(),
  ]);
  await expect(sql.run("UPDATE tf_v1_allowances SET held_amount_scaled = '2'")).rejects.toThrow(
    /CHECK/,
  );
  expect(await sql.query("SELECT max_amount_scaled FROM tf_v1_allowances")).toEqual([
    { max_amount_scaled: cap },
  ]);
  const subtotal = "9".repeat(33);
  const total = (BigInt(subtotal) + 1n).toString();
  await sql.run(
    `INSERT INTO tf_v1_receipts
       (id, principal, kind, asset, subtotal_scaled, tax_scaled, total_scaled, tax_mode, issued_at)
     VALUES ('receipt', 'p', 'invoice', 'USD', ?, '1', ?, 'exclusive', ?)`,
    [subtotal, total, now],
  );
  for (const bad of [subtotal, `0${total}`, "1e33", "1.5", "-1", "9\u0000x"]) {
    await expect(sql.run("UPDATE tf_v1_receipts SET total_scaled = ?", [bad])).rejects.toThrow(
      /CHECK/,
    );
  }
  await expect(sql.run("UPDATE tf_v1_receipts SET kind = 'refund'")).rejects.toThrow(/CHECK/);
});

test("funding attempts retain independent outcomes and duplicate usage cannot be appended", async () => {
  const sql = await freshDatabase();
  await allowance(sql);
  await resource(sql, "r");
  const fund = (id: string) =>
    sql.run(
      `INSERT INTO tf_v1_allowance_fundings
         (attempt_id, allowance_id, principal, kind, amount_scaled, status, created_at, updated_at, retain_until_ms)
       VALUES (?, 'a', 'p', 'fund', '1', 'pending', ?, ?, 12345)`,
      [id, now, now],
    );
  await fund("first");
  await expect(fund("second")).rejects.toThrow(/UNIQUE/);
  await sql.run(
    "UPDATE tf_v1_allowance_fundings SET status = 'failed', failure_detail = 'declined'",
  );
  await fund("second");
  expect(
    await sql.query("SELECT attempt_id, status FROM tf_v1_allowance_fundings ORDER BY 1"),
  ).toEqual([
    { attempt_id: "first", status: "failed" },
    { attempt_id: "second", status: "pending" },
  ]);
  await expect(sql.run("UPDATE tf_v1_allowance_fundings SET kind = 'invoice'")).rejects.toThrow(
    /CHECK/,
  );
  const record = (id: string, kind: string, meter: string | null = "https://example.org/meter") =>
    sql.run(
      `INSERT INTO tf_v1_usage_records
         (id, principal, allowance_id, resource_uid, offering_id, offering_revision, kind, meter,
          period_start, period_end, quantity, amount_scaled, asset, dedupe_key, created_at, component_id)
       VALUES (?, 'p', 'a', 'r', 'offer', '1', ?, ?, ?, ?, '1', '0', 'USD', 'sample', ?, 'reads')`,
      [id, kind, meter, now, now, now],
    );
  await expect(record("usage", "invoice")).rejects.toThrow(/CHECK/);
  await expect(record("usage", "metered", null)).rejects.toThrow(/CHECK/);
  await record("usage", "metered");
  await expect(record("retry", "metered")).rejects.toThrow(/UNIQUE/);
});
