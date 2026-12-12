import { createHash } from "node:crypto";
import { Host, HostKeys, type Operation, type Target } from "../src/index.ts";
import type { Document } from "../src/core/json.ts";
import { get } from "../src/storage/transaction.ts";
import {
  createApplicationCatalog,
  createFetchTarget,
  deliverServingAccess,
  type FetchPlan,
  type FetchTargetOptions,
  type StaticPlane,
  type VersionExports,
} from "../src/edge/index.ts";
import {
  MODULE_WORKER_FORM,
  STATIC_ASSET_BUNDLE_FORM,
  WORKER_VERSION_FORM,
  WORKER_ENDPOINT_FORM,
  WORKER_DEPLOYMENT_FORM,
} from "../src/edge/static-forms.ts";
import { WORKER_BUNDLE_FORM } from "../src/edge/worker-bundle.ts";
import { memoryStore } from "./memory.ts";
import { MemoryStorage } from "./asset-storage.ts";

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const unreachable = async (): Promise<never> => {
  throw new Error("Unexpected fixture call");
};
export const ref = (resourceUid: string) => ({ resourceUid });
export const binding = (name: string, uid: string) => ({ name, resource: ref(uid) });
export const distribution = (uid: string, versions: string[]) => ({
  worker: ref(uid),
  versions: versions.map((id, i) => ({
    workerVersion: ref(id),
    weight: i === 0 ? 10000 - (versions.length - 1) : 1,
  })),
});
export const organization = "application-owner";
export const principal = { organization, actor: "owner", sessionId: null };
type Ports = Partial<
  Pick<
    FetchTargetOptions,
    "queue" | "consumer" | "cron" | "workflow" | "actor" | "customDomain" | "prepared" | "lifecycle"
  >
>;
export type FixturePlane = StaticPlane & { now: () => number };
export const clockStart = Date.UTC(2026, 11, 12, 11, 59, 59);
export const compiler = (plan: FetchPlan): VersionExports => ({
  fingerprint: plan.fingerprint,
  handlers: plan.spec.handlers as string[],
  actorClasses: [],
  workflowClasses: [],
  closureSha256: digest(plan.fingerprint),
  implementationSha256: digest("test-compiler-v1"),
});
export async function applicationFixture(
  options?: (plane: FixturePlane, reservations: ReturnType<typeof memoryStore>) => Ports,
  policy?: {
    sensitive?: boolean;
    temporaryInputSeconds?: number;
    operationTimeoutSeconds?: number;
  },
) {
  let at = clockStart;
  const now = () => at;
  const management = memoryStore(),
    reservations = memoryStore();
  const plane = {
    selector: memoryStore(),
    partition: "selector",
    now,
    storage: new MemoryStorage(),
  };
  const blocked: Target = { execute: unreachable, reconcile: unreachable, observe: unreachable };
  const manifests = new Map<string, string>();
  function artifact(kind: "module" | "assets", path: string, content: string) {
    const sha256 = digest(content);
    const url = "https://artifacts.example.invalid/" + sha256 + "/" + path;
    const files = [
      {
        path,
        url,
        sha256,
        mediaType: kind === "module" ? "application/javascript+module" : "text/html",
      },
    ];
    const manifest = JSON.stringify(kind === "module" ? { entrypoint: path, files } : { files });
    const id = digest(manifest);
    const origin = "https://artifacts.example.invalid/" + sha256 + "/manifest.json";
    manifests.set(url, content);
    manifests.set(origin, manifest);
    return { artifact: { url: origin, sha256: id } };
  }
  const target = createFetchTarget({
    ...plane,
    organization,
    ready: async () => true,
    sqlite: blocked,
    requireServingLease: true,
    prepared: async (plan) => compiler(plan),
    suffix: "apps.example.invalid",
    source: {
      async admit() {
        return "public";
      },
      async request(url) {
        const body = manifests.get(url.href);
        if (!body) throw new Error("Unknown fixture artifact");
        return new Response(body);
      },
    },
    ...options?.(plane, reservations),
  });
  const host = new Host({
    store: management,
    domainReservations: reservations,
    capacity: 300,
    clock: now,
    keys: await HostKeys.fromBytes(new Uint8Array(32).fill(3), new Uint8Array(32).fill(7)),
    forms: createApplicationCatalog({ sensitive: policy?.sensitive }).map((form) => ({
      ...form,
      listed: true,
    })),
    temporaryInputSeconds: policy?.temporaryInputSeconds,
    operationTimeoutSeconds: policy?.operationTimeoutSeconds,
    authorize: function* () {
      yield* get("fixture", "grants");
      return { write: true, billing: true };
    },
  });
  const accept = async (form: string, spec: Document) => {
    const result = await host.mutate(principal, crypto.randomUUID(), {
      action: "create",
      body: { form, spec, name: "item-" + crypto.randomUUID() },
    });
    if (result.status === 204) throw new Error("Missing create");
    return result.body;
  };
  const dispatch = (op: Operation) => host.dispatch(organization, op.id, target);
  const settle = async (op: Operation) => {
    const result = await dispatch(op);
    if (result?.status !== "succeeded")
      throw new Error("Unexpected outcome " + JSON.stringify(result));
    return op.resourceUid;
  };
  const install = async (form: string, spec: Document) => settle(await accept(form, spec));
  const remove = async (uid: string, generation = 1) => {
    const result = await host.mutate(principal, crypto.randomUUID(), {
      action: "delete",
      uid,
      generation,
    });
    if (result.status === 204) throw new Error("Missing delete");
    return settle(result.body);
  };
  const revise = async (uid: string, spec: Document, generation = 1) => {
    const result = await host.mutate(principal, crypto.randomUUID(), {
      action: "update",
      uid,
      generation,
      body: { spec, force: true },
    });
    if (result.status === 204) throw new Error("Unexpected unchanged");
    return result.body;
  };
  const module = await install(
    WORKER_BUNDLE_FORM,
    artifact("module", "index.mjs", "export default {fetch(){return new Response('ok')}};"),
  );
  const assets = await install(
    STATIC_ASSET_BUNDLE_FORM,
    artifact("assets", "index.html", "app-shell"),
  );
  const newWorker = () => install(MODULE_WORKER_FORM, {});
  const version = (uid: string, extra: Document = {}) =>
    install(WORKER_VERSION_FORM, {
      worker: ref(uid),
      bundle: ref(module),
      handlers: ["fetch"],
      ...extra,
    });
  const deploy = (uid: string, ...versions: string[]) =>
    install(WORKER_DEPLOYMENT_FORM, distribution(uid, versions));
  const endpoint = async (uid: string) => {
    const endpointUid = await install(WORKER_ENDPOINT_FORM, { worker: ref(uid) });
    return (await host.read(principal, endpointUid)).output.url as string;
  };
  const scope = (workerUid: string) => ({ organization, workerUid, allowanceId: "runtime" });
  const grant = (uid: string, deploymentUid: string, generation = 1, sequence = generation) =>
    deliverServingAccess(
      { ...plane, ...scope(uid) },
      { ...scope(uid), deploymentUid, generation, sequence, issuedAt: at, expiresAt: at + 60_000 },
    );
  const stop = (uid: string, sequence = 10) =>
    deliverServingAccess({ ...plane, ...scope(uid) }, { ...scope(uid), sequence, stoppedAt: at });
  return {
    host,
    management,
    target,
    plane,
    accept,
    dispatch,
    settle,
    install,
    remove,
    revise,
    newWorker,
    module,
    assets,
    version,
    deploy,
    endpoint,
    grant,
    stop,
    advance: (ms: number) => {
      at += ms;
    },
  };
}
