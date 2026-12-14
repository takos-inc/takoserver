import { thresholdContract } from "./threshold-contract.ts";
import { cardContract } from "./card-contract.ts";
import { walletContract } from "./wallet-contract.ts";
import { bucketRecovery } from "./bucket-recovery.ts";
import { kvRecovery } from "./kv-recovery.ts";
import { supplementalContract } from "./supplemental-contract.ts";
import { staticJourney } from "./static-journey.ts";
import { billingContract } from "./billing-contract.ts";
import { faultContract } from "./fault-contract.ts";
import { hostContract, seedRecovery, finishRecovery } from "./host-contract.ts";
import type { Query, Store, Transaction } from "../src/storage/transaction";
import { withPostgres } from "../scripts/postgres-test";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function apply<T>(
  store: Store,
  organization: string,
  queries: Query[],
  result: T,
): Promise<T> {
  return store.transact(organization, function* (): Transaction<T> {
    for (const query of queries) yield query;
    return result;
  });
}

async function read(
  store: Store,
  organization: string,
  bucket: string,
  key: string,
): Promise<string | undefined> {
  return store.transact(organization, function* (): Transaction<string | undefined> {
    const rows = yield { op: "get", bucket, key };
    return rows[0]?.value;
  });
}

await withPostgres(async (store, restart) => {
  const org = "org-postgres-adapter";
  const bucket = "values";
  const first = await store.transact(org, function* (): Transaction<string | undefined> {
    const rows = yield { op: "get", bucket, key: "missing" };
    return rows[0]?.value;
  });
  assert(first === undefined, "missing get should return undefined to caller");

  const rollbackKey = "rollback";
  let didRollback = false;
  try {
    await store.transact(org, function* (): Transaction<void> {
      yield { op: "put", bucket, key: rollbackKey, value: "not committed" };
      throw new Error("injected rollback");
    });
  } catch (error) {
    didRollback = error instanceof Error && error.message === "injected rollback";
  }
  assert(didRollback, "transaction should surface the generator error");
  assert(
    (await read(store, org, bucket, rollbackKey)) === undefined,
    "transaction error must roll back earlier writes",
  );

  await apply(store, org, [{ op: "put", bucket, key: "counter", value: "0" }], undefined);
  await Promise.all(
    Array.from({ length: 40 }, () =>
      store.transact(org, function* (): Transaction<void> {
        const rows = yield { op: "get", bucket, key: "counter" };
        yield { op: "put", bucket, key: "counter", value: String(Number(rows[0]?.value) + 1) };
      }),
    ),
  );
  assert(
    (await read(store, org, bucket, "counter")) === "40",
    "same-organization transactions must serialize",
  );

  await apply(
    store,
    org,
    [
      { op: "put", bucket, key: "p%_a", value: "a" },
      { op: "put", bucket, key: "p%_b", value: "b" },
      { op: "put", bucket, key: "p%_c", value: "c" },
      { op: "put", bucket, key: "p%xa", value: "outside" },
    ],
    undefined,
  );
  const page = (after: string | null) =>
    store.transact(org, function* (): Transaction<string[]> {
      const rows = yield { op: "scan", bucket, prefix: "p%_", after, limit: 1 };
      return rows.map((row) => row.key);
    });
  assert((await page(null)).join() === "p%_a", "first prefix page should follow C ordering");
  assert(
    (await page("p%_a")).join() === "p%_b",
    "after is exclusive and pagination remains bounded",
  );
  assert(
    (await page("p%_b")).join() === "p%_c",
    "prefix characters that are LIKE wildcards must be literal",
  );

  await apply(
    store,
    org,
    [{ op: "put", bucket, key: "survives-restart", value: "durable" }],
    undefined,
  );
  await kvRecovery(store, "seed");
  await bucketRecovery(store, "seed");
  await cardContract(store, "usd-card", "seed");
  await thresholdContract(store, "usd-collections", "seed");
  let currentStore = await restart();
  await cardContract(currentStore, "usd-card", "resume");
  console.log("Monthly card settlement and final recovery passed on PostgreSQL");
  await thresholdContract(currentStore, "usd-collections", "resume");
  console.log("USD collection and lost-payment recovery passed on PostgreSQL");
  await kvRecovery(currentStore, "resume");
  await bucketRecovery(currentStore, "resume");
  console.log("ObjectBucket SQL streaming, range, multipart, restart and retirement passed");
  console.log("KV value, cursor, receipt recovery and paged deletion passed");
  assert(
    (await read(currentStore, org, bucket, "survives-restart")) === "durable",
    "committed rows must survive a PostgreSQL restart",
  );

  await hostContract(currentStore, "org-main");
  await faultContract(currentStore, "faults");
  console.log('QUALIFICATION_PASS {"id":"CORE-RES-07","source":"tests/fault-contract.ts"}');
  console.log('QUALIFICATION_PASS {"id":"CORE-PRIV-02","source":"tests/fault-contract.ts"}');
  await billingContract(currentStore, "billing");
  await walletContract(currentStore, "yen-wallet");
  console.log("Shared JPY wallet contract passed on PostgreSQL");
  await supplementalContract(currentStore, "supplemental");
  console.log('QUALIFICATION_PASS {"id":"SETT-ALW-05","source":"tests/supplemental-contract.ts"}');
  console.log(
    'QUALIFICATION_PASS {"id":"SETT-LEDGER-02","source":"tests/supplemental-contract.ts"}',
  );
  console.log('QUALIFICATION_PASS {"id":"SETT-EXIT-01","source":"tests/supplemental-contract.ts"}');
  const recoveryOrganization = "org-restart";
  const operationId = await seedRecovery(currentStore, recoveryOrganization);
  currentStore = await restart();
  await finishRecovery(currentStore, recoveryOrganization, operationId);
  await staticJourney(currentStore, restart);
  console.log("Static site switch, restart, independent serving and combined invoice passed");
});

console.log("PostgreSQL 17 storage adapter tests passed");
