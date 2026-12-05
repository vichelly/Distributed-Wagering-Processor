import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { OutboxPublisher } from '../../src/shared/infrastructure/workers/outbox-publisher';
import { newPlayerId, openWallet, startApp, submit, wagerPayload, waitFor } from '../support/app';
import { TestEnvironment } from '../support/environment';
import { drainQueue } from '../support/sqs';

let env: TestEnvironment;

beforeAll(async () => {
  env = await TestEnvironment.create();
});

afterAll(async () => {
  await env.dispose();
});

async function pendingOutbox(): Promise<number> {
  const result = await env.asOwner((c) => c.query(`SELECT COUNT(*)::int AS n FROM outbox_messages WHERE published_at IS NULL`));
  return result.rows[0].n as number;
}

describe('transactional outbox', () => {
  test('events committed while no publisher runs are published later by another instance', async () => {
    // Instance A commits financial changes but never publishes (simulates dying before publishing).
    const writer = await startApp(env, { SQS_CONSUMER_ENABLED: 'false', OUTBOX_PUBLISHER_ENABLED: 'false' });
    const playerId = newPlayerId();
    const wallet = await openWallet(writer.baseUrl, '100.00', 'BRL', playerId);
    const bet = await submit(writer.baseUrl, wagerPayload({ walletId: wallet.id, playerId, kind: 'BET', amount: '10.00' }));
    expect(bet.status).toBe(201);
    await writer.close();
    expect(await pendingOutbox()).toBe(4);

    // Instance B takes over and publishes.
    const publisher = await startApp(env, { SQS_CONSUMER_ENABLED: 'false' });
    try {
      await waitFor(async () => (await pendingOutbox()) === 0);
      const events = await drainQueue(env, env.queues.events);
      const ofWallet = events.filter((e) => e.aggregateId === wallet.id);
      expect(ofWallet.map((e) => e.eventType)).toEqual([
        'WagerTransactionProcessed',
        'WalletBalanceChanged',
        'WagerTransactionProcessed',
        'WalletBalanceChanged',
      ]);
      const balanceChanged = ofWallet[3] as { data: Record<string, unknown>; version: number; eventId: string };
      expect(balanceChanged.version).toBe(1);
      expect(balanceChanged.data).toMatchObject({
        direction: 'DEBIT',
        money: { amount: '10.00', currency: 'BRL' },
        balanceBefore: { amount: '100.00', currency: 'BRL' },
        balanceAfter: { amount: '90.00', currency: 'BRL' },
        walletVersion: 2,
      });
    } finally {
      await publisher.close();
    }
  });

  test('three publishers on the same outbox: none lost, and each wallet receives its events in order', async () => {
    const writer = await startApp(env, { SQS_CONSUMER_ENABLED: 'false', OUTBOX_PUBLISHER_ENABLED: 'false' });
    const walletIds: string[] = [];
    for (let i = 0; i < 20; i += 1) {
      const playerId = newPlayerId();
      const wallet = await openWallet(writer.baseUrl, '100.00', 'BRL', playerId);
      walletIds.push(wallet.id);
      for (let j = 0; j < 4; j += 1) {
        await submit(writer.baseUrl, wagerPayload({ walletId: wallet.id, playerId, kind: 'BET', amount: '1.00' }));
      }
    }
    await writer.close();
    const expected = await env.asOwner((c) =>
      c.query(`SELECT id, aggregate_id FROM outbox_messages WHERE published_at IS NULL ORDER BY seq`),
    );
    expect(expected.rows.length).toBe(200);

    // Small batches, so one wallet's events are spread over batches claimed by different publishers.
    const publishers = await Promise.all(
      [1, 2, 3].map(() => startApp(env, { SQS_CONSUMER_ENABLED: 'false', OUTBOX_BATCH_SIZE: '7', OUTBOX_POLL_INTERVAL_MS: '20' })),
    );
    try {
      await waitFor(async () => (await pendingOutbox()) === 0, 30_000);
      const published = await drainQueue(env, env.queues.events);
      const publishedIds = new Set(published.map((e) => e.eventId as string));
      for (const row of expected.rows) {
        expect(publishedIds.has(row.id as string)).toBe(true);
      }
      for (const walletId of walletIds) {
        const committed = expected.rows.filter((r) => r.aggregate_id === walletId).map((r) => r.id as string);
        const delivered = [...new Set(published.filter((e) => e.aggregateId === walletId).map((e) => e.eventId as string))];
        expect(delivered).toEqual(committed);
      }
    } finally {
      await Promise.all(publishers.map((p) => p.close()));
    }
  });

  test('an earlier event waiting for a retry holds back the later events of the same wallet only', async () => {
    const app = await startApp(env, { SQS_CONSUMER_ENABLED: 'false', OUTBOX_PUBLISHER_ENABLED: 'false' });
    try {
      const blockedPlayer = newPlayerId();
      const blocked = await openWallet(app.baseUrl, '100.00', 'BRL', blockedPlayer);
      await submit(app.baseUrl, wagerPayload({ walletId: blocked.id, playerId: blockedPlayer, kind: 'BET', amount: '1.00' }));
      const other = await openWallet(app.baseUrl, '100.00');
      // The first event of `blocked` failed earlier and waits for its retry.
      await env.asOwner((c) =>
        c.query(
          `UPDATE outbox_messages SET attempts = 1, next_attempt_at = now() + interval '1 hour'
            WHERE id = (SELECT id FROM outbox_messages WHERE aggregate_id = $1::uuid ORDER BY seq LIMIT 1)`,
          [blocked.id],
        ),
      );
      const publisher = app.app.get(OutboxPublisher);
      await publisher.publishBatch();
      const firstRound = await drainQueue(env, env.queues.events);
      expect(firstRound.filter((e) => e.aggregateId === blocked.id)).toHaveLength(0);
      expect(firstRound.filter((e) => e.aggregateId === other.id)).toHaveLength(2);

      await env.asOwner((c) => c.query(`UPDATE outbox_messages SET next_attempt_at = now() WHERE aggregate_id = $1::uuid`, [blocked.id]));
      await publisher.publishBatch();
      const secondRound = await drainQueue(env, env.queues.events);
      const committed = await env.asOwner((c) =>
        c.query(`SELECT id FROM outbox_messages WHERE aggregate_id = $1::uuid ORDER BY seq`, [blocked.id]),
      );
      expect(secondRound.filter((e) => e.aggregateId === blocked.id).map((e) => e.eventId)).toEqual(
        committed.rows.map((r) => r.id),
      );
    } finally {
      await app.close();
    }
  });

  test('a broker outage reschedules the batch and it is published when the broker is back', async () => {
    const app = await startApp(env, {
      SQS_CONSUMER_ENABLED: 'false',
      OUTBOX_PUBLISHER_ENABLED: 'false',
      OUTBOX_RETRY_BASE_MS: '10',
      OUTBOX_RETRY_MAX_MS: '50',
    });
    try {
      const playerId = newPlayerId();
      await openWallet(app.baseUrl, '5.00', 'BRL', playerId);
      const publisher = app.app.get(OutboxPublisher);
      const realPublisher = (publisher as unknown as { publisher: { publish: (...a: unknown[]) => Promise<unknown> } }).publisher;
      const original = realPublisher.publish.bind(realPublisher);
      realPublisher.publish = async (messages: unknown) => ({
        published: [],
        failed: (messages as { id: string }[]).map((m) => m.id),
      });
      await publisher.publishBatch();
      const rescheduled = await env.asOwner((c) => c.query(`SELECT MIN(attempts)::int AS attempts FROM outbox_messages WHERE published_at IS NULL`));
      expect(rescheduled.rows[0].attempts).toBeGreaterThanOrEqual(1);

      realPublisher.publish = original;
      await waitFor(async () => {
        await publisher.publishBatch();
        return (await pendingOutbox()) === 0;
      });
      await drainQueue(env, env.queues.events);
    } finally {
      await app.close();
    }
  });

  test('a republished event keeps its eventId', async () => {
    const app = await startApp(env, { SQS_CONSUMER_ENABLED: 'false', OUTBOX_PUBLISHER_ENABLED: 'false' });
    try {
      await openWallet(app.baseUrl, '5.00');
      const publisher = app.app.get(OutboxPublisher);
      await publisher.publishBatch();
      const first = await drainQueue(env, env.queues.events);
      // Simulate a crash after publishing and before COMMIT: the rows go back to pending.
      await env.asOwner((c) => c.query(`UPDATE outbox_messages SET published_at = NULL WHERE id = ANY($1)`, [first.map((e) => e.eventId)]));
      await publisher.publishBatch();
      expect(await pendingOutbox()).toBe(0);
      // The FIFO queue may drop the duplicate (same MessageDeduplicationId within 5 minutes);
      // whatever is delivered again carries the original eventId, so consumers can deduplicate.
      const second = await drainQueue(env, env.queues.events);
      const firstIds = new Set(first.map((e) => e.eventId));
      for (const event of second) {
        expect(firstIds.has(event.eventId)).toBe(true);
      }
    } finally {
      await app.close();
    }
  });
});

