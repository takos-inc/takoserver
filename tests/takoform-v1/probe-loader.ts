import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export interface TakoformV1ProbeModule {
  readonly runCoreConformance: (options: Record<string, unknown>) => Promise<unknown>;
  readonly runSettlementConformance: (options: Record<string, unknown>) => Promise<unknown>;
}

function resolveProbePath(): string {
  const configured = process.env.TAKOFORM_ROOT?.trim();
  if (configured) {
    const candidate = join(resolve(configured), "conformance", "v1", "probe.mjs");
    if (existsSync(candidate)) return candidate;
    throw new Error(`TAKOFORM_ROOT does not contain conformance/v1/probe.mjs: ${candidate}`);
  }
  const candidates = [
    resolve(import.meta.dir, "../../../takoform/conformance/v1/probe.mjs"),
    resolve(import.meta.dir, "../../../../takoform/conformance/v1/probe.mjs"),
    resolve(import.meta.dir, "../../../../../takoform/conformance/v1/probe.mjs"),
  ];
  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) {
    throw new Error(
      "Canonical takoform conformance/v1/probe.mjs is unavailable; set TAKOFORM_ROOT to a takoform checkout.",
    );
  }
  return found;
}

let cachedProbe: Promise<TakoformV1ProbeModule> | undefined;

export function loadTakoformV1Probe(): Promise<TakoformV1ProbeModule> {
  if (!cachedProbe) {
    const probePath = resolveProbePath();
    cachedProbe = import(pathToFileURL(probePath).href) as Promise<TakoformV1ProbeModule>;
  }
  return cachedProbe;
}
