import type { WagerTransaction } from '../domain/wager-transaction';

export interface WagerTransactionRepository {
  /**
   * INSERT … ON CONFLICT DO NOTHING. Returns false when the idempotency key or
   * (providerId, externalTransactionId) already exists. A concurrent insert of
   * the same key blocks on the unique index until the other transaction ends.
   */
  insertIfAbsent(transaction: WagerTransaction): Promise<boolean>;
  update(transaction: WagerTransaction): Promise<void>;
  findById(id: string): Promise<WagerTransaction | undefined>;
  findByIdempotencyKey(idempotencyKey: string): Promise<WagerTransaction | undefined>;
  findByProviderExternalId(providerId: string, externalTransactionId: string): Promise<WagerTransaction | undefined>;
  /** Whether `referenceTransactionId` already has a PROCESSED REFUND or ROLLBACK. */
  hasProcessedReversal(referenceTransactionId: string): Promise<boolean>;
  /** Locks the next due PENDING_REFERENCE transaction with FOR UPDATE SKIP LOCKED. */
  claimNextDuePendingReference(now: Date): Promise<WagerTransaction | undefined>;
  /**
   * Makes PENDING_REFERENCE transactions that reference this operation due now.
   * Uses SKIP LOCKED so it never waits on a row a worker is processing.
   */
  wakeDependents(providerId: string, externalTransactionId: string, now: Date): Promise<void>;
}

export const WAGER_TRANSACTION_REPOSITORY = Symbol('WagerTransactionRepository');
