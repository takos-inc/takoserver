import type { Job } from "../src/core/model.ts";
import { localKvTarget } from "../src/edge/kv-target.ts";
import { EDGE_KV_NAMESPACE_FORM } from "../src/edge/storage-forms.ts";
import type { Store } from "../src/storage/transaction.ts";

const name = "データ/\u0000 🍵";
const value = Uint8Array.from({ length: 65_537 }, (_, i) => (i * 67) % 251);
const org = "kv-recovery";
const create: Job = {
  organization: org,
  resourceUid: "sample",
  form: EDGE_KV_NAMESPACE_FORM,
  operationId: "kv-create",
  action: "create",
  generation: 1,
  spec: {},
};
const drop: Job = { ...create, operationId: "kv-remove", action: "delete", generation: 2 };

export async function kvRecovery(store: Store, step: "seed" | "resume") {
  const target = localKvTarget({ store, organization: org, cleanupRows: 1 });
  const bucket = target.binding(org, create.resourceUid, () => {});
  if (step === "seed") {
    if ((await target.execute(create, {})).status !== "succeeded")
      throw new Error("KV create failed");
    await bucket.put(name, value, { metadata: { label: "sample" } });
    await bucket.put("other", "hello");
    const page = await bucket.list({ limit: 1 });
    if (page.keys[0]?.name !== "other" || page.listComplete || !page.cursor)
      throw new Error("KV cursor missing");
    await bucket.put("saved", page.cursor);
    return;
  }
  if ((await target.reconcile(create)).status !== "succeeded")
    throw new Error("KV receipt missing");
  const stored = await bucket.getWithMetadata(name);
  if (
    !stored ||
    stored.value.byteLength !== value.length ||
    stored.metadata?.label !== "sample" ||
    !new Uint8Array(stored.value).every((byte, i) => byte === value[i])
  )
    throw new Error("KV value mismatch after restart");
  const cursor = new TextDecoder().decode((await bucket.get("saved"))!);
  const page = await bucket.list({ cursor });
  if (page.keys.at(-1)?.name !== name || !page.listComplete) throw new Error("KV cursor mismatch");
  if ((await target.execute(drop, {})).status !== "unknown")
    throw new Error("KV deletion should require paging");
  for (let i = 0; i < 20; i++) if ((await target.reconcile(drop)).status === "succeeded") return;
  throw new Error("KV deletion could not finish");
}
