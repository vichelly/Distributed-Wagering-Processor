import type { NestExpressApplication } from '@nestjs/platform-express';
import { expect } from 'bun:test';
import { createApp } from '../../src/bootstrap';
import type { TestEnvironment } from './environment';

export interface RunningApp {
  readonly app: NestExpressApplication;
  readonly baseUrl: string;
  close(): Promise<void>;
}

/** Boots a real application instance (HTTP + workers) against a test environment. */
export async function startApp(env: TestEnvironment, overrides: Record<string, string> = {}): Promise<RunningApp> {
  const app = await createApp(env.config(overrides));
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address() as { port: number };
  return { app, baseUrl: `http://127.0.0.1:${address.port}`, close: () => app.close() };
}

export interface HttpResult<T = Record<string, unknown>> {
  readonly status: number;
  readonly body: T;
  readonly headers: Headers;
}

export async function http<T = Record<string, unknown>>(
  baseUrl: string,
  method: string,
  path: string,
  options: { body?: unknown; headers?: Record<string, string> } = {},
): Promise<HttpResult<T>> {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...options.headers },
    ...(options.body === undefined ? {} : { body: typeof options.body === 'string' ? options.body : JSON.stringify(options.body) }),
  });
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : {}) as T, headers: response.headers };
}

export function newPlayerId(): string {
  return Bun.randomUUIDv7();
}

export async function openWallet(baseUrl: string, amount: string, currency = 'BRL', playerId = newPlayerId()) {
  const result = await http<{ id: string; playerId: string; balance: { amount: string }; version: number }>(
    baseUrl,
    'POST',
    '/wallets',
    { body: { playerId, initialBalance: { amount, currency } } },
  );
  expect(result.status).toBe(201);
  return result.body;
}

export interface WagerInput {
  readonly walletId: string;
  readonly playerId: string;
  readonly kind: string;
  readonly amount: string;
  readonly externalTransactionId?: string;
  readonly referenceExternalTransactionId?: string;
  readonly roundId?: string;
  readonly currency?: string;
  readonly providerId?: string;
}

export function wagerPayload(input: WagerInput) {
  const providerId = input.providerId ?? 'provider-a';
  const externalTransactionId = input.externalTransactionId ?? `tx-${Bun.randomUUIDv7()}`;
  return {
    providerId,
    externalTransactionId,
    playerId: input.playerId,
    walletId: input.walletId,
    roundId: input.roundId ?? 'round-1',
    gameId: 'fortune-chimp',
    kind: input.kind,
    money: { amount: input.amount, currency: input.currency ?? 'BRL' },
    ...(input.referenceExternalTransactionId ? { referenceExternalTransactionId: input.referenceExternalTransactionId } : {}),
  };
}

export function submit(baseUrl: string, payload: ReturnType<typeof wagerPayload>, idempotencyKey?: string) {
  return http<Record<string, unknown> & { status: string; balance: { amount: string }; idempotentReplay: boolean }>(
    baseUrl,
    'POST',
    '/wagering/transactions',
    {
      body: payload,
      headers: { 'Idempotency-Key': idempotencyKey ?? `${payload.providerId}:${payload.externalTransactionId}` },
    },
  );
}

/** Polls `condition` until it returns a truthy value or the timeout expires (no fixed sleeps). */
export async function waitFor<T>(condition: () => Promise<T | undefined | false>, timeoutMs = 10_000, everyMs = 50): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await condition();
      if (value) {
        return value;
      }
    } catch (error) {
      last = error;
    }
    await Bun.sleep(everyMs);
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms${last ? `: ${String(last)}` : ''}`);
}
