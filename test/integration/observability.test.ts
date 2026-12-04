import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Readiness } from '../../src/shared/infrastructure/http/readiness';
import { http, newPlayerId, openWallet, startApp, submit, wagerPayload, type RunningApp } from '../support/app';
import { TestEnvironment } from '../support/environment';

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

describe('observability', () => {
  test('correlation id is echoed in the response and propagated to emitted events', async () => {
    const playerId = newPlayerId();
    const wallet = await openWallet(app.baseUrl, '10.00', 'BRL', playerId);
    const payload = wagerPayload({ walletId: wallet.id, playerId, kind: 'BET', amount: '1.00' });
    const result = await http(app.baseUrl, 'POST', '/wagering/transactions', {
      body: payload,
      headers: { 'Idempotency-Key': 'corr-test', 'X-Correlation-Id': 'abc-123', Authorization: 'Bearer secret-token' },
    });
    expect(result.headers.get('x-correlation-id')).toBe('abc-123');
    const events = await env.asOwner((c) =>
      c.query(`SELECT payload->>'correlationId' AS correlation FROM outbox_messages WHERE payload->'data'->>'transactionId' = $1`, [
        result.body.transactionId,
      ]),
    );
    expect(events.rows.length).toBe(2);
    expect(events.rows.every((row) => row.correlation === 'abc-123')).toBe(true);
  });

  test('an unsafe correlation id is replaced by a generated one', async () => {
    const result = await http(app.baseUrl, 'GET', '/health/live', { headers: { 'X-Correlation-Id': 'bad id with spaces' } });
    expect(result.headers.get('x-correlation-id')).toMatch(/^[0-9a-f-]{36}$/);
  });

  test('/metrics exposes outcome counters with low-cardinality labels only', async () => {
    const playerId = newPlayerId();
    const wallet = await openWallet(app.baseUrl, '10.00', 'BRL', playerId);
    await submit(app.baseUrl, wagerPayload({ walletId: wallet.id, playerId, kind: 'BET', amount: '1.00' }));
    await submit(app.baseUrl, wagerPayload({ walletId: wallet.id, playerId, kind: 'BET', amount: '100.00' }));
    const metrics = await fetch(`${app.baseUrl}/metrics`).then((r) => r.text());
    expect(metrics).toContain('wager_transactions_total{kind="BET",status="PROCESSED",failure_code="none",source="http"}');
    expect(metrics).toContain('wager_transactions_total{kind="BET",status="REJECTED",failure_code="INSUFFICIENT_FUNDS",source="http"}');
    expect(metrics).toContain('wager_processing_duration_seconds_bucket');
    expect(metrics).toContain('outbox_lag_seconds');
    expect(metrics).not.toContain(wallet.id);
  });

  test('liveness is independent; readiness checks dependencies and shutdown', async () => {
    expect((await http(app.baseUrl, 'GET', '/health/live')).status).toBe(200);
    const ready = await http(app.baseUrl, 'GET', '/health/ready');
    expect(ready.status).toBe(200);
    expect(ready.body).toMatchObject({ checks: { database: 'up', sqs: 'up', shuttingDown: false } });

    const readiness = app.app.get(Readiness);
    readiness.stopAccepting();
    const draining = await http(app.baseUrl, 'GET', '/health/ready');
    expect(draining.status).toBe(503);
    expect((await http(app.baseUrl, 'GET', '/health/live')).status).toBe(200);
  });

  test('readiness is 503 when the database is unreachable', async () => {
    const broken = await startApp(env, {
      SQS_CONSUMER_ENABLED: 'false',
      OUTBOX_PUBLISHER_ENABLED: 'false',
      PENDING_REFERENCE_WORKER_ENABLED: 'false',
      DATABASE_URL: 'postgres://nobody:nothing@127.0.0.1:1/none',
    });
    try {
      expect((await http(broken.baseUrl, 'GET', '/health/live')).status).toBe(200);
      const ready = await http(broken.baseUrl, 'GET', '/health/ready');
      expect(ready.status).toBe(503);
      expect(ready.body).toMatchObject({ checks: { database: 'down' } });
      const write = await http(broken.baseUrl, 'GET', `/wallets/${Bun.randomUUIDv7()}`);
      expect(write.status).toBe(503);
      expect(write.headers.get('retry-after')).toBe('1');
    } finally {
      await broken.close();
    }
  });

  test('OpenAPI documents money as strings', async () => {
    const doc = await fetch(`${app.baseUrl}/docs-json`).then((r) => r.json() as Promise<Record<string, unknown>>);
    expect(JSON.stringify(doc)).toContain('"amount":{"type":"string"');
    expect(JSON.stringify(doc)).not.toContain('"amount":{"type":"number"');
  });
});
