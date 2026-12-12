export type QueueMessageBody = ArrayBuffer | ArrayBufferView | string;
export type QueueBatchMessage = { body: QueueMessageBody; delaySeconds?: number };
export type QueueSendOptions = { delaySeconds?: number };
export function queueError(
  name:
    | "invalid_body"
    | "message_too_large"
    | "batch_too_large"
    | "backend_unavailable"
    | "unknown_batch"
    | "unknown_message"
    | "already_settled",
): Error {
  return Object.assign(new Error(name), { name });
}
function plain(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value))
  );
}
function closed(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return plain(value) && Object.keys(value).every((k) => keys.includes(k));
}
export function delay(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 43_200)
    throw new TypeError("Invalid delaySeconds");
  return value;
}
export function bodyBytes(value: unknown): Uint8Array {
  let bytes: Uint8Array;
  if (typeof value === "string") {
    if (!value.isWellFormed()) throw queueError("invalid_body");
    bytes = new TextEncoder().encode(value);
  } else if (value instanceof ArrayBuffer) {
    try {
      bytes = new Uint8Array(value.slice(0));
    } catch {
      throw queueError("invalid_body");
    }
  } else if (ArrayBuffer.isView(value)) {
    try {
      bytes = new Uint8Array(
        value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength),
      );
    } catch {
      throw queueError("invalid_body");
    }
  } else throw queueError("invalid_body");
  if (bytes.byteLength > 127_000) throw queueError("message_too_large");
  return bytes;
}
export function sendInput(args: unknown[]): { body: Uint8Array; delaySeconds?: number } {
  if (args.length < 1 || args.length > 2) {
    if (args.length > 2) throw new TypeError("Extra argument");
    throw queueError("invalid_body");
  }
  const options = args[1];
  if (options !== undefined && !closed(options, ["delaySeconds"]))
    throw new TypeError("Invalid send options");
  const selected = options === undefined ? undefined : delay(options.delaySeconds);
  return {
    body: bodyBytes(args[0]),
    ...(selected === undefined ? {} : { delaySeconds: selected }),
  };
}
export function batchInput(args: unknown[]): { body: Uint8Array; delaySeconds?: number }[] {
  if (args.length !== 1) throw new TypeError("Invalid sendBatch arguments");
  const messages = args[0];
  if (!Array.isArray(messages) || messages.length === 0) throw new TypeError("Invalid messages");
  if (messages.length > 100) throw queueError("batch_too_large");
  let total = 0;
  const result = Array.from({ length: messages.length }, (_, index) => {
    if (!Object.hasOwn(messages, index)) throw new TypeError("Sparse messages");
    const item = messages[index];
    if (!closed(item, ["body", "delaySeconds"])) throw new TypeError("Invalid batch message");
    const selected = delay(item.delaySeconds);
    const body = bodyBytes(item.body);
    total += body.length;
    return { body, ...(selected === undefined ? {} : { delaySeconds: selected }) };
  });
  if (total > 256_000) throw queueError("batch_too_large");
  return result;
}
export function messageId(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 256;
}
