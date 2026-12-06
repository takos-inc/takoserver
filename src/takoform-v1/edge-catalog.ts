// Exact strings declared by the Edge Forms and Edge Meters 1.0.0 specifications.
// A single trailing slash is permitted by takoform.com/v1 ExactUrl (Core §3).
export const EDGE_FORM_URLS = Object.freeze({
  ActorNamespace: "https://edge.forms.takoform.com/forms/ActorNamespace/1.0.0/",
  AtLeastOnceQueue: "https://edge.forms.takoform.com/forms/AtLeastOnceQueue/1.0.0/",
  Container: "https://edge.forms.takoform.com/forms/Container/1.0.0/",
  DurableWorkflow: "https://edge.forms.takoform.com/forms/DurableWorkflow/1.0.0/",
  EdgeKVNamespace: "https://edge.forms.takoform.com/forms/EdgeKVNamespace/1.0.0/",
  ModuleWorker: "https://edge.forms.takoform.com/forms/ModuleWorker/1.0.0/",
  ObjectBucket: "https://edge.forms.takoform.com/forms/ObjectBucket/1.0.0/",
  QueueConsumer: "https://edge.forms.takoform.com/forms/QueueConsumer/1.0.0/",
  SQLiteDatabase: "https://edge.forms.takoform.com/forms/SQLiteDatabase/1.0.0/",
  SQLiteMigrationApplication:
    "https://edge.forms.takoform.com/forms/SQLiteMigrationApplication/1.0.0/",
  SQLiteMigrationSet: "https://edge.forms.takoform.com/forms/SQLiteMigrationSet/1.0.0/",
  StaticAssetBundle: "https://edge.forms.takoform.com/forms/StaticAssetBundle/1.0.0/",
  WorkerBundle: "https://edge.forms.takoform.com/forms/WorkerBundle/1.0.0/",
  WorkerCronTrigger: "https://edge.forms.takoform.com/forms/WorkerCronTrigger/1.0.0/",
  WorkerCustomDomain: "https://edge.forms.takoform.com/forms/WorkerCustomDomain/1.0.0/",
  WorkerDeployment: "https://edge.forms.takoform.com/forms/WorkerDeployment/1.0.0/",
  WorkerEndpoint: "https://edge.forms.takoform.com/forms/WorkerEndpoint/1.0.0/",
  WorkerVersion: "https://edge.forms.takoform.com/forms/WorkerVersion/1.0.0/",
} as const);

export const EDGE_METER_URLS = Object.freeze({
  "worker-requests": "https://edge.forms.takoform.com/meters/worker-requests/1.0.0",
  "worker-cpu-ms": "https://edge.forms.takoform.com/meters/worker-cpu-ms/1.0.0",
  "egress-bytes": "https://edge.forms.takoform.com/meters/egress-bytes/1.0.0",
  "kv-reads": "https://edge.forms.takoform.com/meters/kv-reads/1.0.0",
  "kv-writes": "https://edge.forms.takoform.com/meters/kv-writes/1.0.0",
  "kv-deletes": "https://edge.forms.takoform.com/meters/kv-deletes/1.0.0",
  "kv-lists": "https://edge.forms.takoform.com/meters/kv-lists/1.0.0",
  "kv-storage-byte-seconds": "https://edge.forms.takoform.com/meters/kv-storage-byte-seconds/1.0.0",
  "bucket-class-a-ops": "https://edge.forms.takoform.com/meters/bucket-class-a-ops/1.0.0",
  "bucket-class-b-ops": "https://edge.forms.takoform.com/meters/bucket-class-b-ops/1.0.0",
  "bucket-storage-byte-seconds":
    "https://edge.forms.takoform.com/meters/bucket-storage-byte-seconds/1.0.0",
  "sqlite-rows-read": "https://edge.forms.takoform.com/meters/sqlite-rows-read/1.0.0",
  "sqlite-rows-written": "https://edge.forms.takoform.com/meters/sqlite-rows-written/1.0.0",
  "sqlite-storage-byte-seconds":
    "https://edge.forms.takoform.com/meters/sqlite-storage-byte-seconds/1.0.0",
  "queue-operations": "https://edge.forms.takoform.com/meters/queue-operations/1.0.0",
  "actor-requests": "https://edge.forms.takoform.com/meters/actor-requests/1.0.0",
  "actor-duration-ms": "https://edge.forms.takoform.com/meters/actor-duration-ms/1.0.0",
  "actor-storage-byte-seconds":
    "https://edge.forms.takoform.com/meters/actor-storage-byte-seconds/1.0.0",
  "workflow-steps": "https://edge.forms.takoform.com/meters/workflow-steps/1.0.0",
  "container-vcpu-ms": "https://edge.forms.takoform.com/meters/container-vcpu-ms/1.0.0",
  "container-memory-mib-seconds":
    "https://edge.forms.takoform.com/meters/container-memory-mib-seconds/1.0.0",
  "container-egress-bytes": "https://edge.forms.takoform.com/meters/container-egress-bytes/1.0.0",
  "container-image-storage-byte-seconds":
    "https://edge.forms.takoform.com/meters/container-image-storage-byte-seconds/1.0.0",
} as const);

export type EdgeFormKind = keyof typeof EDGE_FORM_URLS;
export type EdgeFormUrl = (typeof EDGE_FORM_URLS)[EdgeFormKind];
export type EdgeMeterSlug = keyof typeof EDGE_METER_URLS;
export type EdgeMeterUrl = (typeof EDGE_METER_URLS)[EdgeMeterSlug];

const hostedPricingMeters = {
  "wfp.requests": "worker-requests",
  "workers.requests": "worker-requests",
  "wfp.cpu-ms": "worker-cpu-ms",
  "workers.cpu-ms": "worker-cpu-ms",
  "d1.rows-read": "sqlite-rows-read",
  "d1.rows-written": "sqlite-rows-written",
  "d1.storage": "sqlite-storage-byte-seconds",
  "r2.storage": "bucket-storage-byte-seconds",
  "r2.class-a": "bucket-class-a-ops",
  "r2.class-b": "bucket-class-b-ops",
  "kv.read": "kv-reads",
  "kv.write": "kv-writes",
  "kv.delete": "kv-deletes",
  "kv.list": "kv-lists",
  "kv.storage": "kv-storage-byte-seconds",
  egress: "egress-bytes",
  "queue.operations": "queue-operations",
  "actor.requests": "actor-requests",
  "actor.duration-ms": "actor-duration-ms",
  "actor.storage": "actor-storage-byte-seconds",
  "workflow.steps": "workflow-steps",
  "container.cpu": "container-vcpu-ms",
  "container.memory": "container-memory-mib-seconds",
  "container.egress": "container-egress-bytes",
  "container.image-storage": "container-image-storage-byte-seconds",
} as const satisfies Record<string, EdgeMeterSlug>;

/** Maps the price's subject. Its quantity and unit still require explicit conversion. */
export function edgeMeterForPricingKey(key: string): EdgeMeterUrl | undefined {
  if (!Object.hasOwn(hostedPricingMeters, key)) return undefined;
  return EDGE_METER_URLS[hostedPricingMeters[key as keyof typeof hostedPricingMeters]];
}
