import { existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { resolve } from "node:path";
import { install, sync } from "./files.ts";
import { hashFileStreaming, maxSnapshotBytesForPageCount, NativeSqliteDatabase } from "./native.ts";

// This protocol is for trusted local nodes whose old writer can be fenced.
// The caller must move routing only after this returns its durable receipt.
export type RelocationReceipt = {
  uid: string;
  generation: number;
  source: string;
  destination: string;
  sha256: string;
};

export type RelocateSqliteOptions = {
  maxPageCount?: number;
  maxBytes?: number;
};

export function relocateSqlite(
  sourceRoot: string,
  destinationRoot: string,
  uid: string,
  generation: number,
  options?: RelocateSqliteOptions,
): RelocationReceipt {
  const source = NativeSqliteDatabase.path(resolve(sourceRoot), uid);
  const destination = NativeSqliteDatabase.path(resolve(destinationRoot), uid);
  if (source === destination || !Number.isSafeInteger(generation) || generation < 1)
    throw new TypeError("invalid relocation");
  const maxBytes = options?.maxBytes ?? maxSnapshotBytesForPageCount(options?.maxPageCount);
  const nativeOptions =
    options?.maxPageCount !== undefined ? { maxPageCount: options.maxPageCount } : undefined;
  mkdirSync(resolve(destinationRoot), { recursive: true, mode: 0o700 });
  const sourceFence = `${source}.fence`;
  const destinationFence = `${destination}.fence`;
  const snapshotFile = `${source}.relocation-${generation}.snapshot`;
  const receiptFile = `${destination}.relocation-receipt`;
  const intent = JSON.stringify({ destination, generation });
  const sourceDb = NativeSqliteDatabase.open(resolve(sourceRoot), uid, nativeOptions);
  try {
    sourceDb.fenceForRelocation(destination, generation);
    if (!existsSync(snapshotFile)) sourceDb.exportSnapshotToFile(snapshotFile, { maxBytes });
  } finally {
    sourceDb.close();
  }
  if (readFileSync(sourceFence, "utf8") !== intent) throw new Error("source fence changed");
  const { sha256 } = hashFileStreaming(snapshotFile, { maxBytes });
  const receipt: RelocationReceipt = {
    uid,
    generation,
    source,
    destination,
    sha256,
  };
  const encoded = JSON.stringify(receipt);
  if (existsSync(receiptFile)) {
    if (readFileSync(receiptFile, "utf8") !== encoded)
      throw new Error("conflicting destination receipt");
    if (!existsSync(destination)) throw new Error("relocated database is absent");
  } else {
    // The destination cannot serve requests during restore, including a
    // restart between the no-replace publish and the receipt write.
    if (!existsSync(destinationFence)) {
      // A preexisting unfenced image has no proof that this handoff installed
      // it, even when its bytes happen to match the frozen snapshot.
      if (existsSync(destination)) throw new Error("unfenced destination database");
      install(destinationFence, Buffer.from(intent));
    } else if (readFileSync(destinationFence, "utf8") !== intent)
      throw new Error("conflicting destination fence");
    if (!existsSync(destination)) {
      const restored = NativeSqliteDatabase.restore(
        resolve(destinationRoot),
        uid,
        { filePath: snapshotFile },
        receipt.sha256,
        { ...nativeOptions, maxBytes },
      );
      restored.close();
    } else if (hashFileStreaming(destination, { maxBytes }).sha256 !== receipt.sha256) {
      throw new Error("destination differs from fenced snapshot");
    }
    install(receiptFile, Buffer.from(encoded));
  }
  if (existsSync(destinationFence)) {
    const fence = readFileSync(destinationFence, "utf8");
    if (fence === intent) {
      unlinkSync(destinationFence);
      sync(resolve(destinationRoot));
    } else {
      // A completed old move may be replayed after this destination has
      // itself moved on. Never open a later writer by removing its fence.
      let later: { destination?: unknown; generation?: unknown };
      try {
        later = JSON.parse(fence);
      } catch {
        throw new Error("conflicting destination fence");
      }
      if (
        typeof later.destination !== "string" ||
        !Number.isSafeInteger(later.generation) ||
        (later.generation as number) <= generation
      )
        throw new Error("conflicting destination fence");
    }
  }
  return receipt;
}
