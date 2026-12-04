import type { Database } from '../../../shared/infrastructure/persistence/database';
import {
  amountOf,
  toDate,
  toMoney,
  toOptionalDate,
  toOptionalMoney,
  toOptionalString,
} from '../../../shared/infrastructure/persistence/row-mapping';
import { WagerTransaction } from '../domain/wager-transaction';
import type { FailureCode, WagerTransactionKind, WagerTransactionStatus } from '../domain/wager-transaction.types';
import type { WagerTransactionRepository } from '../application/ports';

interface WagerTransactionRow {
  id: string;
  provider_id: string;
  external_transaction_id: string;
  idempotency_key: string;
  payload_hash: string;
  wallet_id: string;
  player_id: string;
  round_id: string;
  game_id: string;
  kind: WagerTransactionKind;
  amount: string;
  currency: string;
  reference_external_transaction_id: string | null;
  reference_transaction_id: string | null;
  status: WagerTransactionStatus;
  failure_code: FailureCode | null;
  balance_after: string | null;
  attempts: number;
  next_attempt_at: string | Date | null;
  created_at: string | Date;
  processed_at: string | Date | null;
}

const COLUMNS = `id, provider_id, external_transaction_id, idempotency_key, payload_hash, wallet_id, player_id,
  round_id, game_id, kind, amount, currency, reference_external_transaction_id, reference_transaction_id, status,
  failure_code, balance_after, attempts, next_attempt_at, created_at, processed_at`;

function toTransaction(row: WagerTransactionRow): WagerTransaction {
  return WagerTransaction.rehydrate({
    id: row.id,
    providerId: row.provider_id,
    externalTransactionId: row.external_transaction_id,
    idempotencyKey: row.idempotency_key,
    payloadHash: row.payload_hash,
    walletId: row.wallet_id,
    playerId: row.player_id,
    roundId: row.round_id,
    gameId: row.game_id,
    kind: row.kind,
    money: toMoney(row.amount, row.currency),
    referenceExternalTransactionId: toOptionalString(row.reference_external_transaction_id),
    createdAt: toDate(row.created_at),
    status: row.status,
    referenceTransactionId: toOptionalString(row.reference_transaction_id),
    failureCode: row.failure_code ?? undefined,
    balanceAfter: toOptionalMoney(row.balance_after, row.currency),
    processedAt: toOptionalDate(row.processed_at),
    attempts: row.attempts,
    nextAttemptAt: toOptionalDate(row.next_attempt_at),
  });
}

export class PgWagerTransactionRepository implements WagerTransactionRepository {
  constructor(private readonly db: Database) {}

  async insertIfAbsent(tx: WagerTransaction): Promise<boolean> {
    const rows = await this.db.query(
      `INSERT INTO wager_transactions (${COLUMNS})
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21)
       ON CONFLICT DO NOTHING
       RETURNING id`,
      [
        tx.id,
        tx.providerId,
        tx.externalTransactionId,
        tx.idempotencyKey,
        tx.payloadHash,
        tx.walletId,
        tx.playerId,
        tx.roundId,
        tx.gameId,
        tx.kind,
        amountOf(tx.money),
        tx.money.currency,
        tx.referenceExternalTransactionId ?? null,
        tx.referenceTransactionId ?? null,
        tx.status,
        tx.failureCode ?? null,
        tx.balanceAfter ? amountOf(tx.balanceAfter) : null,
        tx.attempts,
        tx.nextAttemptAt ?? null,
        tx.createdAt,
        tx.processedAt ?? null,
      ],
    );
    return rows.length === 1;
  }

  async update(tx: WagerTransaction): Promise<void> {
    const rows = await this.db.query(
      `UPDATE wager_transactions
          SET status = $2, reference_transaction_id = $3, failure_code = $4, balance_after = $5,
              attempts = $6, next_attempt_at = $7, processed_at = $8
        WHERE id = $1
        RETURNING id`,
      [
        tx.id,
        tx.status,
        tx.referenceTransactionId ?? null,
        tx.failureCode ?? null,
        tx.balanceAfter ? amountOf(tx.balanceAfter) : null,
        tx.attempts,
        tx.nextAttemptAt ?? null,
        tx.processedAt ?? null,
      ],
    );
    if (rows.length !== 1) {
      throw new Error(`Wager transaction ${tx.id} not found for update`);
    }
  }

  async findById(id: string): Promise<WagerTransaction | undefined> {
    const [row] = await this.db.query<WagerTransactionRow>(`SELECT ${COLUMNS} FROM wager_transactions WHERE id = $1`, [id]);
    return row ? toTransaction(row) : undefined;
  }

  async findByIdempotencyKey(idempotencyKey: string): Promise<WagerTransaction | undefined> {
    const [row] = await this.db.query<WagerTransactionRow>(
      `SELECT ${COLUMNS} FROM wager_transactions WHERE idempotency_key = $1`,
      [idempotencyKey],
    );
    return row ? toTransaction(row) : undefined;
  }

  async findByProviderExternalId(providerId: string, externalTransactionId: string): Promise<WagerTransaction | undefined> {
    const [row] = await this.db.query<WagerTransactionRow>(
      `SELECT ${COLUMNS} FROM wager_transactions WHERE provider_id = $1 AND external_transaction_id = $2`,
      [providerId, externalTransactionId],
    );
    return row ? toTransaction(row) : undefined;
  }

  async hasProcessedReversal(referenceTransactionId: string): Promise<boolean> {
    const rows = await this.db.query(
      `SELECT 1 FROM wager_transactions
        WHERE reference_transaction_id = $1 AND status = 'PROCESSED' AND kind IN ('REFUND', 'ROLLBACK')
        LIMIT 1`,
      [referenceTransactionId],
    );
    return rows.length > 0;
  }

  async claimNextDuePendingReference(now: Date): Promise<WagerTransaction | undefined> {
    const [row] = await this.db.query<WagerTransactionRow>(
      `SELECT ${COLUMNS} FROM wager_transactions
        WHERE status = 'PENDING_REFERENCE' AND next_attempt_at <= $1
        ORDER BY next_attempt_at
        LIMIT 1
        FOR UPDATE SKIP LOCKED`,
      [now],
    );
    return row ? toTransaction(row) : undefined;
  }

  async wakeDependents(providerId: string, externalTransactionId: string, now: Date): Promise<void> {
    await this.db.query(
      `UPDATE wager_transactions SET next_attempt_at = $3
        WHERE id IN (
          SELECT id FROM wager_transactions
           WHERE status = 'PENDING_REFERENCE' AND provider_id = $1 AND reference_external_transaction_id = $2
             AND next_attempt_at > $3
           FOR UPDATE SKIP LOCKED)`,
      [providerId, externalTransactionId, now],
    );
  }
}
