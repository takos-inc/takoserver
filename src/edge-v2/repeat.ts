/** Repeat a step whose error may pass by itself. */

/** Before the second, third and fourth try. */
export const REPEAT_PAUSES_MS: readonly number[] = [500, 2_000, 5_000];

/** The result of `work`, or the reason of `signal` if that comes first. */
export function until<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const over = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  return (signal ? until(over, signal) : over).finally(() => clearTimeout(timer));
}

/** `after` decides about an error. Null is final. A number may pass, and is the
 * shortest time in milliseconds that the other side wants to be left alone.
 * The last error is thrown as it is. `signal` ends a pause with its reason. */
export async function repeated<T>(
  step: () => Promise<T>,
  after: (error: unknown) => number | null,
  signal?: AbortSignal,
  pauses: readonly number[] = REPEAT_PAUSES_MS,
): Promise<T> {
  for (let tries = 0; ; tries += 1) {
    try {
      return await step();
    } catch (error) {
      const next = pauses[tries];
      const asked = next === undefined || signal?.aborted ? null : after(error);
      if (next === undefined || asked === null) throw error;
      // Spread, so that steps which failed together do not come back together.
      await pause(asked + next * (0.5 + Math.random()), signal);
    }
  }
}
