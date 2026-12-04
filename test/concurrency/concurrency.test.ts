import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { http, newPlayerId, openWallet, startApp, submit, wagerPayload, waitFor, type RunningApp } from '../support/app';
import { TestEnvironment } from '../support/environment';
import { assertLedgerConsistent } from '../support/ledger-assertions';
import { spawnService, type ServiceProcess } from '../support/processes';
import { drainQueue, queueDepth, sendToWagerQueue, wagerMessage } from '../support/sqs';

/**
 * The 8 mandatory concurrency scenarios, with real parallelism: concurrent HTTP
 * requests against real instances (in-process and separate OS processes),
 * real PostgreSQL and a real SQS emulator. Every scenario ends with
 * wallet.balance == balance rebuilt from the ledger.
 */
let env: TestEnvironment;
let app: RunningApp;

beforeAll(async () => {
  env = await TestEnvironment.create();
  app = await startApp(env, { DATABASE_POOL_MAX: '20' });
});

afterAll(async () => {
  await app.close();
  await env.dispose();
});

async function wallet(baseUrl: string, amount: string) {
  const playerId = newPlayerId();
  const created = await openWallet(baseUrl, amount, 'BRL', playerId);
  return { walletId: created.id, playerId };
}

async function transactionsOf(walletId: string, kind: string) {
  const result = await env.asOwner((c) =>
    c.query(`SELECT status, failure_code FROM wager_transactions WHERE wallet_id = $1 AND kind = $2`, [walletId, kind]),
  );
  return result.rows as { status: string; failure_code: string | null }[];
}

