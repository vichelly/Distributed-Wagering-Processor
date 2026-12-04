import type { Database } from '../../../shared/infrastructure/persistence/database';
import { isUniqueViolation } from '../../../shared/infrastructure/persistence/pg-errors';
import { amountOf, toDate, toMoney } from '../../../shared/infrastructure/persistence/row-mapping';
import { Wallet } from '../domain/wallet';
import { StaleWalletError, WalletAlreadyExistsError, type WalletRepository } from '../application/ports';

interface WalletRow {
  id: string;
  player_id: string;
  currency: string;
  balance: string;
  version: number;
  created_at: string | Date;
  updated_at: string | Date;
}

const COLUMNS = 'id, player_id, currency, balance, version, created_at, updated_at';

function toWallet(row: WalletRow): Wallet {
  return Wallet.rehydrate({
    id: row.id,
    playerId: row.player_id,
    currency: row.currency,
    balance: toMoney(row.balance, row.currency),
    version: row.version,
    createdAt: toDate(row.created_at),
    updatedAt: toDate(row.updated_at),
  });
}

export class PgWalletRepository implements WalletRepository {
  constructor(private readonly db: Database) {}

  async findById(id: string): Promise<Wallet | undefined> {
    const [row] = await this.db.query<WalletRow>(`SELECT ${COLUMNS} FROM wallets WHERE id = $1`, [id]);
    return row ? toWallet(row) : undefined;
  }

  async exists(id: string): Promise<boolean> {
    const rows = await this.db.query(`SELECT 1 FROM wallets WHERE id = $1`, [id]);
    return rows.length > 0;
  }

  /**
   * FOR NO KEY UPDATE, not FOR UPDATE: inserting a transaction or ledger entry
   * checks the wallet foreign key with FOR KEY SHARE. FOR UPDATE conflicts with
   * KEY SHARE, so two concurrent operations on the same wallet would each hold
   * KEY SHARE and wait for the other's FOR UPDATE — a deadlock. NO KEY UPDATE
   * still serializes every balance change of the wallet (it conflicts with
   * itself) but not with FK checks; the wallet key is never updated.
   */
  async findByIdForUpdate(id: string): Promise<Wallet | undefined> {
    const [row] = await this.db.query<WalletRow>(`SELECT ${COLUMNS} FROM wallets WHERE id = $1 FOR NO KEY UPDATE`, [id]);
    return row ? toWallet(row) : undefined;
  }

  async insert(wallet: Wallet): Promise<void> {
    try {
      await this.db.query(
        `INSERT INTO wallets (id, player_id, currency, balance, version, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          wallet.id,
          wallet.playerId,
          wallet.currency,
          amountOf(wallet.balance),
          wallet.version,
          wallet.createdAt,
          wallet.updatedAt,
        ],
      );
    } catch (error) {
      if (isUniqueViolation(error, 'uq_wallet_player_currency')) {
        throw new WalletAlreadyExistsError(wallet.playerId, wallet.currency);
      }
      throw error;
    }
  }

  async update(wallet: Wallet, expectedVersion: number): Promise<void> {
    const rows = await this.db.query(
      `UPDATE wallets SET balance = $2, version = $3, updated_at = $4
        WHERE id = $1 AND version = $5
        RETURNING id`,
      [wallet.id, amountOf(wallet.balance), wallet.version, wallet.updatedAt, expectedVersion],
    );
    if (rows.length !== 1) {
      throw new StaleWalletError(wallet.id, expectedVersion);
    }
  }
}
