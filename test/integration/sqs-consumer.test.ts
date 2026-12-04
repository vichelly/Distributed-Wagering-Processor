import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { WagerSqsConsumer } from '../../src/modules/wagering/messaging/wager-sqs-consumer';
import { http, newPlayerId, openWallet, startApp, submit, wagerPayload, waitFor, type RunningApp } from '../support/app';
import { TestEnvironment } from '../support/environment';
import { assertLedgerConsistent } from '../support/ledger-assertions';
import { drainQueue, queueDepth, sendToWagerQueue, wagerMessage } from '../support/sqs';

let env: TestEnvironment;
let app: RunningApp;

beforeAll(async () => {
  env = await TestEnvironment.create();
  app = await startApp(env, { OUTBOX_PUBLISHER_ENABLED: 'false' });
});

afterAll(async () => {
  await app.close();
  await env.dispose();
});

async function transaction(providerId: string, externalId: string) {
  const result = await http(app.baseUrl, 'GET', `/providers/${providerId}/wagering/transactions/${externalId}`);
  return result.status === 200 ? result.body : undefined;
}

async function queueEmpty(name: string) {
  const depth = await queueDepth(env, name);
  return depth.visible === 0 && depth.inFlight === 0;
}

describe('SQS consumer', () => {
  test('processes a BET through the same use case and acks after commit', async () => {
    const playerId = newPlayerId();
    const wallet = await openWallet(app.baseUrl, '100.00', 'BRL', playerId);
    const data = wagerPayload({ walletId: wallet.id, playerId, kind: 'BET', amount: '25.00' });
    await sendToWagerQueue(env, wagerMessage({ data }), wallet.id);

    const tx = await waitFor(() => transaction(data.providerId, data.externalTransactionId));
    expect(tx).toMatchObject({ status: 'PROCESSED', balanceAfter: { amount: '75.00' } });
    await waitFor(() => queueEmpty(env.queues.wager));
    await assertLedgerConsistent(env, wallet.id);
  });

  test('a business rejection is persisted and acked', async () => {
    const playerId = newPlayerId();
    const wallet = await openWallet(app.baseUrl, '10.00', 'BRL', playerId);
    const data = wagerPayload({ walletId: wallet.id, playerId, kind: 'BET', amount: '50.00' });
    await sendToWagerQueue(env, wagerMessage({ data }), wallet.id);
    const tx = await waitFor(() => transaction(data.providerId, data.externalTransactionId));
    expect(tx).toMatchObject({ status: 'REJECTED', failureCode: 'INSUFFICIENT_FUNDS' });
    await waitFor(() => queueEmpty(env.queues.wager));
  });

  test('the same message delivered twice (same messageId) has a single effect', async () => {
    const playerId = newPlayerId();
    const wallet = await openWallet(app.baseUrl, '100.00', 'BRL', playerId);
    const message = wagerMessage({ data: wagerPayload({ walletId: wallet.id, playerId, kind: 'BET', amount: '10.00' }) });
    await sendToWagerQueue(env, message, wallet.id);
    await sendToWagerQueue(env, message, wallet.id);
    await waitFor(() => queueEmpty(env.queues.wager));
    const state = await assertLedgerConsistent(env, wallet.id);
    expect(state).toMatchObject({ balance: '90.00', debits: 1 });
    const metrics = await fetch(`${app.baseUrl}/metrics`).then((r) => r.text());
    expect(metrics).toMatch(/inbox_duplicates_total [1-9]/);
  });

  test('the same operation with different messageIds is an idempotent replay', async () => {
    const playerId = newPlayerId();
    const wallet = await openWallet(app.baseUrl, '100.00', 'BRL', playerId);
    const data = wagerPayload({ walletId: wallet.id, playerId, kind: 'BET', amount: '10.00' });
    await sendToWagerQueue(env, wagerMessage({ data }), wallet.id);
    await sendToWagerQueue(env, wagerMessage({ data }), wallet.id);
    await waitFor(() => queueEmpty(env.queues.wager));
    expect((await assertLedgerConsistent(env, wallet.id)).debits).toBe(1);
  });

  test('an operation processed over HTTP and then received from the queue is a replay', async () => {
    const playerId = newPlayerId();
    const wallet = await openWallet(app.baseUrl, '100.00', 'BRL', playerId);
    const data = wagerPayload({ walletId: wallet.id, playerId, kind: 'BET', amount: '10.00' });
    expect((await submit(app.baseUrl, data)).status).toBe(201);
    await sendToWagerQueue(env, wagerMessage({ data }), wallet.id);
    await waitFor(() => queueEmpty(env.queues.wager));
    expect((await assertLedgerConsistent(env, wallet.id)).debits).toBe(1);
  });

  test.each([
    ['invalid JSON', 'not json'],
    ['OPENING kind', null],
  ])('%s goes to the DLQ', async (_label, rawBody) => {
    const playerId = newPlayerId();
    const wallet = await openWallet(app.baseUrl, '100.00', 'BRL', playerId);
    const body = rawBody ?? wagerMessage({ data: wagerPayload({ walletId: wallet.id, playerId, kind: 'OPENING', amount: '1.00' }) });
    await sendToWagerQueue(env, body, wallet.id);
    const dead = await waitFor(async () => {
      const messages = await drainQueue(env, env.queues.dlq, 1);
      return messages.length > 0 ? messages : undefined;
    }, 15_000);
    expect(dead.length).toBeGreaterThan(0);
    expect((await assertLedgerConsistent(env, wallet.id)).entries).toBe(1);
  });

  test('a transient failure is retried with backoff and succeeds when the database is back', async () => {
    const playerId = newPlayerId();
    const wallet = await openWallet(app.baseUrl, '100.00', 'BRL', playerId);
    const data = wagerPayload({ walletId: wallet.id, playerId, kind: 'BET', amount: '5.00' });
    // Hold the wallet lock longer than lock_timeout so the first attempts fail with 55P03.
    const release = Promise.withResolvers<void>();
    const locked = Promise.withResolvers<void>();
    const holder = env.asOwner(async (client) => {
      await client.query('BEGIN');
      await client.query('SELECT 1 FROM wallets WHERE id = $1 FOR UPDATE', [wallet.id]);
      locked.resolve();
      await release.promise;
      await client.query('ROLLBACK');
    });
    await locked.promise; // the message must only be sent once the lock is really held
    await sendToWagerQueue(env, wagerMessage({ data }), wallet.id);
    await waitFor(async () => {
      const metrics = await fetch(`${app.baseUrl}/metrics`).then((r) => r.text());
      return /sqs_retries_total\{reason="55P03"\} [1-9]/.test(metrics);
    }, 15_000);
    release.resolve();
    await holder;
    const tx = await waitFor(() => transaction(data.providerId, data.externalTransactionId), 20_000);
    expect(tx).toMatchObject({ status: 'PROCESSED' });
    expect((await assertLedgerConsistent(env, wallet.id)).debits).toBe(1);
  });

  test('after maxReceiveCount transient failures the message is dead-lettered', async () => {
    const local = await TestEnvironment.create({ maxReceiveCount: 2, visibilityTimeoutSeconds: 1 });
    const consumerApp = await startApp(local, {
      OUTBOX_PUBLISHER_ENABLED: 'false',
      SQS_MAX_RECEIVE_COUNT: '2',
      SQS_MAX_RETRY_DELAY_SECONDS: '1',
      LOCK_TIMEOUT_MS: '100',
    });
    try {
      const playerId = newPlayerId();
      const wallet = await openWallet(consumerApp.baseUrl, '100.00', 'BRL', playerId);
      const locked = Promise.withResolvers<void>();
      const holder = local.asOwner(async (client) => {
        await client.query('BEGIN');
        await client.query('SELECT 1 FROM wallets WHERE id = $1 FOR UPDATE', [wallet.id]);
        locked.resolve();
        await waitFor(async () => {
          const metrics = await fetch(`${consumerApp.baseUrl}/metrics`).then((r) => r.text());
          return /sqs_dlq_messages_total\{reason="retries_exhausted"\} [1-9]/.test(metrics);
        }, 30_000);
        await client.query('ROLLBACK');
      });
      await locked.promise;
      await sendToWagerQueue(local, wagerMessage({ data: wagerPayload({ walletId: wallet.id, playerId, kind: 'BET', amount: '1.00' }) }), wallet.id);
      await holder;
      const dead = await drainQueue(local, local.queues.dlq);
      expect(dead).toHaveLength(1);
      expect((await assertLedgerConsistent(local, wallet.id)).debits).toBe(0);
    } finally {
      await consumerApp.close();
      await local.dispose();
    }
  });

  test('on shutdown in-flight messages finish or are released, never lost or duplicated', async () => {
    const playerId = newPlayerId();
    const wallet = await openWallet(app.baseUrl, '100.00', 'BRL', playerId);
    const second = await startApp(env, { OUTBOX_PUBLISHER_ENABLED: 'false' });
    const ids: string[] = [];
    for (let i = 0; i < 10; i += 1) {
      const data = wagerPayload({ walletId: wallet.id, playerId, kind: 'BET', amount: '1.00' });
      ids.push(data.externalTransactionId);
      await sendToWagerQueue(env, wagerMessage({ data }), `${wallet.id}-${i}`);
    }
    await second.close(); // SIGTERM path: readiness off, consumer drains, workers stop
    expect(second.app.get(WagerSqsConsumer)).toBeDefined();
    await waitFor(async () => {
      for (const id of ids) {
        if (!(await transaction('provider-a', id))) return false;
      }
      return true;
    }, 30_000);
    await waitFor(() => queueEmpty(env.queues.wager), 15_000);
    const state = await assertLedgerConsistent(env, wallet.id);
    expect(state).toMatchObject({ balance: '90.00', debits: 10 });
  });
});
