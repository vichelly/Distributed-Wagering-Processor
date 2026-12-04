import type { Database } from '../../../shared/infrastructure/persistence/database';
import { amountOf, toDate, toMoney } from '../../../shared/infrastructure/persistence/row-mapping';
import { Money } from '../../../shared/domain/money';
import { LedgerDirection, WalletLedgerEntry } from '../domain/wallet-ledger-entry';
import type { LedgerPageEntry, LedgerRepository, LedgerSummary } from '../application/ports';

interface LedgerRow {
  id: string;
  /** bigint as text: never through a JS number. */
  seq_text: string;
  wallet_id: string;
  transaction_id: string;
  wallet_version: number;
  direction: LedgerDirection;
  amount: string;
  currency: string;
  balance_before: string;
  balance_after: string;
  created_at: string | Date;
}

interface SummaryRow {
  calculated: string;
  entries: string;
  last_balance_after: string | null;
  last_wallet_version: number | null;
}

function toEntry(row: LedgerRow): LedgerPageEntry {
  return {
    seq: BigInt(row.seq_text),
    entry: WalletLedgerEntry.rehydrate({
      id: row.id,
      walletId: row.wallet_id,
      transactionId: row.transaction_id,
      walletVersion: row.wallet_version,
      direction: row.direction,
      money: toMoney(row.amount, row.currency),
      balanceBefore: toMoney(row.balance_before, row.currency),
      balanceAfter: toMoney(row.balance_after, row.currency),
      createdAt: toDate(row.created_at),
    }),
  };
}

export class PgLedgerRepository implements LedgerRepository {
  constructor(private readonly db: Database) {}

  async append(entry: WalletLedgerEntry): Promise<void> {
    await this.db.query(
      `INSERT INTO wallet_ledger_entries
         (id, wallet_id, transaction_id, wallet_version, direction, amount, currency, balance_before, balance_after, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        entry.id,
        entry.walletId,
        entry.transactionId,
        entry.walletVersion,
        entry.direction,
        amountOf(entry.money),
        entry.money.currency,
        amountOf(entry.balanceBefore),
        amountOf(entry.balanceAfter),
        entry.createdAt,
      ],
    );
  }

  async page(walletId: string, options: { beforeSeq?: bigint | undefined; limit: number }): Promise<LedgerPageEntry[]> {
    const rows = await this.db.query<LedgerRow>(
      `SELECT id, seq::text AS seq_text, wallet_id, transaction_id, wallet_version, direction, amount, currency,
              balance_before, balance_after, created_at
         FROM wallet_ledger_entries
        WHERE wallet_id = $1 AND ($2::bigint IS NULL OR seq < $2::bigint)
        ORDER BY wallet_ledger_entries.seq DESC
        LIMIT $3`,
      [walletId, options.beforeSeq === undefined ? null : options.beforeSeq.toString(), options.limit],
    );
    return rows.map(toEntry);
  }

  async summarize(walletId: string, currency: string): Promise<LedgerSummary> {
    const [row] = await this.db.query<SummaryRow>(
      `SELECT COALESCE(SUM(CASE direction WHEN 'CREDIT' THEN amount ELSE -amount END), 0)::numeric(19,2)::text AS calculated,
              COUNT(*)::text AS entries,
              (SELECT balance_after FROM wallet_ledger_entries WHERE wallet_id = $1 ORDER BY wallet_version DESC LIMIT 1)
                AS last_balance_after,
              (SELECT wallet_version FROM wallet_ledger_entries WHERE wallet_id = $1 ORDER BY wallet_version DESC LIMIT 1)
                AS last_wallet_version
         FROM wallet_ledger_entries
        WHERE wallet_id = $1`,
      [walletId],
    );
    if (!row) {
      throw new Error('Ledger summary query returned no row');
    }
    return {
      calculatedBalance: parseSignedAmount(row.calculated, currency),
      entries: Number.parseInt(row.entries, 10),
      lastBalanceAfter: row.last_balance_after === null ? undefined : toMoney(row.last_balance_after, currency),
      lastWalletVersion: row.last_wallet_version ?? undefined,
    };
  }
}

/** The ledger sum is a NUMERIC that may, in a corrupted ledger, be negative. */
function parseSignedAmount(value: string, currency: string): Money {
  return value.startsWith('-') ? Money.from({ amount: value.slice(1), currency }).negate() : Money.from({ amount: value, currency });
}
