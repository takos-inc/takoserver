// Both SQLite bindings return the same envelopes. Count separators in each
// array as its elements arrive. Key order never changes a JSON byte length.
const resultFixed = '{"rows":[],"rowsWritten":}'.length;
const transactionFixed = '{"results":[]}'.length;

export function serializedSqlResultBytes(rowsBytes: number, rowsWritten: number): number {
  return resultFixed + rowsBytes + String(rowsWritten).length;
}

export function serializedTransactionBytes(resultsBytes: number): number {
  return transactionFixed + resultsBytes;
}
