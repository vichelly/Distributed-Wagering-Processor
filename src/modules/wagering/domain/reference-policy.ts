import { WagerTransaction } from './wager-transaction';
import { FailureCode, WagerTransactionKind, WagerTransactionStatus } from './wager-transaction.types';

export type ReferenceDecision =
  | { readonly outcome: 'NOT_REQUIRED' }
  | { readonly outcome: 'AWAIT_REFERENCE' }
  | { readonly outcome: 'REJECT'; readonly code: FailureCode }
  | { readonly outcome: 'ACCEPT'; readonly reference: WagerTransaction };

/** Which kinds each operation may reference. */
const REFERENCEABLE_KINDS: Readonly<Partial<Record<WagerTransactionKind, ReadonlySet<WagerTransactionKind>>>> = {
  [WagerTransactionKind.Refund]: new Set([WagerTransactionKind.Bet]),
  [WagerTransactionKind.Rollback]: new Set([
    WagerTransactionKind.Bet,
    WagerTransactionKind.Win,
    WagerTransactionKind.Refund,
  ]),
  [WagerTransactionKind.Win]: new Set([WagerTransactionKind.Bet]),
};

export interface ReferenceFacts {
  /** The referenced transaction resolved by (providerId, referenceExternalTransactionId), if any. */
  readonly reference: WagerTransaction | undefined;
  /** Whether the reference already has a PROCESSED reversal (REFUND or ROLLBACK). */
  readonly alreadyReversed: boolean;
}

/**
 * Validates the reference of a transaction, stopping at the first failure:
 * missing/not yet terminal → wait; rejected/failed → REFERENCE_NOT_PROCESSED;
 * different player/wallet/currency/round → REFERENCE_MISMATCH; kind not
 * allowed → REFERENCE_KIND_NOT_REVERSIBLE; different amount (reversals only) →
 * REVERSAL_AMOUNT_MISMATCH; already reversed → REFERENCE_ALREADY_REVERSED.
 *
 * A transaction can be reversed at most once in total (REFUND or ROLLBACK),
 * which is stricter than "once per kind" and prevents a BET from being
 * credited back twice. Insufficient funds for a reversal is decided by the
 * Wallet when the movement is applied.
 */
export function evaluateReference(transaction: WagerTransaction, facts: ReferenceFacts): ReferenceDecision {
  if (!transaction.hasReference()) {
    return { outcome: 'NOT_REQUIRED' };
  }
  const { reference } = facts;
  if (!reference || reference.isAwaitingReference()) {
    return { outcome: 'AWAIT_REFERENCE' };
  }
  if (reference.status !== WagerTransactionStatus.Processed) {
    return reject(FailureCode.ReferenceNotProcessed);
  }
  if (
    reference.playerId !== transaction.playerId ||
    reference.walletId !== transaction.walletId ||
    reference.roundId !== transaction.roundId ||
    reference.providerId !== transaction.providerId ||
    !reference.money.hasCurrency(transaction.money.currency)
  ) {
    return reject(FailureCode.ReferenceMismatch);
  }
  if (!REFERENCEABLE_KINDS[transaction.kind]?.has(reference.kind)) {
    return reject(FailureCode.ReferenceKindNotReversible);
  }
  if (transaction.isReversal()) {
    if (!reference.money.equals(transaction.money)) {
      return reject(FailureCode.ReversalAmountMismatch);
    }
    if (facts.alreadyReversed) {
      return reject(FailureCode.ReferenceAlreadyReversed);
    }
  }
  return { outcome: 'ACCEPT', reference };
}

function reject(code: FailureCode): ReferenceDecision {
  return { outcome: 'REJECT', code };
}
