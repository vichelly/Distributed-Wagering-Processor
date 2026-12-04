import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { ProcessWagerTransaction } from '../../src/modules/wagering/application/process-wager-transaction';
import { OUTBOX_REPOSITORY } from '../../src/shared/application/messaging-ports';
import { http, newPlayerId, openWallet, startApp, submit, wagerPayload, waitFor, type RunningApp } from '../support/app';
import { TestEnvironment } from '../support/environment';
import { assertLedgerConsistent, walletLedgerState } from '../support/ledger-assertions';

let env: TestEnvironment;
let app: RunningApp;

beforeAll(async () => {
  env = await TestEnvironment.create();
  app = await startApp(env, { SQS_CONSUMER_ENABLED: 'false', OUTBOX_PUBLISHER_ENABLED: 'false' });
});

afterAll(async () => {
  await app.close();
  await env.dispose();
});

async function walletFor(amount: string) {
  const playerId = newPlayerId();
  const wallet = await openWallet(app.baseUrl, amount, 'BRL', playerId);
  return { walletId: wallet.id, playerId };
}

async function outboxTypes(walletId: string): Promise<string[]> {
  const result = await env.asOwner((c) =>
    c.query(`SELECT event_type FROM outbox_messages WHERE aggregate_id = $1 ORDER BY occurred_at, event_type`, [walletId]),
  );
  return result.rows.map((row) => row.event_type as string);
}

describe('rules per kind', () => {
  test('BET debits and emits WagerTransactionProcessed + WalletBalanceChanged', async () => {
    const w = await walletFor('1000.00');
    const result = await submit(app.baseUrl, wagerPayload({ ...w, kind: 'BET', amount: '25.00' }));
    expect(result.status).toBe(201);
    expect(result.body).toMatchObject({ status: 'PROCESSED', balance: { amount: '975.00', currency: 'BRL' }, idempotentReplay: false });
    const state = await assertLedgerConsistent(env, w.walletId);
    expect(state).toMatchObject({ balance: '975.00', version: 2, debits: 1 });
    expect(await outboxTypes(w.walletId)).toEqual([
      'WagerTransactionProcessed',
      'WalletBalanceChanged',
      'WagerTransactionProcessed',
      'WalletBalanceChanged',
    ]);
  });

  test('BET without funds is 422 INSUFFICIENT_FUNDS, persisted, no ledger entry', async () => {
    const w = await walletFor('100.00');
    const payload = wagerPayload({ ...w, kind: 'BET', amount: '150.00' });
    const result = await submit(app.baseUrl, payload);
    expect(result.status).toBe(422);
    expect(result.body).toMatchObject({ status: 'REJECTED', failureCode: 'INSUFFICIENT_FUNDS', balance: { amount: '100.00' } });
    const state = await assertLedgerConsistent(env, w.walletId);
    expect(state).toMatchObject({ balance: '100.00', version: 1, debits: 0 });
    const stored = await http(app.baseUrl, 'GET', `/providers/provider-a/wagering/transactions/${payload.externalTransactionId}`);
    expect(stored.body).toMatchObject({ status: 'REJECTED', failureCode: 'INSUFFICIENT_FUNDS' });
    expect((await outboxTypes(w.walletId)).at(-1)).toBe('WagerTransactionRejected');
  });

  test('WIN credits', async () => {
    const w = await walletFor('10.00');
    const result = await submit(app.baseUrl, wagerPayload({ ...w, kind: 'WIN', amount: '5.50' }));
    expect(result.body).toMatchObject({ status: 'PROCESSED', balance: { amount: '15.50' } });
    await assertLedgerConsistent(env, w.walletId);
  });

  test('LOSS is processed without touching balance, version or ledger, and without WalletBalanceChanged', async () => {
    const w = await walletFor('975.00');
    await submit(app.baseUrl, wagerPayload({ ...w, kind: 'BET', amount: '1.00' }));
    const before = await walletLedgerState(env, w.walletId);
    const result = await submit(app.baseUrl, wagerPayload({ ...w, kind: 'LOSS', amount: '1.00' }));
    expect(result.status).toBe(201);
    expect(result.body).toMatchObject({ status: 'PROCESSED', balance: { amount: '974.00' } });
    const after = await assertLedgerConsistent(env, w.walletId);
    expect(after).toEqual(before);
    expect((await outboxTypes(w.walletId)).slice(-1)).toEqual(['WagerTransactionProcessed']);
  });

  test('currency and player mismatches are persisted rejections', async () => {
    const w = await walletFor('10.00');
    const usd = await submit(app.baseUrl, wagerPayload({ ...w, kind: 'BET', amount: '1.00', currency: 'USD' }));
    expect(usd.status).toBe(422);
    expect(usd.body.failureCode).toBe('CURRENCY_MISMATCH');
    const other = await submit(app.baseUrl, wagerPayload({ ...w, playerId: newPlayerId(), kind: 'BET', amount: '1.00' }));
    expect(other.body.failureCode).toBe('WALLET_PLAYER_MISMATCH');
    await assertLedgerConsistent(env, w.walletId);
  });

  test('unknown wallet is 422 WALLET_NOT_FOUND and nothing is persisted', async () => {
    const payload = wagerPayload({ walletId: Bun.randomUUIDv7(), playerId: newPlayerId(), kind: 'BET', amount: '1.00' });
    const result = await submit(app.baseUrl, payload);
    expect(result.status).toBe(422);
    expect(result.body.code).toBe('WALLET_NOT_FOUND');
    const stored = await http(app.baseUrl, 'GET', `/providers/provider-a/wagering/transactions/${payload.externalTransactionId}`);
    expect(stored.status).toBe(404);
  });
});

