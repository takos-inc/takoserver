import { expect, test } from "bun:test";
import { Host, HostKeys, type Target } from "../src/index.ts";
import { get, scan, put, remove } from "../src/storage/transaction.ts";
import {
  type OfflineBundleOwner,
  withBundleReleases,
  reclaimStoppedBundles,
} from "../src/edge/bundle-releases.ts";
import { staticForms, STATIC_ASSET_BUNDLE_FORM } from "../src/edge/static-forms.ts";
import { workerBundleForm, WORKER_BUNDLE_FORM } from "../src/edge/worker-bundle.ts";
import { memoryStore } from "./memory.ts";
import { operation, key } from "./host-contract.ts";

const scope = { organization: "org", prefix: "offline/org" };
const org = scope.organization;
const actor = { organization: org, actor: "maintainer", sessionId: null };
const assets = "a".repeat(64);
const file = "b".repeat(64);
const worker = "c".repeat(64);
const response = { deletedManifests: 1, deletedBlobs: 2, sharedBlobs: 0 };
const payload = (manifestSha256: string) => ({ manifestSha256, fileSha256: [file] });
async function fixture() {
  const store = memoryStore();
  const host = new Host({
    store,
    keys: await HostKeys.fromBytes(new Uint8Array(32).fill(3), new Uint8Array(32).fill(4)),
    capacity: 64,
    forms: [...staticForms, workerBundleForm].map((f) =>
      withBundleReleases({ ...f, listed: true }, scope.prefix),
    ),
    authorize: function* () {
      yield* get("test", "user");
      return { write: true, billing: true };
    },
  });
  const when = new Date().toISOString();
  const observation = (observed = {}) => ({ observed, output: {}, observedAt: when });
  const target: Target = {
    async execute(job) {
      const module = job.form === WORKER_BUNDLE_FORM;
      const path = module ? "src/index.mjs" : "index.html";
      return {
        status: "succeeded",
        observation: observation(
          job.action === "delete"
            ? {}
            : {
                manifestSha256: module ? worker : assets,
                fileCount: 1,
                totalBytes: 2,
                ...(module ? { entrypoint: path } : {}),
                files: [
                  {
                    path,
                    byteSize: 2,
                    sha256: file,
                    mediaType: module ? "application/javascript+module" : "text/html",
                  },
                ],
              },
        ),
      };
    },
    reconcile: async (job) => target.execute(job, {}),
    observe: async () => observation(),
  };
  const install = async (name: string, module = false) => {
    const op = operation(
      await host.mutate(actor, key(`create-${name}`), {
        action: "create",
        body: {
          name,
          form: module ? WORKER_BUNDLE_FORM : STATIC_ASSET_BUNDLE_FORM,
          spec: {
            artifact: {
              url: "https://assets.example/manifest.json",
              sha256: module ? worker : assets,
            },
          },
        },
      }),
    );
    await host.dispatch(org, op.id, target);
    expect((await host.operation(actor, op.id)).status).toBe("succeeded");
    return op.resourceUid;
  };
  const beginDelete = async (uid: string) =>
    operation(
      await host.mutate(actor, key(`delete-${uid}`), { action: "delete", uid, generation: 1 }),
    );
  const drop = async (uid: string) => {
    const op = await beginDelete(uid);
    await host.dispatch(org, op.id, target);
    expect((await host.operation(actor, op.id)).status).toBe("succeeded");
  };
  let offline = false;
  const calls: unknown[] = [];
  const owner: OfflineBundleOwner = {
    management: store,
    storage: {
      async reclaimReleased(plan) {
        expect(offline).toBe(true);
        calls.push(plan);
        return response;
      },
    },
    async withStoppedNamespace(bound, work) {
      expect(bound).toEqual(scope);
      offline = true;
      try {
        return await work();
      } finally {
        offline = false;
      }
    },
  };
  const collect = () => reclaimStoppedBundles(scope, owner);
  return { store, host, target, install, beginDelete, drop, collect, owner, calls };
}

