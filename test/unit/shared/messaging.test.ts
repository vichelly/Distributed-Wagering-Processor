import { describe, expect, test } from 'bun:test';
import { canonicalJson } from '../../../src/shared/domain/canonical-json';
import { InboxMessage } from '../../../src/shared/domain/inbox-message';
import { OutboxMessage } from '../../../src/shared/domain/outbox-message';
import { computePayloadHash, type WagerPayload } from '../../../src/modules/wagering/domain/payload-hash';
import { WagerTransactionProcessed } from '../../../src/modules/wagering/domain/events';
import { WalletBalanceChanged } from '../../../src/modules/wallet/domain/events';
import { aTransaction, brl, sha256Hasher, T0, walletWith } from '../../support/builders';

describe('canonicalJson', () => {
  test('sorts keys recursively, omits undefined and has no whitespace', () => {
    expect(canonicalJson({ b: '1', a: { d: 'x', c: undefined, b: null }, c: ['z', { y: 'y', x: 'x' }] })).toBe(
      '{"a":{"b":null,"d":"x"},"b":"1","c":["z",{"x":"x","y":"y"}]}',
    );
  });

  test('refuses numbers', () => {
    expect(() => canonicalJson({ amount: 25 })).toThrow(TypeError);
  });
});

describe('payloadHash', () => {
  const payload: WagerPayload = {
    providerId: 'provider-a',
    externalTransactionId: 'transaction-123',
    playerId: '0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1',
    walletId: '0192f291-27dd-7d3f-8071-5f8685deef37',
    roundId: 'round-987',
    gameId: 'fortune-chimp',
    kind: 'BET',
    money: { amount: '25.00', currency: 'BRL' },
  };

  test('matches the documented reference vector', () => {
    expect(computePayloadHash(payload, sha256Hasher)).toBe(
      sha256Hasher.sha256Hex(
        '{"externalTransactionId":"transaction-123","gameId":"fortune-chimp","kind":"BET",' +
          '"money":{"amount":"25.00","currency":"BRL"},"playerId":"0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1",' +
          '"providerId":"provider-a","roundId":"round-987","walletId":"0192f291-27dd-7d3f-8071-5f8685deef37"}',
      ),
    );
    expect(computePayloadHash(payload, sha256Hasher)).toMatch(/^[0-9a-f]{64}$/);
  });

  test('does not depend on key order', () => {
    const entries = Object.entries({ ...payload, money: { currency: 'BRL', amount: '25.00' } }).reverse();
    const reordered = Object.fromEntries(entries) as unknown as WagerPayload;
    expect(Object.keys(reordered)[0]).toBe('money');
    expect(computePayloadHash(reordered, sha256Hasher)).toBe(computePayloadHash(payload, sha256Hasher));
  });

  test('ignores transport metadata', () => {
    const withMetadata = { ...payload, idempotencyKey: 'other', messageId: 'm-1', occurredAt: 'now' } as WagerPayload;
    expect(computePayloadHash(withMetadata, sha256Hasher)).toBe(computePayloadHash(payload, sha256Hasher));
  });

  test('changes when any business field changes', () => {
    const base = computePayloadHash(payload, sha256Hasher);
    expect(computePayloadHash({ ...payload, money: { amount: '26.00', currency: 'BRL' } }, sha256Hasher)).not.toBe(base);
    expect(computePayloadHash({ ...payload, roundId: 'round-988' }, sha256Hasher)).not.toBe(base);
    expect(computePayloadHash({ ...payload, referenceExternalTransactionId: 'x' }, sha256Hasher)).not.toBe(base);
  });
});

describe('OutboxMessage', () => {
  const event = () => {
    const tx = aTransaction();
    tx.markProcessed(undefined, brl('75.00'), T0);
    return WagerTransactionProcessed.from(tx, { eventId: 'evt-1', occurredAt: T0, correlationId: 'corr-1' });
  };

  test('enqueue stores the serialized envelope under the event id', () => {
    const message = OutboxMessage.enqueue(event());
    expect(message.id).toBe('evt-1');
    expect(message.aggregateId).toBe('wallet-1');
    expect(message.eventType).toBe('WagerTransactionProcessed');
    expect(message.isPending()).toBe(true);
    expect(message.isDue(T0)).toBe(true);
    expect(message.payload).toMatchObject({
      eventId: 'evt-1',
      eventType: 'WagerTransactionProcessed',
      version: 1,
      occurredAt: '2026-07-29T15:00:00.000Z',
      data: { money: { amount: '25.00', currency: 'BRL' }, balanceAfter: { amount: '75.00', currency: 'BRL' } },
    });
    expect(JSON.stringify(message.payload)).not.toContain('minorUnits');
  });

  test('scheduleRetry backs off exponentially up to the cap, with jitter', () => {
    const message = OutboxMessage.enqueue(event());
    const policy = { baseMs: 1000, maxMs: 8000, jitterRatio: 0.5 };
    const delays: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      message.scheduleRetry(T0, policy, () => 0);
      delays.push(message.nextAttemptAt.getTime() - T0.getTime());
    }
    expect(delays).toEqual([1000, 2000, 4000, 8000, 8000, 8000]);
    expect(message.attempts).toBe(6);
    expect(message.isDue(T0)).toBe(false);

    message.scheduleRetry(T0, policy, () => 0.999);
    expect(message.nextAttemptAt.getTime() - T0.getTime()).toBe(11996);
  });

  test('markPublished is idempotent', () => {
    const message = OutboxMessage.enqueue(event());
    message.markPublished(T0);
    message.markPublished(new Date(T0.getTime() + 1));
    expect(message.publishedAt).toEqual(T0);
    expect(message.isPending()).toBe(false);
  });
});

describe('InboxMessage', () => {
  test('tracks processing', () => {
    const message = InboxMessage.receive({ messageId: 'm', consumerName: 'c', payloadHash: 'h', receivedAt: T0 });
    expect(message.isProcessed()).toBe(false);
    message.markProcessed(T0);
    expect(message.isProcessed()).toBe(true);
  });
});

describe('WalletBalanceChanged', () => {
  test('carries money as decimal strings', () => {
    const wallet = walletWith('100.00');
    const entry = wallet.debit(brl('25.00'), { entryId: 'e', transactionId: 't', at: T0 });
    const json = JSON.parse(
      JSON.stringify(WalletBalanceChanged.from(wallet, entry, { eventId: 'e1', occurredAt: T0, correlationId: 'c' })),
    ) as unknown;
    expect(json).toEqual({
      eventId: 'e1',
      eventType: 'WalletBalanceChanged',
      aggregateId: 'wallet-1',
      correlationId: 'c',
      occurredAt: '2026-07-29T15:00:00.000Z',
      version: 1,
      data: {
        walletId: 'wallet-1',
        transactionId: 't',
        direction: 'DEBIT',
        money: { amount: '25.00', currency: 'BRL' },
        balanceBefore: { amount: '100.00', currency: 'BRL' },
        balanceAfter: { amount: '75.00', currency: 'BRL' },
        walletVersion: 2,
      },
    });
  });
});
