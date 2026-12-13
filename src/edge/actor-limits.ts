// Wall limits are host-side deadlines. An independent execution port must
// signal the active CPU bound; elapsed I/O time is not active CPU usage.
export const ACTOR_START_MS = 30_000;
export const ACTOR_CALLBACK_MS = 900_000;
export class ActorDeadline extends Error {
  constructor() {
    super("Actor execution deadline exceeded");
    this.name = "actor_deadline";
  }
}

export function watchActorTurn(
  controller: AbortController,
  caller: AbortSignal | undefined,
  exhausted: AbortSignal | undefined,
  timeout?: () => void,
) {
  const cancel = () =>
    controller.abort(Object.assign(new Error("Request cancelled"), { name: "request_aborted" }));
  const expire = () => controller.abort(new ActorDeadline());
  const report = () => {
    if (controller.signal.reason instanceof ActorDeadline) timeout?.();
  };
  controller.signal.addEventListener("abort", report, { once: true });
  caller?.addEventListener("abort", cancel, { once: true });
  exhausted?.addEventListener("abort", expire, { once: true });
  if (caller?.aborted) cancel();
  if (exhausted?.aborted) expire();
  return () => {
    controller.signal.removeEventListener("abort", report);
    caller?.removeEventListener("abort", cancel);
    exhausted?.removeEventListener("abort", expire);
  };
}

export async function runActorPhase<T>(
  controller: AbortController,
  wallMs: number | null,
  run: () => Promise<T>,
): Promise<T> {
  const { signal } = controller;
  signal.throwIfAborted();
  const cancellation = Promise.withResolvers<never>();
  const cancel = () => cancellation.reject(signal.reason);
  const start = performance.now();
  const expire = () => controller.abort(new ActorDeadline());
  const timer = wallMs === null ? undefined : setTimeout(expire, wallMs);
  signal.addEventListener("abort", cancel, { once: true });
  try {
    // An async callback may ignore cancellation. The caller retains the
    // ownership record until the trusted port confirms physical retirement.
    const value = await Promise.race([run(), cancellation.promise]);
    if (wallMs !== null && performance.now() - start >= wallMs) expire();
    signal.throwIfAborted();
    return value;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
  }
}
