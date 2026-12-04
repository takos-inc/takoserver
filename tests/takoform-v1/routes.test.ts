import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createMemoryObjectStore } from "../../src/objects-mem.ts";
import { SqlError } from "../../src/ports.ts";
import { createSqliteSql } from "../../src/sql-sqlite.ts";
import { EDGE_FORM_URLS } from "../../src/takoform-v1/edge-catalog.ts";
import { createSimulatedEdgeBackend } from "../../src/takoform-v1/edge-forms.ts";
import { createTakoformV1Host } from "../../src/takoform-v1/host.ts";
import { applyTakoformV1Schema } from "../../src/takoform-v1/schema.ts";

for (const failure of ["read", "observe", "snapshot", "reload"] as const) {
  test(`refresh returns 503 when SQL fails during ${failure}`, async () => {
    using db = new Database(":memory:");
    const sql = createSqliteSql(db);
    await applyTakoformV1Schema(sql);
    const baseUrl = "https://host.example.test/v1";
    const principal = { principal: "alice", label: null };
    let armed = false;
    let observations = 0;
    const unavailable = new SqlError("unavailable", "internal database error");
    const host = createTakoformV1Host({
      sql: {
        ...sql,
        async query(statement, params) {
          if (
            armed &&
            statement.startsWith("SELECT r.*, b.offering_id") &&
            (failure === "read" || (failure === "reload" && observations === 1))
          )
            throw unavailable;
          return sql.query(statement, params);
        },
        async run(statement, params) {
          if (
            armed &&
            failure === "snapshot" &&
            statement.startsWith("UPDATE tf_v1_resources SET observed_json")
          )
            throw unavailable;
          return sql.run(statement, params);
        },
      },
      baseUrl,
      objects: createMemoryObjectStore(),
      cursorKey: new Uint8Array(32),
      autoExecute: false,
      auth: { authenticate: async () => principal, authorize: async () => true },
      backend: createSimulatedEdgeBackend({
        onObserve(_ctx, read) {
          observations++;
          if (failure === "observe") throw unavailable;
          return read();
        },
      }),
    });
    const { operation } = await host.core.createResource(
      principal,
      { form: EDGE_FORM_URLS.EdgeKVNamespace, name: "refresh", spec: {} },
      { idempotencyKey: crypto.randomUUID() },
    );
    expect(await host.runNext()).toMatchObject({ status: "succeeded" });
    armed = true;
    const response = await host.fetch(
      new Request(`${baseUrl}/resources/${operation.resourceUid}?refresh=true`),
    );
    expect(observations).toBe(failure === "read" ? 0 : 1);
    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Retry-After")).toBe("1");
    expect(response.headers.get("Content-Type")).toBe("application/problem+json");
    expect(await response.json()).toEqual({
      type: "https://takoform.com/v1/problems/temporarily-unavailable",
      title: "Temporarily unavailable",
      status: 503,
    });
  });
}
