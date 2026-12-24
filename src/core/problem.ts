export class Problem extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly operationId?: string,
    readonly publicDetail?: string,
  ) {
    super(code);
  }
}
export function invalid(): never {
  throw new Problem(400, "invalid-request");
}
export function notFound(): never {
  throw new Problem(404, "not-found");
}
export function invalidSpec(): never {
  throw new Problem(422, "invalid-spec");
}
export function busy(id: string): never {
  throw new Problem(409, "resource-busy", id);
}
export function dependencyConflict(): never {
  throw new Problem(409, "dependency-conflict");
}
