import { describe, expect, test } from "bun:test";
import type { Document } from "../src/core/json.ts";
import { Host } from "../src/core/host.ts";
import { HostKeys } from "../src/core/keys.ts";
import type { Form, Mutation, Resource, Result, Target } from "../src/core/model.ts";
import { Problem } from "../src/core/problem.ts";
import { get } from "../src/storage/transaction.ts";
import {
  SQLITE_DATABASE_FORM,
  SQLITE_MIGRATION_APPLICATION_FORM,
  SQLITE_MIGRATION_SET_FORM,
  sqliteForms,
} from "../src/sqlite/forms.ts";
import { memoryStore } from "./memory.ts";

const digest = "a".repeat(64);
const artifact = { url: "https://artifacts.example.test/migrations/manifest.json", sha256: digest };
const application = {
  database: { resourceUid: "db-1" },
  migrationSet: { resourceUid: "set-1" },
};

function form(url: string): Form {
  const found = sqliteForms.find((item) => item.form === url);
  if (!found) throw new Error(`missing Form ${url}`);
  return found;
}

function validate(url: string, spec: Document, prior: Document | null = null) {
  return form(url).validate(spec, [], prior);
}

function resource(formUrl: string, observed: Document): Resource {
  const spec = formUrl === SQLITE_MIGRATION_SET_FORM ? { artifact } : {};
  return {
    uid: formUrl === SQLITE_MIGRATION_SET_FORM ? "set-1" : "db-1",
    form: formUrl,
    name: "test",
    clientReference: null,
    generation: 1,
    confirmed: { generation: 1, spec },
    observedAt: "2026-12-12T00:00:00Z",
    phase: "idle",
    spec,
    observed,
    output: {},
    lastOperation: "op-1",
    lastError: null,
    createdAt: "2026-12-12T00:00:00Z",
  };
}

function invalidSpec(fn: () => unknown) {
  expect(fn).toThrow(Problem);
  try {
    fn();
  } catch (error) {
    expect(error).toMatchObject({ status: 422, code: "invalid-spec" });
  }
}

