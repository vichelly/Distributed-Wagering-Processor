export enum WagerTransactionKind {
  /** Internal: opening credit of a wallet. Never accepted from the API or the queue. */
  Opening = 'OPENING',
  Bet = 'BET',
  Win = 'WIN',
  Loss = 'LOSS',
  Refund = 'REFUND',
  Rollback = 'ROLLBACK',
}

export enum WagerTransactionStatus {
  /** Accepted, not yet applied. */
  Pending = 'PENDING',
  /** Waiting for the referenced transaction to arrive. */
  PendingReference = 'PENDING_REFERENCE',
  /** Applied (terminal). */
  Processed = 'PROCESSED',
  /** Business-rule violation (terminal). */
  Rejected = 'REJECTED',
  /** Permanent infrastructure error (terminal, auditable). */
  Failed = 'FAILED',
}

/**
 * Stable, machine-readable reasons for a REJECTED or FAILED transaction.
 * Each tells the provider whether to resend, fix the payload or give up.
 */
export enum FailureCode {
  /** BET without enough balance — give up. */
  InsufficientFunds = 'INSUFFICIENT_FUNDS',
  /** Reversal that would make the balance negative — escalate to operations. */
  ReversalInsufficientFunds = 'REVERSAL_INSUFFICIENT_FUNDS',
  /** Operation currency differs from the wallet currency — fix the payload. */
  CurrencyMismatch = 'CURRENCY_MISMATCH',
  /** Wallet does not belong to the player — fix the payload. */
  WalletPlayerMismatch = 'WALLET_PLAYER_MISMATCH',
  /** Reference never arrived before the retry limit — resend the original, then the reversal. */
  ReferenceNotFound = 'REFERENCE_NOT_FOUND',
  /** Reference belongs to another player, wallet, currency or round — fix the payload. */
  ReferenceMismatch = 'REFERENCE_MISMATCH',
  /** Reference kind cannot be referenced by this operation — fix the payload. */
  ReferenceKindNotReversible = 'REFERENCE_KIND_NOT_REVERSIBLE',
  /** Reversal amount differs from the reference amount — fix the payload. */
  ReversalAmountMismatch = 'REVERSAL_AMOUNT_MISMATCH',
  /** Reference was already reversed — give up (already done). */
  ReferenceAlreadyReversed = 'REFERENCE_ALREADY_REVERSED',
  /** Reference was rejected or failed — give up. */
  ReferenceNotProcessed = 'REFERENCE_NOT_PROCESSED',
}

export const TERMINAL_STATUSES: ReadonlySet<WagerTransactionStatus> = new Set([
  WagerTransactionStatus.Processed,
  WagerTransactionStatus.Rejected,
  WagerTransactionStatus.Failed,
]);

/** Kinds a provider may submit (OPENING is internal). */
export const EXTERNAL_KINDS = [
  WagerTransactionKind.Bet,
  WagerTransactionKind.Win,
  WagerTransactionKind.Loss,
  WagerTransactionKind.Refund,
  WagerTransactionKind.Rollback,
] as const;

export type ExternalKind = (typeof EXTERNAL_KINDS)[number];
