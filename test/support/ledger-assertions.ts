import { expect } from 'bun:test';
import type { TestEnvironment } from './environment';

export interface WalletLedgerState {
  readonly balance: string;
  readonly version: number;
  readonly ledgerSum: string;
  readonly entries: number;
  readonly lastBalanceAfter: string | null;
  readonly lastVersion: number | null;
  readonly debits: number;
  readonly credits: number;
}

export async function walletLedgerState(env: TestEnvironment, walletId: string): Promise<WalletLedgerState> {
  return env.asOwner(async (client) => {
    const { rows } = await client.query(
      `SELECT w.balance::text AS balance, w.version,
              COALESCE((SELECT SUM(CASE direction WHEN 'CREDIT' THEN amount ELSE -amount END)
                          FROM wallet_ledger_entries WHERE wallet_id = w.id), 0)::numeric(19,2)::text AS ledger_sum,
              (SELECT COUNT(*) FROM wallet_ledger_entries WHERE wallet_id = w.id)::int AS entries,
              (SELECT COUNT(*) FROM wallet_ledger_entries WHERE wallet_id = w.id AND direction = 'DEBIT')::int AS debits,
              (SELECT COUNT(*) FROM wallet_ledger_entries WHERE wallet_id = w.id AND direction = 'CREDIT')::int AS credits,
              (SELECT balance_after::text FROM wallet_ledger_entries WHERE wallet_id = w.id ORDER BY wallet_version DESC LIMIT 1)
                AS last_balance_after,
              (SELECT wallet_version FROM wallet_ledger_entries WHERE wallet_id = w.id ORDER BY wallet_version DESC LIMIT 1)
                AS last_version
         FROM wallets w WHERE w.id = $1`,
      [walletId],
    );
    const row = rows[0];
    return {
      balance: row.balance,
      version: row.version,
      ledgerSum: row.ledger_sum,
      entries: row.entries,
      lastBalanceAfter: row.last_balance_after,
      lastVersion: row.last_version,
      debits: row.debits,
      credits: row.credits,
    };
  });
}

/** The final invariant of every test: wallet.balance == balance rebuilt from the ledger. */
export async function assertLedgerConsistent(env: TestEnvironment, walletId: string): Promise<WalletLedgerState> {
  const state = await walletLedgerState(env, walletId);
  expect(state.balance).toBe(state.ledgerSum);
  if (state.entries > 0) {
    expect(state.lastBalanceAfter).toBe(state.balance);
    expect(state.lastVersion).toBe(state.version);
  } else {
    expect(state.balance).toBe('0.00');
    expect(state.version).toBe(1);
  }
  return state;
}
