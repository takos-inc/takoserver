import type { Transaction } from "../storage/transaction.ts";

// Identity was verified before parsing. Re-read current permissions inside each transaction.
export interface Principal {
  organization: string;
  actor: string;
  sessionId: string | null;
}
export interface Grants {
  write: boolean;
  billing: boolean;
}
export type Authorize = (principal: Principal) => Transaction<Grants>;
