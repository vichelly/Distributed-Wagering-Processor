import { describe, expect, test } from 'bun:test';
import { InvalidPayloadError } from '../../../src/shared/application/errors';
import {
  parseIdempotencyKey,
  parseWagerMessage,
  parseWagerPayload,
} from '../../../src/modules/wagering/application/wager-contract';

const valid = {
  providerId: 'provider-a',
  externalTransactionId: 'transaction-123',
  playerId: '0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1',
  walletId: '0192f291-27dd-7d3f-8071-5f8685deef37',
  roundId: 'round-987',
  gameId: 'fortune-chimp',
  kind: 'BET',
  money: { amount: '25.00', currency: 'BRL' },
};

function violationsOf(work: () => unknown): string[] {
  try {
    work();
  } catch (error) {
    if (error instanceof InvalidPayloadError) {
      return error.violations.map((v) => v.field);
    }
    throw error;
  }
  return [];
}

describe('wager contract', () => {
  test('accepts the README example', () => {
    expect(parseWagerPayload(valid)).toMatchObject(valid);
  });

  test.each([
    ['OPENING kind', { kind: 'OPENING' }, 'kind'],
    ['unknown kind', { kind: 'JACKPOT' }, 'kind'],
    ['numeric amount', { money: { amount: 25, currency: 'BRL' } }, 'money.amount'],
    ['three decimals', { money: { amount: '25.001', currency: 'BRL' } }, 'money.amount'],
    ['lowercase currency', { money: { amount: '25.00', currency: 'brl' } }, 'money.currency'],
    ['zero BET', { money: { amount: '0.00', currency: 'BRL' } }, 'money.amount'],
    ['non-uuid wallet', { walletId: 'wallet-1' }, 'walletId'],
    ['uppercase uuid', { walletId: '0192F291-27DD-7D3F-8071-5F8685DEEF37' }, 'walletId'],
    ['padded provider', { providerId: ' provider-a' }, 'providerId'],
    ['empty round', { roundId: '' }, 'roundId'],
    ['BET with reference', { referenceExternalTransactionId: 'x' }, 'referenceExternalTransactionId'],
    ['REFUND without reference', { kind: 'REFUND' }, 'referenceExternalTransactionId'],
    ['ROLLBACK without reference', { kind: 'ROLLBACK' }, 'referenceExternalTransactionId'],
  ])('rejects %s', (_label, override, field) => {
    expect(violationsOf(() => parseWagerPayload({ ...valid, ...override }))).toContain(field);
  });

  test('rejects unknown fields', () => {
    expect(violationsOf(() => parseWagerPayload({ ...valid, bonus: true }))).toContain('(root)');
  });

  test('LOSS may be zero; REFUND with reference is valid', () => {
    expect(parseWagerPayload({ ...valid, kind: 'LOSS', money: { amount: '0.00', currency: 'BRL' } }).kind).toBe('LOSS' as never);
    expect(
      parseWagerPayload({ ...valid, kind: 'REFUND', referenceExternalTransactionId: 'bet-1' })
        .referenceExternalTransactionId,
    ).toBe('bet-1');
  });

  test('idempotency key is required and not padded', () => {
    expect(violationsOf(() => parseIdempotencyKey(undefined))).toEqual(['Idempotency-Key']);
    expect(violationsOf(() => parseIdempotencyKey(' k'))).toEqual(['Idempotency-Key']);
    expect(parseIdempotencyKey('provider-a:transaction-123')).toBe('provider-a:transaction-123');
  });
});

describe('wager message contract', () => {
  const message = {
    messageId: 'msg-123',
    type: 'WagerTransactionRequested',
    occurredAt: '2026-07-29T15:00:00.000Z',
    data: { ...valid, idempotencyKey: 'provider-a:transaction-123' },
  };

  test('accepts the README example and separates the idempotency key', () => {
    const parsed = parseWagerMessage(message);
    expect(parsed.messageId).toBe('msg-123');
    expect(parsed.idempotencyKey).toBe('provider-a:transaction-123');
    expect(parsed.payload).toMatchObject(valid);
  });

  test.each([
    ['unknown type', { ...message, type: 'Other' }, 'type'],
    ['bad timestamp', { ...message, occurredAt: 'yesterday' }, 'occurredAt'],
    ['missing key', { ...message, data: valid }, 'data.idempotencyKey'],
    ['OPENING', { ...message, data: { ...message.data, kind: 'OPENING' } }, 'data.kind'],
    ['data not an object', { ...message, data: 'x' }, 'data'],
  ])('rejects %s', (_label, body, field) => {
    expect(violationsOf(() => parseWagerMessage(body))).toContain(field);
  });
});