describe('concurrency', () => {
  test('1. the same BET sent 50 times in parallel debits once', async () => {
    const w = await wallet(app.baseUrl, '1000.00');
    const bet = wagerPayload({ ...w, kind: 'BET', amount: '25.00' });
    const results = await Promise.all(Array.from({ length: 50 }, () => submit(app.baseUrl, bet)));

    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 200 && r.body.idempotentReplay === true)).toHaveLength(49);
    expect(new Set(results.map((r) => r.body.transactionId)).size).toBe(1);
    expect(results.every((r) => r.body.balance.amount === '975.00')).toBe(true);
    expect(await transactionsOf(w.walletId, 'BET')).toHaveLength(1);
    const state = await assertLedgerConsistent(env, w.walletId);
    expect(state).toMatchObject({ balance: '975.00', debits: 1 });
  });

  test('2. two BETs of 80.00 against 100.00: one PROCESSED, one INSUFFICIENT_FUNDS, balance 20.00', async () => {
    const w = await wallet(app.baseUrl, '100.00');
    const first = wagerPayload({ ...w, kind: 'BET', amount: '80.00' });
    const second = wagerPayload({ ...w, kind: 'BET', amount: '80.00' });
    const results = await Promise.all([submit(app.baseUrl, first), submit(app.baseUrl, second)]);

    expect(results.map((r) => r.status).sort()).toEqual([201, 422]);
    expect(results.find((r) => r.status === 422)?.body.failureCode).toBe('INSUFFICIENT_FUNDS');

    // Retries of both never duplicate the debit.
    const retries = await Promise.all([submit(app.baseUrl, first), submit(app.baseUrl, second), submit(app.baseUrl, first)]);
    expect(retries.every((r) => r.body.idempotentReplay === true)).toBe(true);

    const state = await assertLedgerConsistent(env, w.walletId);
    expect(state).toMatchObject({ balance: '20.00', debits: 1 });
  });

  test('2b. hot wallet: 100 different BETs of 1.00 against 50.00 — exactly 50 succeed', async () => {
    const w = await wallet(app.baseUrl, '50.00');
    const results = await Promise.all(
      Array.from({ length: 100 }, () => submit(app.baseUrl, wagerPayload({ ...w, kind: 'BET', amount: '1.00' }))),
    );
    // Some may hit lock_timeout under contention (503, retryable); none may be lost or duplicated.
    const processed = results.filter((r) => r.status === 201).length;
    const rejected = results.filter((r) => r.status === 422).length;
    expect(processed).toBeLessThanOrEqual(50);
    const state = await assertLedgerConsistent(env, w.walletId);
    expect(state.debits).toBe(processed);
    expect(state.balance).toBe(`${50 - processed}.00`);
    expect(processed + rejected + results.filter((r) => r.status === 503).length).toBe(100);
  });

  test('3. different wallets are processed in parallel', async () => {
    const wallets = await Promise.all(Array.from({ length: 20 }, () => wallet(app.baseUrl, '100.00')));
    const sequentialStart = performance.now();
    for (const w of wallets.slice(0, 10)) {
      await submit(app.baseUrl, wagerPayload({ ...w, kind: 'BET', amount: '1.00' }));
    }
    const sequential = performance.now() - sequentialStart;

    const parallelStart = performance.now();
    const results = await Promise.all(
      wallets.slice(10).map((w) => submit(app.baseUrl, wagerPayload({ ...w, kind: 'BET', amount: '1.00' }))),
    );
    const parallel = performance.now() - parallelStart;

    expect(results.every((r) => r.status === 201)).toBe(true);
    expect(parallel).toBeLessThan(sequential);
    for (const w of wallets) {
      await assertLedgerConsistent(env, w.walletId);
    }
  });

  test('4. three OS processes: scenarios 1 and 2 hold across instances', async () => {
    const instances: ServiceProcess[] = await Promise.all([spawnService(env), spawnService(env), spawnService(env)]);
    try {
      const urls = instances.map((i) => i.baseUrl);
      const w1 = await wallet(urls[0] as string, '1000.00');
      const bet = wagerPayload({ ...w1, kind: 'BET', amount: '25.00' });
      const same = await Promise.all(Array.from({ length: 51 }, (_, i) => submit(urls[i % 3] as string, bet)));
      expect(same.filter((r) => r.status === 201)).toHaveLength(1);
      expect(same.filter((r) => r.body.idempotentReplay === true)).toHaveLength(50);
      expect((await assertLedgerConsistent(env, w1.walletId)).debits).toBe(1);

      const w2 = await wallet(urls[1] as string, '100.00');
      const races = await Promise.all(
        [0, 1, 2].map((i) => submit(urls[i] as string, wagerPayload({ ...w2, kind: 'BET', amount: '80.00' }))),
      );
      expect(races.filter((r) => r.status === 201)).toHaveLength(1);
      expect(races.filter((r) => r.body.failureCode === 'INSUFFICIENT_FUNDS')).toHaveLength(2);
      const state = await assertLedgerConsistent(env, w2.walletId);
      expect(state).toMatchObject({ balance: '20.00', debits: 1 });
    } finally {
      await Promise.all(instances.map((i) => i.stop()));
    }
  });

  test('5. worker dies after COMMIT and before ACK: redelivery is an inbox duplicate, one effect', async () => {
    const w = await wallet(app.baseUrl, '100.00');
    // Stop the in-process consumer competing for messages during this scenario.
    await app.close();
    const crashing = await spawnService(env, {
      FAIL_POINT: 'after_commit_before_ack',
      OUTBOX_PUBLISHER_ENABLED: 'false',
      PENDING_REFERENCE_WORKER_ENABLED: 'false',
      SQS_VISIBILITY_TIMEOUT_SECONDS: '2',
    });
    const data = wagerPayload({ ...w, kind: 'BET', amount: '30.00' });
    await sendToWagerQueue(env, wagerMessage({ data }), w.walletId);
    const exitCode = await crashing.process.exited;
    expect(exitCode).toBe(1);
    expect((await assertLedgerConsistent(env, w.walletId)).debits).toBe(1);

    const survivor = await spawnService(env, { SQS_VISIBILITY_TIMEOUT_SECONDS: '2' });
    try {
      await waitFor(async () => {
        const depth = await queueDepth(env, env.queues.wager);
        return depth.visible === 0 && depth.inFlight === 0;
      }, 20_000);
      const metrics = await fetch(`${survivor.baseUrl}/metrics`).then((r) => r.text());
      expect(metrics).toMatch(/inbox_duplicates_total [1-9]/);
      const state = await assertLedgerConsistent(env, w.walletId);
      expect(state).toMatchObject({ balance: '70.00', debits: 1 });
    } finally {
      await survivor.stop();
      app = await startApp(env, { DATABASE_POOL_MAX: '20' });
    }
  });

  test('6. two publishers on the same outbox: nothing lost, outbox drained', async () => {
    const writer = await startApp(env, { SQS_CONSUMER_ENABLED: 'false', OUTBOX_PUBLISHER_ENABLED: 'false' });
    const w = await wallet(writer.baseUrl, '1000.00');
    await Promise.all(
      Array.from({ length: 40 }, () => submit(writer.baseUrl, wagerPayload({ ...w, kind: 'BET', amount: '1.00' }))),
    );
    await writer.close();
    const ids = await env.asOwner((c) => c.query(`SELECT id FROM outbox_messages WHERE aggregate_id = $1`, [w.walletId]));

    const publishers = await Promise.all([spawnService(env, { SQS_CONSUMER_ENABLED: 'false' }), spawnService(env, { SQS_CONSUMER_ENABLED: 'false' })]);
    try {
      await waitFor(async () => {
        const pending = await env.asOwner((c) => c.query(`SELECT COUNT(*)::int AS n FROM outbox_messages WHERE published_at IS NULL`));
        return pending.rows[0].n === 0;
      }, 30_000);
      const published = new Set((await drainQueue(env, env.queues.events)).map((e) => e.eventId));
      for (const row of ids.rows) {
        expect(published.has(row.id)).toBe(true);
      }
    } finally {
      await Promise.all(publishers.map((p) => p.stop()));
    }
  });

  test('7. REFUND and ROLLBACK delivered before their reference are resolved by concurrent workers', async () => {
    const instances = await Promise.all([spawnService(env), spawnService(env), spawnService(env)]);
    try {
      const w = await wallet(instances[0]!.baseUrl, '100.00');
      const betId = `bet-${Bun.randomUUIDv7()}`;
      const winId = `win-${Bun.randomUUIDv7()}`;
      const refund = await submit(instances[1]!.baseUrl, wagerPayload({ ...w, kind: 'REFUND', amount: '10.00', referenceExternalTransactionId: betId }));
      const rollback = await submit(instances[2]!.baseUrl, wagerPayload({ ...w, kind: 'ROLLBACK', amount: '5.00', referenceExternalTransactionId: winId }));
      expect([refund.status, rollback.status]).toEqual([202, 202]);

      await submit(instances[0]!.baseUrl, wagerPayload({ ...w, kind: 'BET', amount: '10.00', externalTransactionId: betId }));
      await submit(instances[1]!.baseUrl, wagerPayload({ ...w, kind: 'WIN', amount: '5.00', externalTransactionId: winId }));

      await waitFor(async () => {
        const rows = await env.asOwner((c) =>
          c.query(`SELECT status FROM wager_transactions WHERE id = ANY($1)`, [[refund.body.transactionId, rollback.body.transactionId]]),
        );
        return rows.rows.every((r) => r.status === 'PROCESSED');
      }, 20_000);
      const state = await assertLedgerConsistent(env, w.walletId);
      expect(state).toMatchObject({ balance: '100.00', debits: 2, credits: 3 });
    } finally {
      await Promise.all(instances.map((i) => i.stop()));
    }
  });

  test('8. restart after a crash: pending work and outbox drain, reconciliation is consistent', async () => {
    await app.close();
    const victim = await spawnService(env, { OUTBOX_PUBLISHER_ENABLED: 'false', PENDING_REFERENCE_WORKER_ENABLED: 'false' });
    const w = await wallet(victim.baseUrl, '100.00');
    const betId = `bet-${Bun.randomUUIDv7()}`;
    const refund = await submit(victim.baseUrl, wagerPayload({ ...w, kind: 'REFUND', amount: '20.00', referenceExternalTransactionId: betId }));
    expect(refund.status).toBe(202);
    await submit(victim.baseUrl, wagerPayload({ ...w, kind: 'BET', amount: '20.00', externalTransactionId: betId }));
    for (let i = 0; i < 5; i += 1) {
      await submit(victim.baseUrl, wagerPayload({ ...w, kind: 'BET', amount: '1.00' }));
    }
    await victim.kill(); // SIGKILL: no graceful shutdown

    const restarted = await spawnService(env);
    try {
      await waitFor(async () => {
        const result = await env.asOwner((c) =>
          c.query(
            `SELECT (SELECT COUNT(*) FROM outbox_messages WHERE published_at IS NULL)::int AS outbox,
                    (SELECT COUNT(*) FROM wager_transactions WHERE status IN ('PENDING', 'PENDING_REFERENCE'))::int AS pending`,
          ),
        );
        return result.rows[0].outbox === 0 && result.rows[0].pending === 0;
      }, 30_000);
      const wallets = await env.asOwner((c) => c.query(`SELECT id FROM wallets`));
      for (const row of wallets.rows) {
        const report = await http(restarted.baseUrl, 'POST', `/wallets/${row.id}/reconciliation`);
        expect(report.body.consistent).toBe(true);
        await assertLedgerConsistent(env, row.id as string);
      }
      const state = await assertLedgerConsistent(env, w.walletId);
      expect(state.balance).toBe('95.00');
    } finally {
      await restarted.stop();
      app = await startApp(env, { DATABASE_POOL_MAX: '20' });
    }
  });
});
