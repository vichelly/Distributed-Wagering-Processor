import { InvalidPayloadError } from '../../../shared/application/errors';

/**
 * Opaque, stable cursor: base64url(JSON {"seq": "<ledger sequence>"}). Keyset
 * pagination on the sequence never repeats or skips entries when new ones are
 * inserted between pages, unlike OFFSET.
 */
export function encodeLedgerCursor(seq: bigint): string {
  return Buffer.from(JSON.stringify({ seq: seq.toString() }), 'utf8').toString('base64url');
}

export function decodeLedgerCursor(cursor: string | undefined): bigint | undefined {
  if (cursor === undefined || cursor === '') {
    return undefined;
  }
  try {
    if (!/^[A-Za-z0-9_-]{1,200}$/.test(cursor)) {
      throw new Error('bad alphabet');
    }
    const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { seq?: unknown };
    if (typeof decoded.seq !== 'string' || !/^[1-9]\d{0,18}$/.test(decoded.seq)) {
      throw new Error('bad seq');
    }
    return BigInt(decoded.seq);
  } catch {
    throw new InvalidPayloadError([{ field: 'cursor', message: 'is not a valid cursor' }]);
  }
}

export function parseLimit(value: string | undefined, fallback: number, max: number): number {
  if (value === undefined || value === '') {
    return fallback;
  }
  if (!/^\d{1,4}$/.test(value)) {
    throw new InvalidPayloadError([{ field: 'limit', message: `must be an integer between 1 and ${max}` }]);
  }
  const limit = Number.parseInt(value, 10);
  if (limit < 1 || limit > max) {
    throw new InvalidPayloadError([{ field: 'limit', message: `must be an integer between 1 and ${max}` }]);
  }
  return limit;
}
