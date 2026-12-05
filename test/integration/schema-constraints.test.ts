import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Client } from 'pg';
import { migrations } from '../../migrations';
import { Database } from '../../src/shared/infrastructure/persistence/database';
import { TestEnvironment } from '../support/environment';

/** The invariants of section 6 enforced by the schema itself, exercised with plain SQL. */
let env: TestEnvironment;

beforeAll(async () => {
  env = await TestEnvironment.create();
});

afterAll(async () => {
  await env.dispose();
});

const uuid = () => Bun.randomUUIDv7();
const NOW = '2026-07-29T15:00:00Z';

async function sqlError(client: Client, sql: string, params: unknown[] = []): Promise<{ code?: string; constraint?: string } | undefined> {
  try {
    await client.query(sql, params);
    return undefined;
  } catch (error) {
    return error as { code?: string; constraint?: string };
  }
}

/** Inserts a wallet + OPENING transaction + opening ledger entry in one transaction, as the app would. */
async function seedWallet(client: Client, balance = '100.00') {
  const walletId = uuid();
  const txId = uuid();
  await client.query('BEGIN');
  await client.query(
    `INSERT INTO wallets VALUES ($1, $2, 'BRL', $3, 1, $4, $4)`,
    [walletId, uuid(), balance, NOW],
  );
  await client.query(
    `INSERT INTO wager_transactions (id, provider_id, external_transaction_id, idempotency_key, payload_hash, wallet_id,
       player_id, round_id, game_id, kind, amount, currency, status, balance_after, created_at, processed_at)
     VALUES ($1::uuid, 'internal', $1::text, $1::text, $2, $3, $4, 'r', 'g', 'OPENING', $5, 'BRL', 'PROCESSED', $5, $6, $6)`,
    [txId, 'a'.repeat(64), walletId, uuid(), balance, NOW],
  );
  await client.query(
    `INSERT INTO wallet_ledger_entries (id, wallet_id, transaction_id, wallet_version, direction, amount, currency,
       balance_before, balance_after, created_at)
     VALUES ($1, $2, $3, 1, 'CREDIT', $4, 'BRL', 0, $4, $5)`,
    [uuid(), walletId, txId, balance, NOW],
  );
  await client.query('COMMIT');
  return { walletId, txId };
}

