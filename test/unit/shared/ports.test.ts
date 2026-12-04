import { describe, expect, test } from 'bun:test';
import { loadConfig } from '../../../src/shared/infrastructure/config/app-config';
import { FixedClock, SequentialIdGenerator, T0 } from '../../support/builders';

describe('identifiers and time', () => {
  test('UUID v7 ids are time-ordered (B-tree friendly)', () => {
    const ids = Array.from({ length: 1000 }, () => Bun.randomUUIDv7());
    expect([...ids].sort()).toEqual(ids);
    expect(ids.every((id) => /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id))).toBe(true);
  });

  test('test doubles are deterministic', () => {
    const clock = new FixedClock(T0);
    clock.advance(1500);
    expect(clock.now().toISOString()).toBe('2026-07-29T15:00:01.500Z');
    const ids = new SequentialIdGenerator();
    expect([ids.next(), ids.next()]).toEqual(['00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002']);
  });
});

describe('configuration', () => {
  test('rejects an invalid environment', () => {
    expect(() => loadConfig({ DATABASE_URL: 'not-a-url' })).toThrow('Invalid configuration');
    expect(() => loadConfig({})).toThrow('DATABASE_URL');
  });

  test('applies defaults', () => {
    const config = loadConfig({ DATABASE_URL: 'postgres://u:p@localhost:5432/db' });
    expect(config).toMatchObject({
      PORT: 3000,
      LOCK_TIMEOUT_MS: 2000,
      PENDING_REFERENCE_MAX_ATTEMPTS: 10,
      PENDING_REFERENCE_TTL_MS: 3_600_000,
      SQS_MAX_RECEIVE_COUNT: 5,
      SQS_CONSUMER_ENABLED: true,
    });
  });
});
