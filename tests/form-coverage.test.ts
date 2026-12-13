import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "bun:test";
import { createApplicationCatalog } from "../src/edge/index.ts";

// URL identity is pinned to the 18 Form 1.0.0 entries in
// takoform-forms fda21a944123654a533a15865d69a72231ec7298.
const coverage = [
  {
    url: "https://edge.forms.takoform.com/forms/ActorNamespace/1.0.0/",
    application: true,
    source: "src/edge/actor-form.ts",
    tests: [
      "tests/actor-form.test.ts",
      "tests/actor-binding.test.ts",
      "tests/actor-admission.test.ts",
      "tests/actor-runtime.ts",
      "tests/actor-service.ts",
    ],
    docs: ["docs/actor.md"],
  },
  {
    url: "https://edge.forms.takoform.com/forms/AtLeastOnceQueue/1.0.0/",
    application: true,
    source: "src/edge/queue-forms.ts",
    tests: [
      "tests/queue-forms.test.ts",
      "tests/queue-target.test.ts",
      "tests/event-runtime.test.ts",
      "tests/event-scheduler.test.ts",
    ],
    docs: ["docs/queue.md"],
  },
  {
    url: "https://edge.forms.takoform.com/forms/Container/1.0.0/",
    application: false,
    source: "src/edge/container-form.ts",
    tests: [
      "tests/container-form.test.ts",
      "tests/container-binding.test.ts",
      "tests/container-target.test.ts",
    ],
    docs: ["docs/container.md", "docs/local-container.md"],
  },
  {
    url: "https://edge.forms.takoform.com/forms/DurableWorkflow/1.0.0/",
    application: true,
    source: "src/edge/workflow-forms.ts",
    tests: [
      "tests/workflow-target.test.ts",
      "tests/event-runtime.test.ts",
      "tests/event-scheduler.test.ts",
    ],
    docs: ["docs/workflow.md"],
  },
  {
    url: "https://edge.forms.takoform.com/forms/EdgeKVNamespace/1.0.0/",
    application: true,
    source: "src/edge/storage-forms.ts",
    tests: ["tests/storage-forms.test.ts", "tests/kv-target.test.ts"],
    docs: ["docs/fetch-forms.md"],
  },
  {
    url: "https://edge.forms.takoform.com/forms/ModuleWorker/1.0.0/",
    application: true,
    source: "src/edge/static-forms.ts",
    tests: ["tests/static-forms.test.ts", "tests/static-journey.test.ts"],
    docs: ["docs/application-runtime.md"],
  },
  {
    url: "https://edge.forms.takoform.com/forms/ObjectBucket/1.0.0/",
    application: true,
    source: "src/edge/storage-forms.ts",
    tests: [
      "tests/storage-forms.test.ts",
      "tests/bucket-input.test.ts",
      "tests/bucket-target.test.ts",
    ],
    docs: ["docs/object-bucket.md"],
  },
  {
    url: "https://edge.forms.takoform.com/forms/QueueConsumer/1.0.0/",
    application: true,
    source: "src/edge/queue-forms.ts",
    tests: [
      "tests/queue-forms.test.ts",
      "tests/queue-target.test.ts",
      "tests/event-runtime.test.ts",
      "tests/event-scheduler.test.ts",
    ],
    docs: ["docs/queue.md"],
  },
  {
    url: "https://edge.forms.takoform.com/forms/SQLiteDatabase/1.0.0/",
    application: true,
    source: "src/sqlite/forms.ts",
    tests: ["tests/sqlite-forms.test.ts", "tests/sqlite-target.ts"],
    docs: ["docs/sqlite-forms.md"],
  },
  {
    url: "https://edge.forms.takoform.com/forms/SQLiteMigrationApplication/1.0.0/",
    application: true,
    source: "src/sqlite/forms.ts",
    tests: ["tests/sqlite-forms.test.ts", "tests/sqlite-migrations.ts"],
    docs: ["docs/sqlite-forms.md"],
  },
  {
    url: "https://edge.forms.takoform.com/forms/SQLiteMigrationSet/1.0.0/",
    application: true,
    source: "src/sqlite/forms.ts",
    tests: ["tests/sqlite-forms.test.ts", "tests/sqlite-migrations.ts"],
    docs: ["docs/sqlite-forms.md"],
  },
  {
    url: "https://edge.forms.takoform.com/forms/StaticAssetBundle/1.0.0/",
    application: true,
    source: "src/edge/static-forms.ts",
    tests: ["tests/static-forms.test.ts", "tests/assets.test.ts"],
    docs: ["docs/application-runtime.md"],
  },
  {
    url: "https://edge.forms.takoform.com/forms/WorkerBundle/1.0.0/",
    application: true,
    source: "src/edge/worker-bundle.ts",
    tests: ["tests/worker-bundle.test.ts"],
    docs: ["docs/worker-bundle.md"],
  },
  {
    url: "https://edge.forms.takoform.com/forms/WorkerCronTrigger/1.0.0/",
    application: true,
    source: "src/edge/cron-runtime.ts",
    tests: [
      "tests/cron-runtime.test.ts",
      "tests/cron-schedule.test.ts",
      "tests/event-runtime.test.ts",
      "tests/event-scheduler.test.ts",
    ],
    docs: ["docs/cron.md"],
  },
  {
    url: "https://edge.forms.takoform.com/forms/WorkerCustomDomain/1.0.0/",
    application: true,
    source: "src/edge/custom-domain.ts",
    tests: ["tests/custom-domain.test.ts", "tests/domain-ingress.test.ts"],
    docs: ["docs/custom-domain.md"],
  },
  {
    url: "https://edge.forms.takoform.com/forms/WorkerDeployment/1.0.0/",
    application: true,
    source: "src/edge/static-forms.ts",
    tests: ["tests/static-forms.test.ts", "tests/deployment-retirement.test.ts"],
    docs: ["docs/application-runtime.md"],
  },
  {
    url: "https://edge.forms.takoform.com/forms/WorkerEndpoint/1.0.0/",
    application: true,
    source: "src/edge/static-forms.ts",
    tests: ["tests/static-forms.test.ts", "tests/application-ingress.test.ts"],
    docs: ["docs/application-runtime.md"],
  },
  {
    url: "https://edge.forms.takoform.com/forms/WorkerVersion/1.0.0/",
    application: true,
    source: "src/edge/static-forms.ts",
    tests: [
      "tests/static-forms.test.ts",
      "tests/fetch-forms.test.ts",
      "tests/version-inputs.test.ts",
      "tests/application-ingress.test.ts",
    ],
    docs: ["docs/fetch-forms.md", "docs/application-runtime.md"],
  },
] as const;

const expectedUrls = coverage.map(({ url }) => url).sort();

test("the frozen Form 1.0.0 set is declared locally and remains hidden from discovery", () => {
  const application = createApplicationCatalog();
  const withContainer = createApplicationCatalog({ container: true });
  const applicationUrls = application.map(({ form }) => form).sort();
  const allUrls = withContainer.map(({ form }) => form).sort();

  expect(coverage).toHaveLength(18);
  expect(new Set(expectedUrls).size).toBe(18);
  expect(allUrls).toEqual(expectedUrls);
  expect(applicationUrls).toEqual(
    coverage
      .filter(({ application: included }) => included)
      .map(({ url }) => url)
      .sort(),
  );
  expect(withContainer.every(({ listed }) => listed === false)).toBe(true);
  expect(application.every(({ listed }) => listed === false)).toBe(true);
});

test("each Form coverage reference points to a local source, test, or document", () => {
  for (const entry of coverage) {
    for (const path of [entry.source, ...entry.tests, ...entry.docs]) {
      expect(existsSync(resolve(import.meta.dir, "..", path)), `${entry.url}: ${path}`).toBe(true);
    }
  }
});
