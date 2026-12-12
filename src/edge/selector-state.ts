import type { Document } from "../core/json.ts";
import type { Observation } from "../core/model.ts";
import { get, type Transaction } from "../storage/transaction.ts";
import type { VersionExports } from "./version-exports.ts";
import type { FetchIdentity } from "./fetch-plan.ts";

export const INSTALLED = "static-installed",
  ACTIVE = "static-active",
  ROUTES = "static-routes";
type Selection = { resourceUid: string; weight: number };
export type Installed = {
  organization: string;
  executable?: FetchIdentity;
  exports?: VersionExports;
  uid: string;
  generation: number;
  form: string;
  spec: Document;
  observation: Observation;
};
export type Active = {
  organization: string;
  uid: string;
  versions: Selection[];
  paid?: { organization: string; generation: number; atomic?: boolean };
};
export type Route = {
  uid: string;
  worker: string;
  domain?: { organization: string; validUntil: number };
};
export function* existing(
  uid: string,
  form: string,
  owner?: string,
): Transaction<Installed | null> {
  const r = yield* get<Installed>(INSTALLED, uid);
  return r?.form === form && (!owner || r.organization === owner) ? r : null;
}
