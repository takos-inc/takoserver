import type { Problem } from "./types.ts";

// Core registry (Considerations §3.3) and Settlement registry (§9.1).
const registry = {
  "invalid-request": [400, "Invalid request"],
  unauthenticated: [401, "Authentication required"],
  forbidden: [403, "Action not permitted"],
  "not-found": [404, "Not found"],
  "payment-required": [402, "Payment required"],
  "payment-failed": [402, "Payment failed"],
  "name-conflict": [409, "Name in use"],
  "resource-busy": [409, "Operation in progress"],
  "dependency-conflict": [409, "Dependency prevents action"],
  "idempotency-conflict": [409, "Idempotency conflict"],
  "allowance-exhausted": [409, "Allowance exhausted"],
  "allowance-state-conflict": [409, "Allowance status does not permit this"],
  "offering-changed": [409, "Offering revision changed"],
  "generation-mismatch": [412, "Generation changed"],
  "invalid-spec": [422, "Invalid content"],
  "reference-not-found": [422, "Referenced item not found"],
  "rate-limited": [429, "Too many requests"],
  "temporarily-unavailable": [503, "Temporarily unavailable"],
} as const;

export type ProblemName = keyof typeof registry | "about:blank";

export interface ProblemOptions {
  /** Public, client-safe explanation. */
  readonly detail?: string;
  readonly operationId?: string;
  readonly requestId?: string;
  readonly allow?: string;
  readonly wwwAuthenticate?: string;
  /** HTTP delay-seconds. */
  readonly retryAfter?: number;
}

export type ProblemParams = ProblemOptions &
  (
    | { readonly problemName: "about:blank"; readonly status: number; readonly title: string }
    | {
        readonly problemName: keyof typeof registry;
        readonly status?: number;
        readonly title?: string;
      }
  );

export class TakoformV1Error extends Error {
  readonly problemName: ProblemName;
  readonly status: number;
  readonly title: string;
  readonly detail?: string;
  readonly operationId?: string;
  readonly requestId?: string;
  readonly allow?: string;
  readonly wwwAuthenticate?: string;
  readonly retryAfter?: number;

  constructor(params: ProblemParams) {
    const registered =
      params.problemName === "about:blank" ? undefined : registry[params.problemName];
    const status = registered?.[0] ?? params.status;
    const title = params.title ?? registered?.[1];
    if (
      status === undefined ||
      !Number.isInteger(status) ||
      status < 400 ||
      status > 599 ||
      !title
    ) {
      throw new RangeError("An HTTP problem requires an error status and title");
    }
    if (params.status !== undefined && params.status !== status) {
      throw new RangeError("Status does not match the registered problem type");
    }
    super(params.detail ?? title);
    this.name = "TakoformV1Error";
    this.problemName = params.problemName;
    this.status = status;
    this.title = title;
    if (params.detail !== undefined) this.detail = params.detail;
    if (params.operationId !== undefined) this.operationId = params.operationId;
    if (params.requestId !== undefined) this.requestId = params.requestId;
    if (status === 405 && params.allow === undefined) throw new TypeError("405 requires Allow");
    if (params.allow !== undefined) this.allow = params.allow;
    if (params.wwwAuthenticate !== undefined || status === 401) {
      this.wwwAuthenticate = params.wwwAuthenticate ?? "Bearer";
    }
    const delay = params.retryAfter ?? (status === 429 ? 1 : undefined);
    if (delay !== undefined) {
      if (!Number.isSafeInteger(delay) || delay < 0) throw new RangeError("Invalid Retry-After");
      this.retryAfter = delay;
    }
  }
}

export function problemResponse(
  input: TakoformV1Error | ProblemParams,
  { headOnly = false }: { readonly headOnly?: boolean } = {},
): Response {
  const error = input instanceof TakoformV1Error ? input : new TakoformV1Error(input);
  const headers = new Headers({
    "Cache-Control": "no-store",
    "Content-Type": "application/problem+json",
  });
  if (error.allow !== undefined) headers.set("Allow", error.allow);
  if (error.wwwAuthenticate !== undefined) headers.set("WWW-Authenticate", error.wwwAuthenticate);
  if (error.retryAfter !== undefined) headers.set("Retry-After", String(error.retryAfter));
  if (error.requestId !== undefined) headers.set("X-Request-Id", error.requestId);
  const body: Problem = {
    type:
      error.problemName === "about:blank"
        ? "about:blank"
        : `https://takoform.com/v1/problems/${error.problemName}`,
    status: error.status,
    title: error.title,
    ...(error.detail !== undefined && { detail: error.detail }),
    ...(error.operationId !== undefined && { operationId: error.operationId }),
    ...(error.requestId !== undefined && { requestId: error.requestId }),
  };
  const payload = new TextEncoder().encode(JSON.stringify(body));
  headers.set("Content-Length", String(payload.byteLength));
  return new Response(headOnly ? null : payload, { status: error.status, headers });
}

function namedProblem(problemName: keyof typeof registry) {
  return (options: ProblemOptions = {}): TakoformV1Error =>
    new TakoformV1Error({ ...options, problemName });
}

export const invalidRequest = namedProblem("invalid-request");
export const unauthenticated = namedProblem("unauthenticated");
export const forbidden = namedProblem("forbidden");
export const notFound = namedProblem("not-found");
export const nameConflict = namedProblem("name-conflict");
export const resourceBusy = namedProblem("resource-busy");
export const dependencyConflict = namedProblem("dependency-conflict");
export const idempotencyConflict = namedProblem("idempotency-conflict");
export const generationMismatch = namedProblem("generation-mismatch");
export const invalidSpec = namedProblem("invalid-spec");
export const referenceNotFound = namedProblem("reference-not-found");
export const rateLimited = namedProblem("rate-limited");
export const temporarilyUnavailable = namedProblem("temporarily-unavailable");

export const paymentRequired = namedProblem("payment-required");
export const paymentFailed = namedProblem("payment-failed");
export const allowanceExhausted = namedProblem("allowance-exhausted");
export const allowanceStateConflict = namedProblem("allowance-state-conflict");
export const offeringChanged = namedProblem("offering-changed");
