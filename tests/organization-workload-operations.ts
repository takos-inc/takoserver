import type { Mutation } from "../src/core/model.ts";
import type { Store } from "../src/storage/transaction.ts";
import { create, fixture, key, operation, target } from "./host-contract.ts";

export type WorkItem = { organization: string; ordinal: number; resourceUid: string };
export type UpdateResult = {
  organization: string;
  ordinal: number;
  acceptedMs: number;
  dispatchMs: number;
  pendingDiagnosticMs: number | null;
  confirmedReadbackMs: number;
  runtimeEndToEndMs: number;
  runtimeUnattributedMs: number;
  totalMs: number;
  queueWaitMs: number | null;
  queuedBeforeDispatch: number | null;
  operationId: string;
  resourceUid: string;
  generation: number;
  confirmedRead: boolean;
  error?: string;
};

// Both adapters execute the exact same operations. These durations use one
// adapter-local monotonic clock; only the caller measures the RPC round trip.
export async function seedResource(store: Store, organization: string) {
  const { host, principal } = await fixture(store, organization, 1);
  const accepted = operation(
    await host.mutate(principal, key(`${organization}-seed`), create("seed")),
  );
  const result = await host.dispatch(organization, accepted.id, target);
  if (result?.status !== "succeeded") throw new Error("Fixture setup did not succeed");
  return accepted.resourceUid;
}

export async function measureUpdate(
  store: Store,
  { organization, resourceUid, ordinal }: WorkItem,
  measurePendingOutbox: boolean,
): Promise<UpdateResult> {
  const { host, principal } = await fixture(store, organization, 1);
  const mutation: Mutation = {
    action: "update",
    uid: resourceUid,
    generation: ordinal,
    body: { spec: { value: `revision-${ordinal + 1}` } },
  };
  const started = performance.now();
  const accepted = operation(
    await host.mutate(principal, key(`${organization}-update-${ordinal}`), mutation),
  );
  const acceptedAt = performance.now();
  let pendingDiagnosticMs: number | null = null;
  let queuedBeforeDispatch: number | null = null;
  if (measurePendingOutbox) {
    const pendingStarted = performance.now();
    queuedBeforeDispatch = (await host.pending(organization)).length;
    pendingDiagnosticMs = performance.now() - pendingStarted;
  }
  const dispatchStarted = performance.now();
  const result = await host.dispatch(organization, accepted.id, target);
  const finished = performance.now();
  if (result?.status !== "succeeded") throw new Error(`update did not succeed: ${accepted.id}`);
  const readbackStarted = performance.now();
  const current = await host.read(principal, resourceUid);
  const readbackFinished = performance.now();
  if (current.confirmed?.generation !== ordinal + 1) {
    throw new Error(`wrong generation for ${organization}: ${current.confirmed?.generation}`);
  }
  const acceptedMs = acceptedAt - started;
  const dispatchMs = finished - dispatchStarted;
  const confirmedReadbackMs = readbackFinished - readbackStarted;
  const runtimeEndToEndMs = readbackFinished - started;
  const runtimeUnattributedMs =
    runtimeEndToEndMs - acceptedMs - (pendingDiagnosticMs ?? 0) - dispatchMs - confirmedReadbackMs;
  return {
    organization,
    ordinal,
    acceptedMs,
    dispatchMs,
    pendingDiagnosticMs,
    confirmedReadbackMs,
    runtimeEndToEndMs,
    runtimeUnattributedMs,
    totalMs: finished - started,
    queueWaitMs: measurePendingOutbox ? dispatchStarted - acceptedAt : null,
    queuedBeforeDispatch,
    operationId: accepted.id,
    resourceUid,
    generation: current.confirmed.generation,
    confirmedRead: true,
  };
}
