import { describe, expect, test } from 'bun:test';
import { evaluateReference } from '../../../src/modules/wagering/domain/reference-policy';
import { FailureCode, WagerTransactionKind } from '../../../src/modules/wagering/domain/wager-transaction.types';
import { Money } from '../../../src/shared/domain/money';
import { aProcessedTransaction, aTransaction, brl, T0 } from '../../support/builders';

const { Bet, Win, Loss, Refund, Rollback, Opening } = WagerTransactionKind;

const refundOf = (overrides = {}) =>
  aTransaction({ kind: Refund, externalTransactionId: 'refund-1', referenceExternalTransactionId: 'bet-1', ...overrides });
const rollbackOf = (overrides = {}) =>
  aTransaction({ kind: Rollback, externalTransactionId: 'rb-1', referenceExternalTransactionId: 'x', ...overrides });
const processedBet = (overrides = {}) => aProcessedTransaction({ kind: Bet, externalTransactionId: 'bet-1', ...overrides });

const facts = (reference: ReturnType<typeof aTransaction> | undefined, alreadyReversed = false) => ({
  reference,
  alreadyReversed,
});

describe('evaluateReference', () => {
  test('transactions without reference do not need one', () => {
    expect(evaluateReference(aTransaction({ kind: Bet }), facts(undefined)).outcome).toBe('NOT_REQUIRED');
  });

  test('missing reference → wait', () => {
    expect(evaluateReference(refundOf(), facts(undefined)).outcome).toBe('AWAIT_REFERENCE');
  });

  test('reference still pending → wait', () => {
    const pendingReference = aTransaction({ kind: Refund, externalTransactionId: 'r0', referenceExternalTransactionId: 'b0' });
    pendingReference.markPendingReference(brl('1.00'), T0);
    expect(evaluateReference(rollbackOf(), facts(pendingReference)).outcome).toBe('AWAIT_REFERENCE');
  });

  test('rejected reference → REFERENCE_NOT_PROCESSED', () => {
    const rejected = aTransaction({ kind: Bet, externalTransactionId: 'bet-1' });
    rejected.reject(FailureCode.InsufficientFunds, brl('1.00'), T0);
    expect(evaluateReference(refundOf(), facts(rejected))).toEqual({
      outcome: 'REJECT',
      code: FailureCode.ReferenceNotProcessed,
    });
  });

  test.each([
    ['player', { playerId: 'player-2' }],
    ['wallet', { walletId: 'wallet-2' }],
    ['round', { roundId: 'round-2' }],
    ['currency', { money: Money.from({ amount: '25.00', currency: 'USD' }) }],
  ])('different %s → REFERENCE_MISMATCH', (_label, overrides) => {
    expect(evaluateReference(refundOf(), facts(processedBet(overrides)))).toEqual({
      outcome: 'REJECT',
      code: FailureCode.ReferenceMismatch,
    });
  });

  test.each([
    ['REFUND of WIN', refundOf, Win],
    ['REFUND of LOSS', refundOf, Loss],
    ['ROLLBACK of LOSS', rollbackOf, Loss],
    ['ROLLBACK of OPENING', rollbackOf, Opening],
    ['WIN referencing a WIN', () => aTransaction({ kind: Win, externalTransactionId: 'w2', referenceExternalTransactionId: 'w1' }), Win],
  ])('%s → REFERENCE_KIND_NOT_REVERSIBLE', (_label, build, referenceKind) => {
    const reference = aProcessedTransaction({ kind: referenceKind, externalTransactionId: 'ref' });
    expect(evaluateReference(build(), facts(reference))).toEqual({
      outcome: 'REJECT',
      code: FailureCode.ReferenceKindNotReversible,
    });
  });

  test('ROLLBACK of ROLLBACK is not allowed', () => {
    const reference = aProcessedTransaction({ kind: Rollback, externalTransactionId: 'rb-0', referenceExternalTransactionId: 'b' });
    expect(evaluateReference(rollbackOf(), facts(reference))).toEqual({
      outcome: 'REJECT',
      code: FailureCode.ReferenceKindNotReversible,
    });
  });

  test('different amount → REVERSAL_AMOUNT_MISMATCH', () => {
    expect(evaluateReference(refundOf({ money: brl('10.00') }), facts(processedBet()))).toEqual({
      outcome: 'REJECT',
      code: FailureCode.ReversalAmountMismatch,
    });
  });

  test('already reversed → REFERENCE_ALREADY_REVERSED', () => {
    expect(evaluateReference(refundOf(), facts(processedBet(), true))).toEqual({
      outcome: 'REJECT',
      code: FailureCode.ReferenceAlreadyReversed,
    });
  });

  test.each([
    ['REFUND of BET', refundOf, Bet, {}],
    ['ROLLBACK of BET', rollbackOf, Bet, {}],
    ['ROLLBACK of WIN', rollbackOf, Win, {}],
    ['ROLLBACK of REFUND', rollbackOf, Refund, { referenceExternalTransactionId: 'bet-0' }],
  ])('%s is accepted', (_label, build, referenceKind, extra) => {
    const reference = aProcessedTransaction({ kind: referenceKind, externalTransactionId: 'ref', ...extra });
    const decision = evaluateReference(build(), facts(reference));
    expect(decision.outcome).toBe('ACCEPT');
  });

  test('WIN referencing a BET does not need the same amount', () => {
    const win = aTransaction({ kind: Win, externalTransactionId: 'win-1', referenceExternalTransactionId: 'bet-1', money: brl('99.00') });
    expect(evaluateReference(win, facts(processedBet())).outcome).toBe('ACCEPT');
  });

  test('validation stops at the first failure (not processed beats mismatch)', () => {
    const rejected = aTransaction({ kind: Bet, externalTransactionId: 'bet-1', playerId: 'other' });
    rejected.reject(FailureCode.InsufficientFunds, brl('1.00'), T0);
    expect(evaluateReference(refundOf(), facts(rejected))).toEqual({
      outcome: 'REJECT',
      code: FailureCode.ReferenceNotProcessed,
    });
  });
});
