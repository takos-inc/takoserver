import { describe, expect, test } from "bun:test";
import { CLOUD_LIMITS } from "../src/cloud-limits.ts";
import {
  EDGE_V2_CRON_TRIGGER_FORM,
  EDGE_V2_QUEUE_CONSUMER_FORM,
  EDGE_V2_QUEUE_FORM,
  EDGE_V2_WORKER_FORM,
  edgeV2Forms,
  MAX_SECRET_VALUE_BYTES,
  MAX_VAR_VALUE_BYTES,
} from "../src/edge-v2/catalog.ts";
import {
  MAX_ARTIFACT_FILE_BYTES,
  MAX_ARTIFACT_TOTAL_BYTES,
  MAX_MANIFEST_BYTES,
  MAX_MANIFEST_FILES,
  WORKER_MODULE_TYPES,
} from "../src/edge-v2/ports.ts";
import { limitsHtml } from "../src/limits-page.ts";

const options = {
  apiOrigin: "https://api.takoserver.com",
  accountOrigin: "https://account.takoserver.com",
  siteAssets: true,
};
const pages = { en: limitsHtml("en", options), ja: limitsHtml("ja", options) };
const { account, app, request, database, store, queue, background, actor } = CLOUD_LIMITS;

const validate = (form: string, spec: Record<string, unknown>) => {
  const selected = edgeV2Forms().find((item) => item.form === form);
  if (!selected) throw new Error(`No Form ${form}`);
  return selected.validate(spec, [], null).spec;
};
const accepts = (form: string, spec: Record<string, unknown>) => {
  try {
    validate(form, spec);
    return true;
  } catch {
    return false;
  }
};
/** The text of one section, with its tags. */
const section = (html: string, id: string) => {
  const start = html.indexOf(`id="${id}"`);
  expect(start).toBeGreaterThan(0);
  return html.slice(start, html.indexOf("</section>", start));
};

describe("the stated limits are the ones that this repository enforces", () => {
  test("files, variables and secrets", () => {
    expect(app.files).toBe(MAX_MANIFEST_FILES);
    expect(app.fileListBytes).toBe(MAX_MANIFEST_BYTES);
    expect(app.fileBytes).toBe(MAX_ARTIFACT_FILE_BYTES);
    expect(app.staticBytes).toBe(MAX_ARTIFACT_TOTAL_BYTES);
    expect(app.varBytes).toBe(MAX_VAR_VALUE_BYTES);
    expect(app.secretBytes).toBe(MAX_SECRET_VALUE_BYTES);

    const code = {
      compatibilityDate: "2026-12-22",
      code: {
        manifest: {
          url: "https://dist.example.com/manifest.json",
          sha256: "a".repeat(64),
        },
      },
    };
    const names = (count: number) => Array.from({ length: count }, (_, index) => `NAME_${index}`);
    const vars = (count: number, value = "x") => ({
      ...code,
      vars: Object.fromEntries(names(count).map((name) => [name, value])),
    });
    expect(accepts(EDGE_V2_WORKER_FORM, vars(app.vars))).toBe(true);
    expect(accepts(EDGE_V2_WORKER_FORM, vars(app.vars + 1))).toBe(false);
    expect(accepts(EDGE_V2_WORKER_FORM, vars(1, "x".repeat(app.varBytes)))).toBe(true);
    expect(accepts(EDGE_V2_WORKER_FORM, vars(1, "x".repeat(app.varBytes + 1)))).toBe(false);
    const worker = edgeV2Forms().find((item) => item.form === EDGE_V2_WORKER_FORM);
    const secrets = (count: number) => () =>
      worker?.validate({ ...code, requiredSecrets: names(count) }, names(count).sort(), null);
    expect(secrets(app.secrets)).not.toThrow();
    expect(secrets(app.secrets + 1)).toThrow();
  });

  test("queues and schedules", () => {
    const { least, most, usual } = queue.retentionSeconds;
    const keep = (messageRetentionSeconds: number) =>
      accepts(EDGE_V2_QUEUE_FORM, { messageRetentionSeconds });
    expect([least - 1, least, most, most + 1].map(keep)).toEqual([false, true, true, false]);
    expect(validate(EDGE_V2_QUEUE_FORM, {}).messageRetentionSeconds).toBe(usual);

    const consumer = { queue: { resourceUid: "res_q" }, worker: { resourceUid: "res_w" } };
    for (const [field, highest] of [
      ["maxBatchSize", queue.batch.most],
      ["maxBatchTimeoutSeconds", queue.batchWaitSeconds.most],
      ["maxRetries", queue.retries.most],
      ["retryDelaySeconds", queue.retryDelayHours * 3_600],
    ] as const) {
      expect(accepts(EDGE_V2_QUEUE_CONSUMER_FORM, { ...consumer, [field]: highest })).toBe(true);
      expect(accepts(EDGE_V2_QUEUE_CONSUMER_FORM, { ...consumer, [field]: highest + 1 })).toBe(
        false,
      );
    }
    expect(validate(EDGE_V2_QUEUE_CONSUMER_FORM, consumer)).toMatchObject({
      maxBatchSize: queue.batch.usual,
      maxBatchTimeoutSeconds: queue.batchWaitSeconds.usual,
      maxRetries: queue.retries.usual,
    });

    const schedule = (cron: string) =>
      accepts(EDGE_V2_CRON_TRIGGER_FORM, { worker: { resourceUid: "res_w" }, cron });
    expect(schedule("* * * * *")).toBe(true);
    expect(schedule("* * * * * *")).toBe(false);
  });
});