describe("SQLite 1.0.0 Form declarations", () => {
  test("pin exact version URLs and keep incomplete lifecycle hidden", () => {
    expect(sqliteForms.map((item) => item.form)).toEqual([
      SQLITE_DATABASE_FORM,
      SQLITE_MIGRATION_SET_FORM,
      SQLITE_MIGRATION_APPLICATION_FORM,
    ]);
    expect(sqliteForms.every((item) => item.update && !item.privateInputs && !item.listed)).toBe(
      true,
    );
    expect(sqliteForms.every((item) => item.interfaces.length === 0)).toBe(true);
  });

  test("Database accepts only the immutable empty spec", () => {
    expect(validate(SQLITE_DATABASE_FORM, {})).toEqual({ spec: {}, references: [] });
    invalidSpec(() => validate(SQLITE_DATABASE_FORM, { engine: "sqlite" }));
    invalidSpec(() => validate(SQLITE_DATABASE_FORM, {}, { extra: true }));
    invalidSpec(() => form(SQLITE_DATABASE_FORM).validate({}, ["token"], null));
  });

  test("MigrationSet enforces a closed pinned HTTPS artifact", () => {
    expect(validate(SQLITE_MIGRATION_SET_FORM, { artifact }).spec).toEqual({ artifact });
    expect(validate(SQLITE_MIGRATION_SET_FORM, { artifact }, { artifact }).spec).toEqual({
      artifact,
    });
    for (const url of [
      "http://artifacts.example.test/manifest.json",
      "https://user@artifacts.example.test/manifest.json",
      "https://artifacts.example.test/manifest.json?token=x",
      "https://artifacts.example.test/manifest.json#part",
      "https://artifacts.example.test\\evil/manifest.json",
    ]) {
      invalidSpec(() => validate(SQLITE_MIGRATION_SET_FORM, { artifact: { ...artifact, url } }));
    }
    invalidSpec(() => validate(SQLITE_MIGRATION_SET_FORM, { artifact: { ...artifact, extra: 1 } }));
    invalidSpec(() => validate(SQLITE_MIGRATION_SET_FORM, { artifact, extra: 1 }));
    invalidSpec(() =>
      validate(SQLITE_MIGRATION_SET_FORM, { artifact: { ...artifact, sha256: "A".repeat(64) } }),
    );
    invalidSpec(() =>
      validate(
        SQLITE_MIGRATION_SET_FORM,
        { artifact },
        {
          artifact: { ...artifact, sha256: "b".repeat(64) },
        },
      ),
    );
  });

  test("Application pins two closed references and rejects replacement", () => {
    const result = validate(SQLITE_MIGRATION_APPLICATION_FORM, application);
    expect(result.spec).toEqual(application);
    expect(result.references.map((ref) => ({ uid: ref.uid, forms: ref.forms }))).toEqual([
      { uid: "db-1", forms: [SQLITE_DATABASE_FORM] },
      { uid: "set-1", forms: [SQLITE_MIGRATION_SET_FORM] },
    ]);
    invalidSpec(() =>
      validate(SQLITE_MIGRATION_APPLICATION_FORM, {
        ...application,
        migrationSet: { resourceUid: "set-1", name: "replacement" },
      }),
    );
    invalidSpec(() => validate(SQLITE_MIGRATION_APPLICATION_FORM, { ...application, extra: true }));
    invalidSpec(() =>
      validate(SQLITE_MIGRATION_APPLICATION_FORM, application, {
        ...application,
        database: { resourceUid: "db-2" },
      }),
    );
    invalidSpec(() => form(SQLITE_MIGRATION_APPLICATION_FORM).validate(application, ["x"], null));
  });

  test("Application reference readiness requires complete DB and Set observations", () => {
    const refs = validate(SQLITE_MIGRATION_APPLICATION_FORM, application).references;
    const readyDb = resource(SQLITE_DATABASE_FORM, { databaseExists: true });
    const files = [
      { path: "migrations/001.sql", sha256: digest, mediaType: "application/sql", byteSize: 3 },
    ];
    const readySet = resource(SQLITE_MIGRATION_SET_FORM, {
      manifestSha256: digest,
      fileCount: 1,
      totalBytes: 3,
      files,
    });
    expect(refs[0]?.ready?.(readyDb)).toBe(true);
    expect(refs[1]?.ready?.(readySet)).toBe(true);
    expect(refs[0]?.ready?.({ ...readyDb, observed: { databaseExists: false } })).toBe(false);
    expect(refs[1]?.ready?.({ ...readySet, observed: { ...readySet.observed, extra: true } })).toBe(
      false,
    );
    expect(
      refs[1]?.ready?.({ ...readySet, observed: { ...readySet.observed, totalBytes: 4 } }),
    ).toBe(false);
    expect(refs[1]?.ready?.({ ...readySet, observed: { ...readySet.observed, files: [] } })).toBe(
      false,
    );
    expect(refs[1]?.ready?.({ ...readySet, phase: "error" })).toBe(false);
  });
});

function accepted(result: Result) {
  if (result.status === 204) throw new Error("expected Operation");
  return result.body;
}

const key = (suffix: string) => `sqlite-idempotent-${suffix}`;
const create = (
  name: string,
  formUrl: string,
  spec: Document,
): Extract<Mutation, { action: "create" }> => ({
  action: "create",
  body: { name, form: formUrl, spec },
});
const observation = (observed: Document) => ({
  observed,
  output: {},
  observedAt: "2026-12-12T00:00:00.000Z",
});
const success: Target = {
  async execute(job) {
    if (job.form === SQLITE_DATABASE_FORM)
      return { status: "succeeded", observation: observation({ databaseExists: true }) };
    if (job.form === SQLITE_MIGRATION_SET_FORM)
      return {
        status: "succeeded",
        observation: observation({
          manifestSha256: digest,
          fileCount: 1,
          totalBytes: 3,
          files: [
            {
              path: "migrations/001.sql",
              sha256: digest,
              mediaType: "application/sql",
              byteSize: 3,
            },
          ],
        }),
      };
    return { status: "succeeded", observation: observation({}) };
  },
  async reconcile(job) {
    return this.execute(job, {});
  },
  async observe(_organization, resource) {
    if (resource.form === SQLITE_DATABASE_FORM) return observation({ databaseExists: true });
    return observation({});
  },
};

