import type { Action, Evidence, Job, Uncertain } from "./model.ts";

/** An error may name the text that its author allows in a log. */
interface Loggable {
  readonly logText?: unknown;
}

interface ErrorReport {
  class: string;
  code?: string | number;
  status?: number;
  message: string;
  at?: string;
  cause?: ErrorReport;
}

const MAX_LOG_TEXT = 300;
const MAX_CUSTOMER_TEXT = 500;
const MAX_CAUSES = 3;
// A shorter value would also hide ordinary words, and is not a secret.
const MIN_PRIVATE_VALUE = 4;

const causes = new WeakMap<Evidence, unknown>();

/** Remember the error behind a result for the log of the Host. It stays in
 * memory and is not a part of the evidence, so that no receipt, response or
 * Resource can carry it. */
export function withCause<E extends Evidence>(evidence: E, cause: unknown): E {
  const copy = { ...evidence };
  causes.set(copy, cause);
  return copy;
}

const line = (text: string, max: number) => {
  const plain = text
    // biome-ignore lint/suspicious/noControlCharactersInRegex: they are removed here.
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
    .trim();
  return plain.length > max ? `${plain.slice(0, max)}…` : plain;
};

const privateValues = (inputs: Readonly<Record<string, string>> | undefined) =>
  Object.values(inputs ?? {})
    .filter((value) => value.length >= MIN_PRIVATE_VALUE)
    .sort((a, b) => b.length - a.length);

/** A URL can carry a credential, and a parser quotes the document it read. */
function safeMessage(error: Error, secrets: readonly string[]): string {
  const own = (error as Loggable).logText;
  if (typeof own !== "string" && error instanceof SyntaxError) return "(withheld)";
  let text = typeof own === "string" ? own : error.message;
  for (const secret of secrets) text = text.replaceAll(secret, "<private>");
  return line(text.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, "<url>"), MAX_LOG_TEXT);
}

function report(error: unknown, secrets: readonly string[], depth = 0): ErrorReport {
  if (!(error instanceof Error)) return { class: typeof error, message: "(withheld)" };
  const { code, status } = error as { code?: unknown; status?: unknown };
  // The first line of a stack repeats the message. A frame names only our code.
  const at = error.stack
    ?.split("\n")
    .find((frame) => /^\s+at /.test(frame))
    ?.trim();
  return {
    class: line(error.name === "Error" ? error.constructor.name : error.name, 64),
    ...(typeof code === "number" || (typeof code === "string" && /^\w{1,64}$/.test(code))
      ? { code }
      : {}),
    ...(Number.isSafeInteger(status) ? { status: status as number } : {}),
    message: safeMessage(error, secrets),
    ...(at ? { at: line(at, 160) } : {}),
    ...(error.cause !== undefined && depth < MAX_CAUSES
      ? { cause: report(error.cause, secrets, depth + 1) }
      : {}),
  };
}

/** One line for the operator. It holds identifiers that the Host made, closed
 * codes and our own text. It never holds the spec, a private input, or what a
 * target answered. */
export function logAttempt(
  job: Job,
  step: "execute" | "reconcile" | "fence" | "recover" | "settle",
  evidence: Exclude<Evidence, { status: "succeeded" }>,
  cause: unknown = causes.get(evidence),
  inputs?: Readonly<Record<string, string>>,
): void {
  // A lookup that found no receipt yet is not a failed attempt.
  if (evidence.status === "unknown" && cause === undefined && step !== "execute") return;
  const failed = evidence.status === "failed";
  console.error(
    JSON.stringify({
      event: "operation_attempt_failed",
      operationId: job.operationId,
      resourceUid: job.resourceUid,
      form: job.form,
      action: job.action,
      step,
      status: evidence.status,
      effect: failed ? evidence.effect : "unknown",
      ...(failed && evidence.code ? { code: evidence.code } : {}),
      ...(cause === undefined ? {} : { error: report(cause, privateValues(inputs)) }),
    }),
  );
}

/** One line for an operation that runs again, because its attempt was lost before
 * it changed anything. */
export function logRepeat(job: Job, repeat: number): void {
  console.error(
    JSON.stringify({
      event: "operation_attempt_repeated",
      operationId: job.operationId,
      resourceUid: job.resourceUid,
      form: job.form,
      action: job.action,
      repeat,
    }),
  );
}

/** Text from a target that is safe to show, or null for the fixed sentence. */
export function customerMessage(
  message: unknown,
  inputs?: Readonly<Record<string, string>>,
): string | null {
  if (typeof message !== "string") return null;
  if (privateValues(inputs).some((value) => message.includes(value))) return null;
  return line(message, MAX_CUSTOMER_TEXT) || null;
}

/** What a customer can do about a failure whose cause is not theirs. */
export function failureMessage(
  action: Action,
  effect: Uncertain,
  { confirmed, update }: { readonly confirmed: boolean; readonly update: boolean },
): string {
  if (effect === "none") {
    if (action === "delete") return "Nothing was deleted. Delete the resource again.";
    if (confirmed) return "Nothing was changed. Try the update again.";
    return update
      ? "Nothing was created. Update the resource to try again, or delete it."
      : "Nothing was created. Delete the resource and create it again.";
  }
  if (action === "delete")
    return "The resource may be deleted in part and may no longer work. Delete it again to finish.";
  if (confirmed)
    return "The update may be applied in part. The resource may run the new version, the previous version, or not at all. A new update repairs it.";
  return update
    ? "The resource may be created in part. Update it to repair it, or delete it."
    : "The resource may be created in part. Delete it and create it again.";
}