test("both pages state every limit in its section", () => {
  const n = (value: number) => value.toLocaleString("en-US");
  const mib = (bytes: number) => `${n(bytes / 1_048_576)} MiB`;
  const kib = (bytes: number) => `${n(bytes / 1_024)} KiB`;
  const stated: Record<string, readonly string[]> = {
    account: [
      account.resources,
      account.workers,
      account.dataStores,
      account.schedules,
      account.monthlyUsd.most,
      account.unpaidUsd,
      account.requests.signIn,
      account.requests.address,
      account.requests.withoutSignInPerMinute,
      account.free.account,
      account.free.everyone,
      account.free.general,
      account.unrecorded.runs,
      account.unrecorded.cpuSeconds,
      account.unrecorded.appRuns,
      account.unrecorded.appCpuSeconds,
      account.exitGraceHours,
    ].map(n),
    deploy: [
      ...[app.codeBytes, app.fileBytes, app.staticBytes, app.fileListBytes].map(mib),
      ...[
        app.files,
        app.vars,
        app.varBytes,
        app.secrets,
        app.secretBytes,
        app.texts,
        app.databases,
        app.stores,
        app.buildMinutes,
      ].map(n),
      ...WORKER_MODULE_TYPES.map((type) => `<code>${type}</code>`),
    ],
    request: [
      request.cpuSeconds,
      request.chargedCpuSeconds,
      request.subrequests,
      request.memoryMb,
      request.perHour,
      request.freeStaticPerHour,
    ].map(n),
    databases: [
      ...[
        database.sizeGb,
        database.batchStatements,
        database.statementBytes,
        database.parameters,
        database.parallel,
        database.waiting,
        database.failedSeconds,
        database.migrationMinutes,
        database.earlierBatchStatements,
      ].map(n),
      kib(database.batchSqlBytes),
      kib(database.earlierBatchSqlBytes),
      mib(database.callBytes),
      mib(database.resultBytes),
    ],
    storage: [
      ...[
        store.parallel,
        store.waiting,
        store.waitSeconds,
        store.invalidCalls,
        store.invalidSeconds,
        store.invalidParallel,
        store.list,
        store.kvKeyBytes,
        store.kvMetadataBytes,
        store.kvExpirySeconds,
        store.bucketKeyBytes,
        store.bucketMetadataBytes,
        store.bucketDelete,
      ].map(n),
      ...[
        store.waitingBytes,
        store.kvValueBytes,
        store.kvHeldBytes,
        store.objectTestedBytes,
        store.objectUnknownBytes,
        store.objectConditionalBytes,
      ].map(mib),
      `${store.objectBytes / 1_024 ** 3} GiB`,
      kib(store.kvStepBytes),
    ],
    queues: [
      kib(queue.messageBytes),
      kib(queue.sendBytes),
      ...[
        queue.sendMessages,
        queue.waiting,
        queue.waitingGb,
        queue.retentionSeconds.least,
        queue.retentionSeconds.most / 86_400,
        queue.retentionSeconds.usual / 86_400,
        queue.delayHours,
        queue.batch.most,
        queue.retries.usual,
        queue.lookAgainMinutes,
        queue.lookAgainHours,
        background.runMinutes,
      ].map(n),
    ],
    schedules: [n(background.runMinutes)],
    actors: [mib(actor.exportBytes), n(app.actorClasses)],
    charges: [
      n(account.unrecorded.runs),
      n(database.failedSeconds),
      n(background.freeCpuMs),
      n(background.busyFreeCpuMs),
      kib(store.kvStepBytes),
      kib(store.kvEarlierStepBytes),
      kib(queue.stepBytes),
    ],
    differences: [mib(app.codeBytes), mib(app.staticBytes), n(app.texts), mib(actor.exportBytes)],
  };
  // A number stands alone: 16 is not found in 16,000.
  for (const html of Object.values(pages))
    for (const [id, values] of Object.entries(stated))
      for (const value of values)
        expect(section(html, id)).toMatch(
          new RegExp(`(?<![\\d,.])${RegExp.escape(value)}(?![\\d]|,\\d)`),
        );
  // One retry delay is stated for both uses.
  expect(queue.retryDelayHours).toBe(queue.delayHours);
});

test("the two languages have the same structure", () => {
  const shape = (html: string) => [...html.matchAll(/ id="([a-z]+)"|<tr>|<li>|<h[23]>/g)].join(" ");
  expect(shape(pages.ja)).toBe(shape(pages.en));
  const contents = (html: string) =>
    [...section(html, "about").matchAll(/href="#([a-z]+)"/g)].map((match) => match[1]);
  expect(contents(pages.en)).toEqual(contents(pages.ja));
  expect(contents(pages.en).length).toBe(10);
  for (const [locale, html] of Object.entries(pages)) {
    expect(html).toContain(`<html lang="${locale}">`);
    expect(html).toContain(`<link rel="canonical" href="https://takoserver.com/${locale}/limits">`);
    expect(html).not.toMatch(/undefined|NaN|\{account\}|\{forms\}|\[object/);
  }
});

test("the pages name no supplier, no internal part and no price", () => {
  for (const html of Object.values(pages)) {
    const text = html.slice(html.indexOf("<main"), html.indexOf("<footer"));
    expect(text).not.toMatch(/Cloudflare|D1|R2|Fly\.io|Durable|Neon|Stripe|\$0|runner|isolate/);
  }
});
