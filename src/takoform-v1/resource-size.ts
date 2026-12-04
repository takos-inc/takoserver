import type { JsonObject } from "../ports.ts";
import { invalidSpec } from "./problem.ts";

// A D1 row permits 2,000,000 bytes. Reserve space for non-JSON columns and record headers.
export const maxSpecBytes = 750_000;
export const maxResourceJsonBytes = 1_900_000;
const utf8 = new TextEncoder();
function bytes(value: JsonObject) {
  return utf8.encode(JSON.stringify(value)).byteLength;
}

export function resourceSnapshotFits(
  spec: JsonObject,
  confirmedSpec: JsonObject,
  observed: JsonObject,
  output: JsonObject,
) {
  return (
    bytes(spec) + bytes(confirmedSpec) + bytes(observed) + bytes(output) <= maxResourceJsonBytes
  );
}

export function checkResourceSpecSize(
  spec: JsonObject,
  confirmedSpec: JsonObject = {},
  observed: JsonObject = {},
  output: JsonObject = {},
) {
  if (bytes(spec) > maxSpecBytes || !resourceSnapshotFits(spec, confirmedSpec, observed, output))
    throw invalidSpec({ detail: "The serialized Resource exceeds the Host storage limit." });
}