describe('schema constraints', () => {
  test('balance can never be negative (23514)', async () => {
    await env.asOwner(async (client) => {
      const error = await sqlError(client, `INSERT INTO wallets VALUES ($1, $2, 'BRL', -0.01, 1, $3, $3)`, [uuid(), uuid(), NOW]);
      expect(error?.code).toBe('23514');
      expect(error?.constraint).toBe('ck_wallet_balance_non_negative');
    });
  });

  test('one wallet per player and currency (23505)', async () => {
    await env.asOwner(async (client) => {
      const playerId = uuid();
      await client.query(`INSERT INTO wallets VALUES ($1, $2, 'BRL', 0, 1, $3, $3)`, [uuid(), playerId, NOW]);
      const error = await sqlError(client, `INSERT INTO wallets VALUES ($1, $2, 'BRL', 0, 1, $3, $3)`, [uuid(), playerId, NOW]);
      expect(error?.code).toBe('23505');
      expect(error?.constraint).toBe('uq_wallet_player_currency');
      await client.query(`INSERT INTO wallets VALUES ($1, $2, 'USD', 0, 1, $3, $3)`, [uuid(), playerId, NOW]);
    });
  });

  test('ledger rows cannot be updated, deleted or truncated, even by the owner', async () => {
    await env.asOwner(async (client) => {
      await seedWallet(client);
      for (const statement of [
        `UPDATE wallet_ledger_entries SET amount = amount + 1`,
        `DELETE FROM wallet_ledger_entries`,
        `TRUNCATE wallet_ledger_entries CASCADE`,
      ]) {
        const error = await sqlError(client, statement);
        expect(error?.code).toBe('P0001');
      }
    });
  });

  test('the application role has no UPDATE/DELETE privilege on the ledger', async () => {
    const appClient = new Client({ connectionString: env.appUrl });
    await appClient.connect();
    try {
      expect((await sqlError(appClient, `UPDATE wallet_ledger_entries SET amount = amount`))?.code).toBe('42501');
      expect((await sqlError(appClient, `DELETE FROM wallet_ledger_entries`))?.code).toBe('42501');
    } finally {
      await appClient.end();
    }
  });

  test('ledger arithmetic is checked by the database', async () => {
    await env.asOwner(async (client) => {
      const { walletId, txId } = await seedWallet(client);
      const error = await sqlError(
        client,
        `INSERT INTO wallet_ledger_entries (id, wallet_id, transaction_id, wallet_version, direction, amount, currency,
           balance_before, balance_after, created_at)
         VALUES ($1, $2, $3, 2, 'DEBIT', 30, 'BRL', 100, 80, $4)`,
        [uuid(), walletId, txId, NOW],
      );
      expect(error?.code).toBe('23514');
    });
  });

  test('a wallet version cannot appear twice in the ledger', async () => {
    await env.asOwner(async (client) => {
      const { walletId } = await seedWallet(client);
      const otherTx = uuid();
      await client.query(
        `INSERT INTO wager_transactions (id, provider_id, external_transaction_id, idempotency_key, payload_hash, wallet_id,
           player_id, round_id, game_id, kind, amount, currency, status, created_at)
         VALUES ($1::uuid, 'p', $1::text, $1::text, $2, $3, $4, 'r', 'g', 'BET', 1, 'BRL', 'PENDING', $5)`,
        [otherTx, 'b'.repeat(64), walletId, uuid(), NOW],
      );
      const error = await sqlError(
        client,
        `INSERT INTO wallet_ledger_entries (id, wallet_id, transaction_id, wallet_version, direction, amount, currency,
           balance_before, balance_after, created_at)
         VALUES ($1, $2, $3, 1, 'DEBIT', 1, 'BRL', 100, 99, $4)`,
        [uuid(), walletId, otherTx, NOW],
      );
      expect(error?.code).toBe('23505');
      expect(error?.constraint).toBe('uq_ledger_wallet_version');
    });
  });

  test('a transaction can be reversed only once in total', async () => {
    await env.asOwner(async (client) => {
      const { walletId, txId: referenceId } = await seedWallet(client);
      const insertReversal = (kind: string) =>
        sqlError(
          client,
          `INSERT INTO wager_transactions (id, provider_id, external_transaction_id, idempotency_key, payload_hash, wallet_id,
             player_id, round_id, game_id, kind, amount, currency, reference_external_transaction_id,
             reference_transaction_id, status, balance_after, created_at, processed_at)
           VALUES ($1::uuid, 'p', $1::text, $1::text, $2, $3, $4, 'r', 'g', $5, 1, 'BRL', 'x', $6, 'PROCESSED', 0, $7, $7)`,
          [uuid(), 'c'.repeat(64), walletId, uuid(), kind, referenceId, NOW],
        );
      expect(await insertReversal('REFUND')).toBeUndefined();
      const error = await insertReversal('ROLLBACK');
      expect(error?.code).toBe('23505');
      expect(error?.constraint).toBe('uq_tx_single_reversal');
    });
  });

  test('status, failure code and reference rules are enforced', async () => {
    await env.asOwner(async (client) => {
      const { walletId } = await seedWallet(client);
      const insert = (kind: string, status: string, failureCode: string | null, reference: string | null) =>
        sqlError(
          client,
          `INSERT INTO wager_transactions (id, provider_id, external_transaction_id, idempotency_key, payload_hash, wallet_id,
             player_id, round_id, game_id, kind, amount, currency, reference_external_transaction_id, status, failure_code,
             created_at, processed_at, next_attempt_at)
           VALUES ($1::uuid, 'p', $1::text, $1::text, $2, $3, $4, 'r', 'g', $5, 1, 'BRL', $6, $7, $8, $9,
                   CASE WHEN $7 IN ('PROCESSED','REJECTED','FAILED') THEN $9::timestamptz END,
                   CASE WHEN $7 = 'PENDING_REFERENCE' THEN $9::timestamptz END)`,
          [uuid(), 'd'.repeat(64), walletId, uuid(), kind, reference, status, failureCode, NOW],
        );
      expect((await insert('BET', 'REJECTED', null, null))?.constraint).toBe('ck_tx_failure_code');
      expect((await insert('BET', 'PROCESSED', 'INSUFFICIENT_FUNDS', null))?.constraint).toBe('ck_tx_failure_code');
      expect((await insert('REFUND', 'PENDING', null, null))?.constraint).toBe('ck_tx_reference');
      expect((await insert('BET', 'PENDING', null, 'x'))?.constraint).toBe('ck_tx_reference');
      expect(await insert('WIN', 'PENDING', null, null)).toBeUndefined();
      expect(await insert('WIN', 'PENDING', null, 'bet-1')).toBeUndefined();
    });
  });

  test('a wallet balance that diverges from its last ledger entry fails at COMMIT', async () => {
    await env.asOwner(async (client) => {
      const { walletId } = await seedWallet(client, '100.00');
      await client.query('BEGIN');
      await client.query(`UPDATE wallets SET balance = 50 WHERE id = $1`, [walletId]);
      const error = await sqlError(client, 'COMMIT');
      expect(error?.code).toBe('23514');
      const { rows } = await client.query(`SELECT balance::text FROM wallets WHERE id = $1`, [walletId]);
      expect(rows[0].balance).toBe('100.00');
    });
  });

  test('NUMERIC round-trips exactly as a string', async () => {
    await env.asOwner(async (client) => {
      const { walletId } = await seedWallet(client, '123456789012.34');
      const { rows } = await client.query(`SELECT balance FROM wallets WHERE id = $1`, [walletId]);
      expect(rows[0].balance).toBe('123456789012.34');
    });
  });
});

describe('migrations', () => {
  test('up → down → up on a clean database', async () => {
    const migrator = await Database.connect({ url: env.ownerUrl, poolMax: 1, statementTimeoutMs: 0 });
    try {
      const reverted = await migrator.getMigrator().down({ to: 0 });
      expect(reverted.length).toBe(migrations.length);
      const tables = await migrator.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM information_schema.tables WHERE table_schema = 'public' AND table_name <> 'mikro_orm_migrations'`,
      );
      expect(tables[0]?.count).toBe('0');
      const applied = await migrator.getMigrator().up();
      expect(applied.length).toBe(migrations.length);
    } finally {
      await migrator.close();
    }
  });
});