describe('contract', () => {
  test('OPENING, numeric money and missing references are 400 and persist nothing', async () => {
    const w = await walletFor('10.00');
    const opening = await submit(app.baseUrl, wagerPayload({ ...w, kind: 'OPENING', amount: '1.00' }));
    expect(opening.status).toBe(400);
    const numeric = await submit(app.baseUrl, { ...wagerPayload({ ...w, kind: 'BET', amount: '1.00' }), money: { amount: 25, currency: 'BRL' } } as never);
    expect(numeric.status).toBe(400);
    const refund = await submit(app.baseUrl, wagerPayload({ ...w, kind: 'REFUND', amount: '1.00' }));
    expect(refund.status).toBe(400);
    expect(refund.body.code).toBe('INVALID_PAYLOAD');
    const count = await env.asOwner((c) => c.query(`SELECT COUNT(*)::int AS n FROM wager_transactions WHERE wallet_id = $1 AND kind <> 'OPENING'`, [w.walletId]));
    expect(count.rows[0].n).toBe(0);
  });

  test('Idempotency-Key header is mandatory', async () => {
    const w = await walletFor('10.00');
    const result = await http(app.baseUrl, 'POST', '/wagering/transactions', { body: wagerPayload({ ...w, kind: 'BET', amount: '1.00' }) });
    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({ code: 'INVALID_PAYLOAD' });
  });

  test('GET by id and by provider id; 404 when unknown', async () => {
    const w = await walletFor('10.00');
    const payload = wagerPayload({ ...w, kind: 'BET', amount: '1.00' });
    const created = await submit(app.baseUrl, payload);
    const byId = await http(app.baseUrl, 'GET', `/wagering/transactions/${created.body.transactionId}`);
    expect(byId.body).toMatchObject({
      transactionId: created.body.transactionId,
      kind: 'BET',
      money: { amount: '1.00', currency: 'BRL' },
      status: 'PROCESSED',
      balanceAfter: { amount: '9.00', currency: 'BRL' },
    });
    expect((await http(app.baseUrl, 'GET', `/wagering/transactions/${Bun.randomUUIDv7()}`)).status).toBe(404);
    expect((await http(app.baseUrl, 'GET', `/providers/provider-a/wagering/transactions/nope`)).status).toBe(404);
  });
});

