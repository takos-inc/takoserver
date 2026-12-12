import type { Store, Transaction } from "../src/storage/transaction.ts";

// Synchronous copy-on-write test double. The integration suites also run on both real adapters.
export function memoryStore(): Store {
  const organizations = new Map<string, Map<string, Map<string, string>>>();
  return {
    async transact<T>(organization: string, run: () => Transaction<T>): Promise<T> {
      const snapshot = structuredClone(
        organizations.get(organization) ?? new Map<string, Map<string, string>>(),
      );
      const tx = run();
      let step = tx.next();
      while (!step.done) {
        const q = step.value;
        // Match the real Store's indexed-key alphabet in focused tests too.
        const keys = q.op === "scan" ? [q.prefix || null, q.after] : [q.key];
        for (const item of [q.bucket, ...keys]) {
          if (item !== null && !/^[\x21-\x7e]+$/.test(item)) throw new Error("Invalid Store key");
        }
        const data = snapshot.get(q.bucket) ?? new Map<string, string>();
        snapshot.set(q.bucket, data);
        switch (q.op) {
          case "put":
            data.set(q.key, q.value);
            step = tx.next([]);
            break;
          case "remove":
            data.delete(q.key);
            step = tx.next([]);
            break;
          case "get": {
            const value = data.get(q.key);
            step = tx.next(value === undefined ? [] : [{ key: q.key, value }]);
            break;
          }
          case "scan": {
            const rows = Array.from(data.keys())
              .filter((k) => k.startsWith(q.prefix) && (q.after === null || k > q.after))
              .sort()
              .slice(0, q.limit)
              .map((key) => ({ key, value: data.get(key) as string }));
            step = tx.next(rows);
            break;
          }
        }
      }
      organizations.set(organization, snapshot);
      return step.value;
    },
  };
}
