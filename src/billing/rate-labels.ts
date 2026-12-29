import {
  EDGE_V2_FORM_URLS,
  EDGE_V2_KV_NAMESPACE_FORM,
  EDGE_V2_QUEUE_CONSUMER_FORM,
  EDGE_V2_QUEUE_FORM,
  EDGE_V2_SQLITE_DATABASE_FORM,
  EDGE_V2_SQLITE_MIGRATION_FORM,
} from "../edge-v2/catalog.ts";
import { edgeV2MeterDefinition } from "../edge-v2/meters.ts";

const edgeFormNames: Record<string, string> = {
  Worker: "Worker（アプリ）",
  SQLiteDatabase: "SQLite データベース",
  SQLiteMigration: "SQLite マイグレーション",
  KVNamespace: "KV ストレージ",
  ObjectBucket: "オブジェクトストレージ",
  Queue: "キュー",
  QueueConsumer: "キュー処理",
  CronTrigger: "定期実行",
  ActorNamespace: "Actor",
  Container: "コンテナ",
};
const edgeMeterNames: Record<string, { label: string; unit: string }> = {
  "edge-requests": { label: "リクエスト", unit: "回" },
  "compute-cpu-ms": { label: "CPU 使用時間", unit: "ミリ秒" },
  "container-milli-vcpu-seconds": { label: "コンテナ CPU 使用量", unit: "ミリ vCPU 秒" },
  "container-memory-mib-seconds": { label: "コンテナメモリ使用量", unit: "MiB 秒" },
  "actor-active-mib-seconds": { label: "Actor メモリ使用量", unit: "MiB 秒" },
  "storage-byte-seconds": { label: "保存容量と時間", unit: "バイト秒" },
  "storage-reads": { label: "ストレージ読取", unit: "回" },
  "storage-writes": { label: "ストレージ書込", unit: "回" },
  "egress-bytes": { label: "外向き転送量", unit: "バイト" },
};
export function edgeFormName(form: string): string | undefined {
  if (!EDGE_V2_FORM_URLS.some((known) => known === form)) return undefined;
  const name = /\/forms\/([^/]+)\/2\.0\.0\/$/.exec(form)?.[1];
  return name ? edgeFormNames[name] : undefined;
}
export function edgeMeterName(
  form: string,
  meter: string,
): { label: string; unit: string } | undefined {
  const definition = edgeV2MeterDefinition(meter);
  if (!definition?.forms.includes(form)) return undefined;
  if (definition.slug === "storage-reads" || definition.slug === "storage-writes") {
    const read = definition.slug === "storage-reads";
    if (form === EDGE_V2_SQLITE_DATABASE_FORM)
      return { label: read ? "読み取った行" : "書き込んだ行", unit: "行" };
    if (form === EDGE_V2_SQLITE_MIGRATION_FORM)
      return { label: read ? "マイグレーションの読取" : "マイグレーションの書込", unit: "単位" };
    if (form === EDGE_V2_KV_NAMESPACE_FORM)
      return { label: read ? "KV データの読取" : "KV データの書込", unit: "単位（各4 KiB）" };
    if (form === EDGE_V2_QUEUE_FORM || form === EDGE_V2_QUEUE_CONSUMER_FORM)
      return {
        label: read ? "キューデータの読取" : "キューデータの書込",
        unit: "単位（各64 KiB）",
      };
  }
  return edgeMeterNames[definition.slug];
}
function japaneseQuantity(quantity: string): string {
  const value = BigInt(quantity);
  if (value % 100_000_000n === 0n) return `${value / 100_000_000n}億`;
  if (value % 10_000n === 0n) return `${value / 10_000n}万`;
  return new Intl.NumberFormat("ja-JP").format(value);
}
export function edgeQuantity(quantity: string, meter: string, unit: string): string {
  if (edgeV2MeterDefinition(meter)?.slug === "storage-byte-seconds") {
    // The meter is byte-seconds. A GB-month label is exact only for 30 days
    // of decimal GB, not for an arbitrary quantity or calendar month.
    const gb30 = 1_000_000_000n * 30n * 24n * 60n * 60n;
    const value = BigInt(quantity);
    if (value >= gb30 && value % gb30 === 0n) return `${value / gb30} GB・30日`;
  }
  return `${japaneseQuantity(quantity)}${unit}`;
}