describe('idempotency', () => {
  test('replay returns the original result and balance, with no new effect or event', async () => {
    const w = await walletFor('1000.00');
    const first = wagerPayload({ ...w, kind: 'BET', amount: '25.00' });
    const original = await submit(app.baseUrl, first);
    await submit(app.baseUrl, wagerPayload({ ...w, kind: 'BET', amount: '75.00' }));
    const eventsBefore = (await outboxTypes(w.walletId)).length;

    const replay = await submit(app.baseUrl, first);
    expect(replay.status).toBe(200);
    expect(replay.body).toMatchObject({
      transactionId: original.body.transactionId,
      status: 'PROCESSED',
      balance: { amount: '975.00' },
      idempotentReplay: true,
    });
    expect((await walletLedgerState(env, w.walletId)).balance).toBe('900.00');
    expect((await outboxTypes(w.walletId)).length).toBe(eventsBefore);
  });

  test('a rejection replays as the same rejection even after the wallet is funded', async () => {
    const w = await walletFor('10.00');
    const bet = wagerPayload({ ...w, kind: 'BET', amount: '50.00' });
    expect((await submit(app.baseUrl, bet)).status).toBe(422);
    await submit(app.baseUrl, wagerPayload({ ...w, kind: 'WIN', amount: '100.00' }));
    const replay = await submit(app.baseUrl, bet);
    expect(replay.status).toBe(422);
    expect(replay.body).toMatchObject({ failureCode: 'INSUFFICIENT_FUNDS', idempotentReplay: true, balance: { amount: '10.00' } });
    expect((await walletLedgerState(env, w.walletId)).balance).toBe('110.00');
  });

  test('same key with a different payload is 409 IDEMPOTENCY_KEY_PAYLOAD_MISMATCH', async () => {
    const w = await walletFor('100.00');
    const payload = wagerPayload({ ...w, kind: 'BET', amount: '25.00' });
    await submit(app.baseUrl, payload, 'key-1');
    const conflict = await submit(app.baseUrl, { ...payload, money: { amount: '30.00', currency: 'BRL' } }, 'key-1');
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe('IDEMPOTENCY_KEY_PAYLOAD_MISMATCH');
    expect((await walletLedgerState(env, w.walletId)).balance).toBe('75.00');
  });

  test('same provider operation under another key is 409 DUPLICATE_EXTERNAL_TRANSACTION', async () => {
    const w = await walletFor('100.00');
    const payload = wagerPayload({ ...w, kind: 'BET', amount: '25.00' });
    await submit(app.baseUrl, payload);
    const conflict = await submit(app.baseUrl, payload, 'another-key');
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe('DUPLICATE_EXTERNAL_TRANSACTION');
  });
});

