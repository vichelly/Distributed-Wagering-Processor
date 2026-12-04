import { describe, expect, test } from 'bun:test';
import {
  InvalidTransactionStateError,
  InvalidWagerTransactionError,
} from '../../../src/modules/wagering/domain/wager-transaction';
import {
  FailureCode,
  WagerTransactionKind,
  WagerTransactionStatus,
} from '../../../src/modules/wagering/domain/wager-transaction.types';
import { LedgerDirection } from '../../../src/modules/wallet/domain/wallet-ledger-entry';
import { aProcessedTransaction, aTransaction, brl, T0 } from '../../support/builders';

const { Bet, Win, Loss, Refund, Rollback, Opening } = WagerTransactionKind;

describe('WagerTransaction', () => {
  describe('create', () => {
    test('is born PENDING with no outcome', () => {
      const tx = aTransaction();
      expect(tx.status).toBe(WagerTransactionStatus.Pending);
      expect(tx.isTerminal()).toBe(false);
      expect(tx.failureCode).toBeUndefined();
      expect(tx.attempts).toBe(0);
    });

    test.each([Refund, Rollback])('%s requires a reference', (kind) => {
      expect(() => aTransaction({ kind })).toThrow(InvalidWagerTransactionError);
      expect(aTransaction({ kind, referenceExternalTransactionId: 'bet-1' }).requiresReference()).toBe(true);
    });

    test.each([Bet, Loss, Opening])('%s must not carry a reference', (kind) => {
      expect(() => aTransaction({ kind, referenceExternalTransactionId: 'x' })).toThrow(InvalidWagerTransactionError);
    });

    test('WIN may carry a reference', () => {
      expect(aTransaction({ kind: Win, referenceExternalTransactionId: 'bet-1' }).hasReference()).toBe(true);
      expect(aTransaction({ kind: Win }).hasReference()).toBe(false);
    });

    test('only LOSS accepts a zero amount', () => {
      expect(aTransaction({ kind: Loss, money: brl('0.00') }).money.isZero()).toBe(true);
      expect(() => aTransaction({ kind: Bet, money: brl('0.00') })).toThrow(InvalidWagerTransactionError);
      expect(() => aTransaction({ kind: Win, money: brl('0.00') })).toThrow(InvalidWagerTransactionError);
    });
  });

  describe('transitions', () => {
    test('PENDING → PROCESSED records reference, observed balance and time', () => {
      const tx = aTransaction();
      tx.markProcessed('ref-id', brl('75.00'), T0);
      expect(tx.status).toBe(WagerTransactionStatus.Processed);
      expect(tx.referenceTransactionId).toBe('ref-id');
      expect(tx.balanceAfter?.equals(brl('75.00'))).toBe(true);
      expect(tx.processedAt).toEqual(T0);
      expect(tx.isTerminal()).toBe(true);
    });

    test('PENDING → REJECTED carries the failure code', () => {
      const tx = aTransaction();
      tx.reject(FailureCode.InsufficientFunds, brl('10.00'), T0);
      expect(tx.status).toBe(WagerTransactionStatus.Rejected);
      expect(tx.failureCode).toBe(FailureCode.InsufficientFunds);
    });

    test('PENDING_REFERENCE counts retries and can still be resolved', () => {
      const tx = aTransaction({ kind: Refund, referenceExternalTransactionId: 'bet-1' });
      tx.markPendingReference(brl('1.00'), new Date(T0.getTime() + 1000));
      expect(tx.attempts).toBe(0);
      tx.markPendingReference(brl('1.00'), new Date(T0.getTime() + 2000));
      expect(tx.attempts).toBe(1);
      expect(tx.nextAttemptAt).toEqual(new Date(T0.getTime() + 2000));
      tx.markProcessed('bet-id', brl('26.00'), T0);
      expect(tx.status).toBe(WagerTransactionStatus.Processed);
      expect(tx.nextAttemptAt).toBeUndefined();
    });

    test.each([
      ['PROCESSED', (tx: ReturnType<typeof aTransaction>) => tx.markProcessed(undefined, brl('1.00'), T0)],
      ['REJECTED', (tx: ReturnType<typeof aTransaction>) => tx.reject(FailureCode.InsufficientFunds, brl('1.00'), T0)],
      ['FAILED', (tx: ReturnType<typeof aTransaction>) => tx.fail(FailureCode.ReferenceNotFound, T0)],
    ])('%s is terminal', (_label, finish) => {
      const tx = aTransaction();
      finish(tx);
      expect(() => tx.markProcessed(undefined, brl('1.00'), T0)).toThrow(InvalidTransactionStateError);
      expect(() => tx.reject(FailureCode.InsufficientFunds, brl('1.00'), T0)).toThrow(InvalidTransactionStateError);
      expect(() => tx.markPendingReference(brl('1.00'), T0)).toThrow(InvalidTransactionStateError);
      expect(() => tx.fail(FailureCode.ReferenceNotFound, T0)).toThrow(InvalidTransactionStateError);
    });
  });

  describe('queries', () => {
    test('affectsBalance is false only for LOSS', () => {
      expect(aTransaction({ kind: Loss }).affectsBalance()).toBe(false);
      expect(aTransaction({ kind: Bet }).affectsBalance()).toBe(true);
      expect(aTransaction({ kind: Win }).affectsBalance()).toBe(true);
    });

    test('matchesPayload compares the payload hash', () => {
      const tx = aTransaction({ payloadHash: 'b'.repeat(64) });
      expect(tx.matchesPayload('b'.repeat(64))).toBe(true);
      expect(tx.matchesPayload('c'.repeat(64))).toBe(false);
    });

    test('ledgerDirectionFor', () => {
      expect(aTransaction({ kind: Bet }).ledgerDirectionFor()).toBe(LedgerDirection.Debit);
      expect(aTransaction({ kind: Win }).ledgerDirectionFor()).toBe(LedgerDirection.Credit);
      expect(aTransaction({ kind: Opening }).ledgerDirectionFor()).toBe(LedgerDirection.Credit);
      const refund = aTransaction({ kind: Refund, referenceExternalTransactionId: 'b' });
      expect(refund.ledgerDirectionFor()).toBe(LedgerDirection.Credit);

      const rollback = aTransaction({ kind: Rollback, referenceExternalTransactionId: 'x' });
      expect(rollback.ledgerDirectionFor(aProcessedTransaction({ kind: Bet }))).toBe(LedgerDirection.Credit);
      expect(rollback.ledgerDirectionFor(aProcessedTransaction({ kind: Win }))).toBe(LedgerDirection.Debit);
      expect(
        rollback.ledgerDirectionFor(aProcessedTransaction({ kind: Refund, referenceExternalTransactionId: 'b' })),
      ).toBe(LedgerDirection.Debit);
      expect(() => rollback.ledgerDirectionFor()).toThrow(InvalidWagerTransactionError);
      expect(() => aTransaction({ kind: Loss }).ledgerDirectionFor()).toThrow(InvalidWagerTransactionError);
    });
  });
});
