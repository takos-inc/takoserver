import type { Settlement } from "../settlement/domain.ts";
import { currentResource } from "./binding.ts";
import { scan, type Transaction } from "../storage/transaction.ts";
import type { Form, Operation, Resource } from "./model.ts";
import { operation, refs, type RecordState } from "./records.ts";

export type Page<T> = { items: T[]; next: string | null };
export type Filters = Record<string, string>;

function* matching<T, V>(
  bucket: string,
  after: string | null,
  limit: number,
  select: (entry: T) => Transaction<V | null>,
): Transaction<Page<V>> {
  const items: V[] = [];
  let cursor = after;
  while (true) {
    const rows = yield* scan<T>(bucket, "", cursor, 64);
    for (const row of rows) {
      const item = yield* select(row.value);
      if (item) {
        if (items.length === limit) return { items, next: cursor };
        items.push(item);
      }
      cursor = row.key;
    }
    if (rows.length < 64) return { items, next: null };
  }
}
export function listResources(
  profile: Settlement | undefined,
  forms: Map<string, Form>,
  filters: Filters,
  after: string | null,
  limit: number,
) {
  return matching<RecordState, Resource>("resource", after, limit, function* (state) {
    const r = state.resource;
    if (
      (filters.name && filters.name !== r.name) ||
      (filters.form && filters.form !== r.form) ||
      (filters.phase && filters.phase !== r.phase) ||
      (filters.clientReference !== undefined && filters.clientReference !== r.clientReference) ||
      (filters.interface &&
        (!r.confirmed || !forms.get(r.form)?.interfaces.includes(filters.interface))) ||
      (filters.references && !refs(state).has(filters.references))
    )
      return null;
    const visible = yield* currentResource(profile, r);
    return filters.allowanceId && visible.settlement?.allowanceId !== filters.allowanceId
      ? null
      : visible;
  });
}
export function listOperations(filters: Filters, after: string | null, limit: number) {
  return matching<{ id: string; clientReference: string | null }, Operation>(
    "ordered",
    after,
    limit,
    function* (entry) {
      if (
        filters.clientReference !== undefined &&
        filters.clientReference !== entry.clientReference
      )
        return null;
      const op = yield* operation(entry.id);
      return (filters.status && op.status !== filters.status) ||
        (filters.resourceUid && op.resourceUid !== filters.resourceUid)
        ? null
        : op;
    },
  );
}