describe('reversals', () => {
  async function processedBet(w: { walletId: string; playerId: string }, amount = '25.00', roundId = 'round-1') {
    const bet = wagerPayload({ ...w, kind: 'BET', amount, roundId });
    expect((await submit(app.baseUrl, bet)).status).toBe(201);
    return bet;
  }

  test('REFUND of a processed BET credits once and records the reference', async () => {
    const w = await walletFor('100.00');
    const bet = await processedBet(w);
    const refund = await submit(app.baseUrl, wagerPayload({ ...w, kind: 'REFUND', amount: '25.00', referenceExternalTransactionId: bet.externalTransactionId }));
    expect(refund.status).toBe(201);
    expect(refund.body.balance).toEqual({ amount: '100.00', currency: 'BRL' } as never);
    const stored = await http(app.baseUrl, 'GET', `/wagering/transactions/${refund.body.transactionId}`);
    expect(stored.body.referenceTransactionId).toEqual(expect.any(String));
    await assertLedgerConsistent(env, w.walletId);
  });

  test.each([
    ['REFUND of a WIN', 'WIN', 'REFUND', '25.00', {}, 'REFERENCE_KIND_NOT_REVERSIBLE'],
    ['ROLLBACK of a LOSS', 'LOSS', 'ROLLBACK', '25.00', {}, 'REFERENCE_KIND_NOT_REVERSIBLE'],
    ['different round', 'BET', 'ROLLBACK', '25.00', { roundId: 'round-2' }, 'REFERENCE_MISMATCH'],
    ['different amount', 'BET', 'REFUND', '10.00', {}, 'REVERSAL_AMOUNT_MISMATCH'],
  ])('%s → %s', async (_label, referenceKind, kind, amount, extra, code) => {
    const w = await walletFor('100.00');
    const reference = wagerPayload({ ...w, kind: referenceKind, amount: '25.00' });
    await submit(app.baseUrl, reference);
    const result = await submit(app.baseUrl, wagerPayload({ ...w, kind, amount, referenceExternalTransactionId: reference.externalTransactionId, ...extra }));
    expect(result.status).toBe(422);
    expect(result.body.failureCode).toBe(code);
    await assertLedgerConsistent(env, w.walletId);
  });

  test('a rejected reference cannot be reversed', async () => {
    const w = await walletFor('10.00');
    const bet = wagerPayload({ ...w, kind: 'BET', amount: '50.00' });
    await submit(app.baseUrl, bet);
    const refund = await submit(app.baseUrl, wagerPayload({ ...w, kind: 'REFUND', amount: '50.00', referenceExternalTransactionId: bet.externalTransactionId }));
    expect(refund.body.failureCode).toBe('REFERENCE_NOT_PROCESSED');
  });

  test('a BET can be reversed only once in total (REFUND then ROLLBACK)', async () => {
    const w = await walletFor('100.00');
    const bet = await processedBet(w);
    await submit(app.baseUrl, wagerPayload({ ...w, kind: 'REFUND', amount: '25.00', referenceExternalTransactionId: bet.externalTransactionId }));
    const rollback = await submit(app.baseUrl, wagerPayload({ ...w, kind: 'ROLLBACK', amount: '25.00', referenceExternalTransactionId: bet.externalTransactionId }));
    expect(rollback.body.failureCode).toBe('REFERENCE_ALREADY_REVERSED');
    const state = await assertLedgerConsistent(env, w.walletId);
    expect(state.balance).toBe('100.00');
  });

  test('ROLLBACK of a WIN debits; of a spent WIN it is REVERSAL_INSUFFICIENT_FUNDS', async () => {
    const w = await walletFor('0.00');
    const win = wagerPayload({ ...w, kind: 'WIN', amount: '50.00' });
    await submit(app.baseUrl, win);
    await submit(app.baseUrl, wagerPayload({ ...w, kind: 'BET', amount: '30.00' }));
    const rollback = await submit(app.baseUrl, wagerPayload({ ...w, kind: 'ROLLBACK', amount: '50.00', referenceExternalTransactionId: win.externalTransactionId }));
    expect(rollback.status).toBe(422);
    expect(rollback.body).toMatchObject({ failureCode: 'REVERSAL_INSUFFICIENT_FUNDS', balance: { amount: '20.00' } });

    const w2 = await walletFor('100.00');
    const win2 = wagerPayload({ ...w2, kind: 'WIN', amount: '50.00' });
    await submit(app.baseUrl, win2);
    const ok = await submit(app.baseUrl, wagerPayload({ ...w2, kind: 'ROLLBACK', amount: '50.00', referenceExternalTransactionId: win2.externalTransactionId }));
    expect(ok.body).toMatchObject({ status: 'PROCESSED', balance: { amount: '100.00' } });
    await assertLedgerConsistent(env, w.walletId);
    await assertLedgerConsistent(env, w2.walletId);
  });

  test('ROLLBACK of a REFUND re-debits', async () => {
    const w = await walletFor('100.00');
    const bet = await processedBet(w);
    const refund = wagerPayload({ ...w, kind: 'REFUND', amount: '25.00', referenceExternalTransactionId: bet.externalTransactionId });
    await submit(app.baseUrl, refund);
    const rollback = await submit(app.baseUrl, wagerPayload({ ...w, kind: 'ROLLBACK', amount: '25.00', referenceExternalTransactionId: refund.externalTransactionId }));
    expect(rollback.body).toMatchObject({ status: 'PROCESSED', balance: { amount: '75.00' } });
  });
});

