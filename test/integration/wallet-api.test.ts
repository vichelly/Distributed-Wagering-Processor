import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { http, newPlayerId, openWallet, startApp, submit, wagerPayload, type RunningApp } from '../support/app';
import { TestEnvironment } from '../support/environment';
import { assertLedgerConsistent } from '../support/ledger-assertions';

let env: TestEnvironment;
let app: RunningApp;

beforeAll(async () => {
  env = await TestEnvironment.create();
  app = await startApp(env, { SQS_CONSUMER_ENABLED: 'false' });
});

afterAll(async () => {
  await app.close();
  await env.dispose();
});

describe('POST /wallets', () => {
  test('opens with a positive balance: version 1, one OPENING transaction and one CREDIT entry', async () => {
    const playerId = newPlayerId();
    const wallet = await openWallet(app.baseUrl, '1000.00', 'BRL', playerId);
    expect(wallet).toEqual({
      id: expect.any(String),
      playerId,
      balance: { amount: '1000.00', currency: 'BRL' },
      version: 1,
    } as never);

    const state = await assertLedgerConsistent(env, wallet.id);
    expect(state).toMatchObject({ balance: '1000.00', version: 1, entries: 1, credits: 1 });
    const opening = await env.asOwner((c) =>
      c.query(`SELECT kind, status FROM wager_transactions WHERE wallet_id = $1`, [wallet.id]),
    );
    expect(opening.rows).toEqual([{ kind: 'OPENING', status: 'PROCESSED' }]);
  });

  test('opens with zero balance: no OPENING and no ledger entry', async () => {
    const wallet = await openWallet(app.baseUrl, '0.00');
    expect(wallet.version).toBe(1);
    const state = await assertLedgerConsistent(env, wallet.id);
    expect(state.entries).toBe(0);
    const count = await env.asOwner((c) => c.query(`SELECT COUNT(*)::int AS n FROM wager_transactions WHERE wallet_id = $1`, [wallet.id]));
    expect(count.rows[0].n).toBe(0);
  });

  test('a second wallet for the same player and currency is a 409', async () => {
    const playerId = newPlayerId();
    await openWallet(app.baseUrl, '1.00', 'BRL', playerId);
    const duplicate = await http(app.baseUrl, 'POST', '/wallets', {
      body: { playerId, initialBalance: { amount: '5.00', currency: 'BRL' } },
    });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body).toMatchObject({ code: 'WALLET_ALREADY_EXISTS', status: 409 });
    expect(duplicate.headers.get('content-type')).toContain('application/problem+json');

    const usd = await openWallet(app.baseUrl, '1.00', 'USD', playerId);
    expect(usd.balance).toEqual({ amount: '1.00', currency: 'USD' } as never);
  });

  test('simultaneous creations: exactly one 201 and one 409', async () => {
    const playerId = newPlayerId();
    const body = { playerId, initialBalance: { amount: '10.00', currency: 'BRL' } };
    const results = await Promise.all(
      Array.from({ length: 10 }, () => http(app.baseUrl, 'POST', '/wallets', { body })),
    );
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(9);
  });

  test.each([
    ['numeric amount', { playerId: newPlayerId(), initialBalance: { amount: 10, currency: 'BRL' } }, 'initialBalance.amount'],
    ['negative amount', { playerId: newPlayerId(), initialBalance: { amount: '-1.00', currency: 'BRL' } }, 'initialBalance.amount'],
    ['bad player id', { playerId: 'x', initialBalance: { amount: '1.00', currency: 'BRL' } }, 'playerId'],
  ])('rejects %s with 400 INVALID_PAYLOAD and field details', async (_label, body, field) => {
    const result = await http<{ code: string; violations: { field: string }[] }>(app.baseUrl, 'POST', '/wallets', { body });
    expect(result.status).toBe(400);
    expect(result.body.code).toBe('INVALID_PAYLOAD');
    expect(result.body.violations.map((v) => v.field)).toContain(field);
  });

  test('malformed JSON is a 400', async () => {
    const result = await http(app.baseUrl, 'POST', '/wallets', { body: '{"playerId":' });
    expect(result.status).toBe(400);
  });
});

describe('GET /wallets/:id', () => {
  test('returns the current balance and version', async () => {
    const wallet = await openWallet(app.baseUrl, '50.00');
    const result = await http(app.baseUrl, 'GET', `/wallets/${wallet.id}`);
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ id: wallet.id, balance: { amount: '50.00', currency: 'BRL' }, version: 1 });
  });

  test('404 for an unknown wallet, 400 for a malformed id', async () => {
    expect((await http(app.baseUrl, 'GET', `/wallets/${Bun.randomUUIDv7()}`)).status).toBe(404);
    expect((await http(app.baseUrl, 'GET', `/wallets/not-a-uuid`)).status).toBe(400);
  });
});