describe("SQLite Form Core admission", () => {
  test("rejects empty private inputs and busy references, then serializes Application execution", async () => {
    const store = memoryStore();
    const keys = await HostKeys.fromBytes(new Uint8Array(32).fill(4), new Uint8Array(32).fill(5));
    let writable = true;
    // Tests opt in to admission; production descriptors deliberately remain unlisted.
    const host = new Host({
      store,
      keys,
      forms: sqliteForms.map((item) => ({ ...item, listed: true })),
      capacity: 16,
      authorize: function* () {
        const denied = yield* get<boolean>("test", "denied");
        return { write: writable && !denied, billing: false };
      },
    });
    const principal = { organization: "sqlite-form-test", actor: "member", sessionId: null };
    const dbRequest = create("db", SQLITE_DATABASE_FORM, {});
    await expect(
      host.mutate(principal, key("empty"), {
        ...dbRequest,
        body: { ...dbRequest.body, privateInputs: {} },
      }),
    ).rejects.toMatchObject({ status: 422, code: "invalid-spec" });
    const db = accepted(await host.mutate(principal, key("db"), dbRequest));
    const dbUid = db.resourceUid;
    const set = accepted(
      await host.mutate(
        principal,
        key("set"),
        create("set", SQLITE_MIGRATION_SET_FORM, { artifact }),
      ),
    );
    const appSpec = {
      database: { resourceUid: dbUid },
      migrationSet: { resourceUid: set.resourceUid },
    };
    const app = (name: string) => create(name, SQLITE_MIGRATION_APPLICATION_FORM, appSpec);
    await expect(host.mutate(principal, key("app-before-db"), app("app"))).rejects.toMatchObject({
      status: 409,
      code: "resource-busy",
      operationId: db.id,
    });
    await host.dispatch(principal.organization, db.id, success);
    await expect(host.mutate(principal, key("app-before-set"), app("app"))).rejects.toMatchObject({
      status: 409,
      code: "resource-busy",
      operationId: set.id,
    });
    await host.dispatch(principal.organization, set.id, success);
    writable = false;
    await expect(host.mutate(principal, key("app-readonly"), app("app"))).rejects.toMatchObject({
      status: 403,
      code: "forbidden",
    });
    writable = true;
    const first = accepted(await host.mutate(principal, key("app-one"), app("app-one")));
    await expect(host.mutate(principal, key("app-two"), app("app-two"))).rejects.toMatchObject({
      status: 409,
      code: "resource-busy",
      operationId: first.id,
    });
    const failure: Target = {
      ...success,
      async execute() {
        return { status: "failed", fenced: true, effect: "none", code: "migration_sql_error" };
      },
    };
    await host.dispatch(principal.organization, first.id, failure);
    expect(await host.operation(principal, first.id)).toMatchObject({
      status: "failed",
      error: { code: "migration_sql_error", message: "Execution failed" },
    });
    expect(await host.read(principal, first.resourceUid)).toMatchObject({
      phase: "error",
      lastError: { code: "migration_sql_error" },
    });
    await expect(
      host.mutate(principal, key("delete-db"), { action: "delete", uid: dbUid, generation: 1 }),
    ).rejects.toMatchObject({ status: 409, code: "dependency-conflict" });
    await expect(
      host.mutate(principal, key("delete-set"), {
        action: "delete",
        uid: set.resourceUid,
        generation: 1,
      }),
    ).rejects.toMatchObject({ status: 409, code: "dependency-conflict" });
    const second = accepted(await host.mutate(principal, key("app-two"), app("app-two")));
    expect(second.status).toBe("pending");
    const unrelatedDb = accepted(
      await host.mutate(principal, key("db-other"), create("db-other", SQLITE_DATABASE_FORM, {})),
    );
    await host.dispatch(principal.organization, unrelatedDb.id, failure);
    expect(await host.operation(principal, unrelatedDb.id)).toMatchObject({
      status: "failed",
      error: { code: "execution_failed", message: "Execution failed" },
    });
  });
});
