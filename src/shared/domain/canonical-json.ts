/**
 * Deterministic JSON serialization: object keys sorted recursively, `undefined`
 * members omitted, no whitespace, UTF-8 when encoded. For the value space used
 * here (strings, booleans, null, nested objects/arrays — no numbers) this is
 * equivalent to RFC 8785 (JCS).
 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item === undefined ? null : item)).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const members = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
    return `{${members.join(',')}}`;
  }
  if (typeof value === 'number' || typeof value === 'bigint') {
    throw new TypeError('canonicalJson does not accept numbers; money and ids must be strings');
  }
  return JSON.stringify(value);
}
