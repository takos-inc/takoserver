import { canonical } from "../core/json.ts";
import { get, put, type Store, type Transaction } from "../storage/transaction.ts";
import type { ContainerNativeState, ContainerRuntimePort } from "./container-target.ts";

// These are final native totals, not a customer invoice. An acknowledgement
// lost after release must not require reopening the destroyed process.
type Totals = Awaited<ReturnType<ContainerRuntimePort["meter"]>>;
type Stop = {
  stoppedAt: number;
  totals: Totals | null;
  released: boolean;
};
const STOPS = "edge-container-v1:stop";
const nonnegative = (n: number) => Number.isSafeInteger(n) && n >= 0;

function checkedTotals(input: Totals): Totals {
  const { runningMillis, ingressBytes, egressBytes } = input;
  if (![runningMillis, ingressBytes, egressBytes].every(nonnegative))
    throw new Error("Container native meter unavailable");
  return { runningMillis, ingressBytes, egressBytes };
}

export async function readContainerMeter(
  port: ContainerRuntimePort,
  uid: string,
  generation: number,
): Promise<Totals> {
  return checkedTotals(await port.meter(uid, generation));
}

// A missing or late stop cannot complete the original operation. After a
// permanent fence, the next repair must still account for this generation.
export async function timelyStop(
  store: Store,
  organization: string,
  uid: string,
  generation: number,
  deadline: number,
) {
  const row = await store.transact(organization, () =>
    get<Stop>(STOPS, canonical([uid, generation])),
  );
  return row !== null && nonnegative(row.stoppedAt) && row.stoppedAt <= deadline;
}

export function containerRetirement({
  store,
  organization,
  port,
  now,
  inspect,
}: {
  store: Store;
  organization: string;
  port: ContainerRuntimePort;
  now: () => number;
  inspect(uid: string): Promise<ContainerNativeState>;
}) {
  return async function retire(
    uid: string,
    generation: number,
    deadline: number,
  ): Promise<boolean> {
    if (!nonnegative(deadline)) return false;
    const key = canonical([uid, generation]);
    const absent = async () => {
      const state = await inspect(uid);
      return (
        state.serving?.generation !== generation &&
        !state.executions.some((row) => row.generation === generation && row.physicallyPresent)
      );
    };
    // Native calls are idempotent by generation. Each checkpoint is
    // write-once and may only advance past its exact predecessor.
    const advance = (expected: Stop | null, next: Stop) =>
      store.transact(organization, function* (): Transaction<Stop> {
        const current = yield* get<Stop>(STOPS, key);
        if (canonical(current) !== canonical(expected)) {
          if (current && canonical(current) === canonical(next)) return current;
          throw new Error("Stale Container retirement");
        }
        yield* put(STOPS, key, next);
        return next;
      });
    let stop = await store.transact(organization, () => get<Stop>(STOPS, key));
    if (!stop) {
      if ((await inspect(uid)).serving?.generation === generation) return false;
      const at = await port.retire(uid, generation, deadline);
      if (at === null || !nonnegative(at) || at > now() || !(await absent())) return false;
      stop = await advance(null, { stoppedAt: at, totals: null, released: false });
    }
    if (
      !nonnegative(stop.stoppedAt) ||
      stop.stoppedAt > deadline ||
      stop.stoppedAt > now() ||
      typeof stop.released !== "boolean" ||
      !(await absent())
    )
      return false;
    if (stop.totals === null) {
      if (stop.released) return false;
      const totals = await readContainerMeter(port, uid, generation);
      stop = await advance(stop, { ...stop, totals });
    } else {
      checkedTotals(stop.totals);
    }
    if (stop.released) return true;
    if (!(await absent()) || !(await port.release(uid, generation)) || !(await absent()))
      return false;
    await advance(stop, { ...stop, released: true });
    return true;
  };
}