describe('GET /wallets/:id/ledger', () => {
  test('pages newest first with an opaque cursor and is stable under concurrent inserts', async () => {
    const playerId = newPlayerId();
    const wallet = await openWallet(app.baseUrl, '1000.00', 'BRL', playerId);
    for (let i = 0; i < 119; i += 1) {
      const result = await submit(app.baseUrl, wagerPayload({ walletId: wallet.id, playerId, kind: 'BET', amount: '1.00' }));
      expect(result.status).toBe(201);
    }

    type Page = { items: { walletVersion: number }[]; nextCursor: string | null };
    const first = await http<Page>(app.baseUrl, 'GET', `/wallets/${wallet.id}/ledger?limit=50`);
    expect(first.body.items).toHaveLength(50);
    expect(first.body.items[0]?.walletVersion).toBe(120);

    // New entries arrive between pages: the next page continues exactly where the first stopped.
    await submit(app.baseUrl, wagerPayload({ walletId: wallet.id, playerId, kind: 'BET', amount: '1.00' }));

    const second = await http<Page>(app.baseUrl, 'GET', `/wallets/${wallet.id}/ledger?limit=50&cursor=${first.body.nextCursor}`);
    const third = await http<Page>(app.baseUrl, 'GET', `/wallets/${wallet.id}/ledger?limit=50&cursor=${second.body.nextCursor}`);
    expect(second.body.items).toHaveLength(50);
    expect(third.body.items).toHaveLength(20);
    expect(third.body.nextCursor).toBeNull();

    const versions = [...first.body.items, ...second.body.items, ...third.body.items].map((i) => i.walletVersion);
    expect(versions).toEqual(Array.from({ length: 120 }, (_, i) => 120 - i));
    await assertLedgerConsistent(env, wallet.id);
  });

  test('a tampered cursor or an invalid limit is a 400', async () => {
    const wallet = await openWallet(app.baseUrl, '1.00');
    expect((await http(app.baseUrl, 'GET', `/wallets/${wallet.id}/ledger?cursor=%%%`)).status).toBe(400);
    expect((await http(app.baseUrl, 'GET', `/wallets/${wallet.id}/ledger?cursor=eyJzZXEiOjF9`)).status).toBe(400);
    expect((await http(app.baseUrl, 'GET', `/wallets/${wallet.id}/ledger?limit=0`)).status).toBe(400);
    expect((await http(app.baseUrl, 'GET', `/wallets/${wallet.id}/ledger?limit=201`)).status).toBe(400);
    expect((await http(app.baseUrl, 'GET', `/wallets/${Bun.randomUUIDv7()}/ledger`)).status).toBe(404);
  });
});

describe('POST /wallets/:id/reconciliation', () => {
  test('reports a consistent wallet', async () => {
    const playerId = newPlayerId();
    const wallet = await openWallet(app.baseUrl, '1000.00', 'BRL', playerId);
    await submit(app.baseUrl, wagerPayload({ walletId: wallet.id, playerId, kind: 'BET', amount: '25.00' }));
    const result = await http(app.baseUrl, 'POST', `/wallets/${wallet.id}/reconciliation`);
    expect(result.status).toBe(200);
    expect(result.body).toEqual({
      walletId: wallet.id,
      storedBalance: { amount: '975.00', currency: 'BRL' },
      calculatedBalance: { amount: '975.00', currency: 'BRL' },
      difference: { amount: '0.00', currency: 'BRL' },
      consistent: true,
      checkedEntries: 2,
    });
  });

  test('flags a divergence, counts it and changes nothing', async () => {
    const wallet = await openWallet(app.baseUrl, '100.00');
    // Simulate corruption the schema normally prevents: disable the consistency trigger as the owner.
    await env.asOwner(async (c) => {
      await c.query('ALTER TABLE wallets DISABLE TRIGGER trg_wallet_matches_ledger');
      await c.query(`UPDATE wallets SET balance = 90 WHERE id = $1`, [wallet.id]);
      await c.query('ALTER TABLE wallets ENABLE TRIGGER trg_wallet_matches_ledger');
    });
    const result = await http(app.baseUrl, 'POST', `/wallets/${wallet.id}/reconciliation`);
    expect(result.body).toMatchObject({
      consistent: false,
      storedBalance: { amount: '90.00' },
      calculatedBalance: { amount: '100.00' },
      difference: { amount: '-10.00' },
    });
    const metrics = await fetch(`${app.baseUrl}/metrics`).then((r) => r.text());
    expect(metrics).toMatch(/reconciliation_mismatch_total [1-9]/);
    const after = await http(app.baseUrl, 'GET', `/wallets/${wallet.id}`);
    expect(after.body).toMatchObject({ balance: { amount: '90.00' } });
  });

  test('404 for an unknown wallet', async () => {
    expect((await http(app.baseUrl, 'POST', `/wallets/${Bun.randomUUIDv7()}/reconciliation`)).status).toBe(404);
  });
});