test("a successful delete preserves its own file list and both kinds of live owner across restart", async () => {
  const f = await fixture();
  const one = await f.install("one");
  const two = await f.install("two");
  const script = await f.install("script", true);
  // Even a later refresh that cannot see the bytes cannot erase custody.
  await f.host.read(actor, one, f.target);
  await f.drop(one);
  expect((await f.collect()).acknowledged).toBe(1);
  expect(f.calls).toEqual([
    { prefix: scope.prefix, retained: [assets, worker], released: [payload(assets)] },
  ]);
  await f.drop(two);
  await f.drop(script);
  const failing = {
    ...f.owner,
    storage: {
      async reclaimReleased(plan: Parameters<typeof f.owner.storage.reclaimReleased>[0]) {
        await f.owner.storage.reclaimReleased(plan);
        throw new Error("reply lost");
      },
    },
  };
  await expect(reclaimStoppedBundles(scope, failing)).rejects.toThrow("reply lost");
  expect((await f.collect()).acknowledged).toBe(2);
  expect(f.calls[1]).toEqual(f.calls[2]);
  expect(f.calls[2]).toEqual({
    prefix: scope.prefix,
    retained: [],
    released: expect.arrayContaining([payload(assets), payload(worker)]),
  });
  expect((await f.collect()).acknowledged).toBe(0);
  expect(f.calls.length).toBe(3);
});

test("unsettled delivery, failed deletion and a refused maintenance window never call the storage writer", async () => {
  const f = await fixture();
  const one = await f.install("unknown");
  const op = await f.beginDelete(one);
  await expect(f.collect()).rejects.toThrow();
  await f.host.dispatch(org, op.id, {
    ...f.target,
    async execute() {
      return { status: "unknown" };
    },
  });
  await expect(f.collect()).rejects.toThrow();
  await f.host.dispatch(org, op.id, {
    ...f.target,
    async reconcile() {
      return { status: "failed", effect: "none", fenced: true };
    },
  });
  expect((await f.host.operation(actor, op.id)).status).toBe("failed");
  expect((await f.collect()).acknowledged).toBe(0);
  await f.drop(await f.install("withdrawn"));
  await expect(
    reclaimStoppedBundles(scope, {
      ...f.owner,
      async withStoppedNamespace() {
        throw new Error("still serving");
      },
    }),
  ).rejects.toThrow("still serving");
  await expect(
    reclaimStoppedBundles(
      { ...scope, prefix: "other" },
      { ...f.owner, withStoppedNamespace: (_, work) => work() },
    ),
  ).rejects.toThrow("Inconsistent bundle custody");
  expect(f.calls).toEqual([]);
  expect((await f.collect()).acknowledged).toBe(1);
  expect(f.calls[0]).toEqual({
    prefix: scope.prefix,
    retained: [assets],
    released: [payload(assets)],
  });
});

test("collection refuses inconsistent inventory and does not infer release from absence", async () => {
  const f = await fixture();
  const uid = await f.install("one");
  await f.drop(uid);
  await f.store.transact(org, () => put("metadata", "live", 1));
  await expect(f.collect()).rejects.toThrow();
  await f.store.transact(org, () => put("metadata", "live", 0));
  await f.store.transact(org, () => put("reference", `${uid}:late`, true));
  await expect(f.collect()).rejects.toThrow();
  expect(f.calls).toHaveLength(0);
  await f.store.transact(org, () => remove("reference", `${uid}:late`));
  expect((await f.collect()).acknowledged).toBe(1);
  expect(
    await f.store.transact(org, () => scan("edge-bundle-release-v1", "", null, 1)),
  ).toHaveLength(0);
});

test("release receipts advance in bounded pages even when many UIDs share one digest", async () => {
  const f = await fixture();
  for (let i = 0; i < 11; i++) await f.drop(await f.install(`bundle-${i}`));
  expect((await f.collect()).acknowledged).toBe(8);
  expect((await f.collect()).acknowledged).toBe(3);
  expect((await f.collect()).acknowledged).toBe(0);
});

test("a damaged release cannot name extra files even after its marker was removed", async () => {
  const f = await fixture();
  const uid = await f.install("gone");
  await f.drop(uid);
  await f.store.transact(org, function* () {
    const bucket = "edge-bundle-release-v1";
    const saved = yield* get<{ record: { fileSha256: string[] } }>(bucket, uid);
    if (!saved) throw new Error("missing receipt");
    saved.record.fileSha256.push("f".repeat(64));
    yield* put(bucket, uid, saved);
  });
  await expect(f.collect()).rejects.toThrow("Inconsistent bundle custody");
  expect(f.calls).toHaveLength(0);
});

test("a surviving owner with a missing resource stops reclamation even when the live counter also drifted", async () => {
  const f = await fixture();
  const stillOwned = await f.install("retained");
  await f.drop(await f.install("other"));
  await f.store.transact(org, function* () {
    yield* remove("resource", stillOwned);
    yield* put("metadata", "live", 0);
  });
  await expect(f.collect()).rejects.toThrow("Inconsistent bundle custody");
  expect(f.calls).toHaveLength(0);
});