describe('pending references', () => {
  test('REFUND before its BET: 202 + Location, then the worker processes it once the BET arrives', async () => {
    const w = await walletFor('100.00');
    const betId = `bet-${Bun.randomUUIDv7()}`;
    const refund = wagerPayload({ ...w, kind: 'REFUND', amount: '25.00', referenceExternalTransactionId: betId });
    const pending = await submit(app.baseUrl, refund);
    expect(pending.status).toBe(202);
    expect(pending.body.status).toBe('PENDING_REFERENCE');
    expect(pending.headers.get('location')).toBe(`/wagering/transactions/${pending.body.transactionId}`);
    expect((await outboxTypes(w.walletId)).at(-1)).toBe('WagerTransactionPendingReference');

    const replay = await submit(app.baseUrl, refund);
    expect(replay.status).toBe(202);
    expect(replay.body.idempotentReplay).toBe(true);

    await submit(app.baseUrl, wagerPayload({ ...w, kind: 'BET', amount: '25.00', externalTransactionId: betId }));
    const processed = await waitFor(async () => {
      const tx = await http(app.baseUrl, 'GET', `/wagering/transactions/${pending.body.transactionId}`);
      return tx.body.status === 'PROCESSED' ? tx.body : undefined;
    });
    expect(processed.balanceAfter).toEqual({ amount: '100.00', currency: 'BRL' });
    const state = await assertLedgerConsistent(env, w.walletId);
    expect(state).toMatchObject({ balance: '100.00', debits: 1, credits: 2 });
  });

  test('expires as REFERENCE_NOT_FOUND after the retry limit', async () => {
    const local = await startApp(env, {
      SQS_CONSUMER_ENABLED: 'false',
      OUTBOX_PUBLISHER_ENABLED: 'false',
      PENDING_REFERENCE_MAX_ATTEMPTS: '3',
      PENDING_REFERENCE_BACKOFF_BASE_MS: '10',
      PENDING_REFERENCE_BACKOFF_MAX_MS: '20',
    });
    try {
      const playerId = newPlayerId();
      const wallet = await openWallet(local.baseUrl, '100.00', 'BRL', playerId);
      const rollback = await submit(local.baseUrl, wagerPayload({ walletId: wallet.id, playerId, kind: 'ROLLBACK', amount: '5.00', referenceExternalTransactionId: 'never-arrives' }));
      expect(rollback.status).toBe(202);
      const rejected = await waitFor(async () => {
        const tx = await http(local.baseUrl, 'GET', `/wagering/transactions/${rollback.body.transactionId}`);
        return tx.body.status === 'REJECTED' ? tx.body : undefined;
      });
      expect(rejected.failureCode).toBe('REFERENCE_NOT_FOUND');
      const types = await outboxTypes(wallet.id);
      expect(types.at(-1)).toBe('WagerTransactionRejected');
      await assertLedgerConsistent(env, wallet.id);
    } finally {
      await local.close();
    }
  });
});

describe('atomicity', () => {
  test('a failure after the ledger insert rolls everything back', async () => {
    const w = await walletFor('100.00');
    const useCase = app.app.get(ProcessWagerTransaction);
    const outbox = app.app.get(OUTBOX_REPOSITORY) as { enqueue: (...args: unknown[]) => Promise<void> };
    const original = outbox.enqueue;
    outbox.enqueue = async () => {
      throw new Error('injected outbox failure');
    };
    const payload = wagerPayload({ ...w, kind: 'BET', amount: '10.00' });
    try {
      await expect(
        useCase.execute({
          payload: payload as never,
          idempotencyKey: `${payload.providerId}:${payload.externalTransactionId}`,
          source: 'http',
          context: { correlationId: 'atomicity' },
        }),
      ).rejects.toThrow('injected outbox failure');
    } finally {
      outbox.enqueue = original;
    }
    const state = await assertLedgerConsistent(env, w.walletId);
    expect(state).toMatchObject({ balance: '100.00', version: 1, entries: 1 });
    const stored = await http(app.baseUrl, 'GET', `/providers/provider-a/wagering/transactions/${payload.externalTransactionId}`);
    expect(stored.status).toBe(404);

    const retried = await submit(app.baseUrl, payload);
    expect(retried.status).toBe(201);
  });

  test('a lock held beyond lock_timeout is a 503 with Retry-After and no partial effect', async () => {
    const w = await walletFor('100.00');
    await env.asOwner(async (client) => {
      await client.query('BEGIN');
      await client.query('SELECT 1 FROM wallets WHERE id = $1 FOR UPDATE', [w.walletId]);
      try {
        const result = await submit(app.baseUrl, wagerPayload({ ...w, kind: 'BET', amount: '1.00' }));
        expect(result.status).toBe(503);
        expect(result.body.code).toBe('INFRA_UNAVAILABLE');
        expect(result.headers.get('retry-after')).toBe('1');
      } finally {
        await client.query('ROLLBACK');
      }
    });
    await assertLedgerConsistent(env, w.walletId);
    const metrics = await fetch(`${app.baseUrl}/metrics`).then((r) => r.text());
    expect(metrics).toContain('lock_conflicts_total{sqlstate="55P03"}');
  });
});
