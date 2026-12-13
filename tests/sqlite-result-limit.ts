export const RESULT_LIMIT = 8_388_608;

export function payloadSelect(
  targetBytes: number,
  prefixResultBytes = 0,
): [string, number, number, number] {
  const wrapperBytes = Buffer.byteLength('{"results":[') + Buffer.byteLength("]}");
  const separatorBytes = prefixResultBytes > 0 ? 1 : 0;
  for (let count = 1; count <= 10; count++) {
    const resultFixed =
      Buffer.byteLength('{"rows":[') + Buffer.byteLength('],"rowsWritten":0}') + (count - 1);
    const perRowFixed = Buffer.byteLength('{"a":"","b":""}');
    const chars = targetBytes - wrapperBytes - prefixResultBytes - separatorBytes - resultFixed;
    const base = Math.floor((chars - count * perRowFixed) / count);
    const remainder = chars - count * (base + perRowFixed);
    const firstValueChars = Math.floor(base / 2);
    const secondValueChars = base - firstValueChars;
    if (
      firstValueChars >= 0 &&
      remainder >= 0 &&
      remainder < count &&
      firstValueChars + 1 <= 1_000_000 &&
      secondValueChars <= 1_000_000
    ) {
      const values = Array.from({ length: count }, (_, index) => `(${index + 1})`).join(",");
      const sql = `WITH ids(n) AS (VALUES ${values}) SELECT substr(?1 || ?1, 1, ?2 + CASE WHEN n <= ?4 THEN 1 ELSE 0 END) AS a, substr(?1 || ?1, 1, ?3) AS b FROM ids`;
      return [sql, firstValueChars, secondValueChars, remainder];
    }
  }
  throw new Error(`cannot construct ${targetBytes}-byte result`);
}
