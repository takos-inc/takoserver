/** Numbered steps at the same time, and the memory that they share. */

/** Run `count` steps, at most `atOnce` at a time, in their order. The result is
 * that of one step after another: of several failures, the one with the lowest
 * number is thrown, whichever came first. So a failure stops the steps after
 * it, and the steps before it go on. When this returns, no step runs any more.
 *
 * `fail` ends a step from outside, also one that is complete. */
export async function runSteps(
  count: number,
  atOnce: number,
  step: (
    index: number,
    signal: AbortSignal,
    fail: (index: number, error: unknown) => void,
  ) => Promise<void>,
  deadline?: { readonly ms: number; readonly error: (index: number) => unknown },
): Promise<void> {
  const running = new Map<number, AbortController>();
  let failed: { readonly index: number; readonly error: unknown } | null = null;
  const end = () => failed?.index ?? count;
  const fail = (index: number, error: unknown) => {
    if (index >= end()) return;
    failed = { index, error };
    for (const [other, stop] of running) if (other >= index) stop.abort(error);
  };
  let next = 0;
  const worker = async () => {
    while (next < end()) {
      const index = next++;
      const stop = new AbortController();
      running.set(index, stop);
      try {
        await step(index, stop.signal, fail);
      } catch (error) {
        fail(index, error);
      } finally {
        running.delete(index);
      }
    }
  };
  const timer =
    deadline &&
    setTimeout(() => {
      const first = Math.min(...running.keys());
      fail(first, deadline.error(first));
    }, deadline.ms);
  try {
    await Promise.all(Array.from({ length: Math.min(atOnce, count) }, worker));
  } finally {
    clearTimeout(timer);
  }
  if (failed) throw (failed as { readonly error: unknown }).error;
}

/** The bytes of one step in memory. */
export interface Hold {
  /** Wait until `bytes` in all may be in memory. */
  reserve(bytes: number, signal: AbortSignal): Promise<void>;
  free(): void;
}

const everywhere = { bytes: 0 };
/** The memory of several steps. One of them has the seat and is never held up,
 * so that there is always progress. What the others hold is counted together for
 * all rooms of this process, because they also share its memory. A room never
 * waits for another one: without room for a second step it does one at a time. */
export function createRoom(maxOthersBytes: number, others = everywhere): () => Hold {
  let seat: Hold | null = null;
  const waiting: (() => boolean)[] = [];
  return () => {
    let counted = 0;
    const enter = (bytes: number): boolean => {
      if (seat === hold) return true;
      const free = seat === null;
      if (!free && others.bytes - counted + bytes > maxOthersBytes) return false;
      if (free) seat = hold;
      others.bytes -= counted;
      counted = free ? 0 : bytes;
      others.bytes += counted;
      return true;
    };
    const hold: Hold = {
      reserve(bytes, signal) {
        if (signal.aborted) return Promise.reject(signal.reason);
        if (enter(bytes)) return Promise.resolve();
        return new Promise((resolve, reject) => {
          const stop = () => {
            waiting.splice(waiting.indexOf(attempt), 1);
            reject(signal.reason);
          };
          const attempt = () => {
            if (!enter(bytes)) return false;
            signal.removeEventListener("abort", stop);
            resolve();
            return true;
          };
          waiting.push(attempt);
          signal.addEventListener("abort", stop, { once: true });
        });
      },
      free() {
        if (seat === hold) seat = null;
        others.bytes -= counted;
        counted = 0;
        while (waiting[0]?.()) waiting.shift();
      },
    };
    return hold;
  };
}
