import { describe, expect, test } from 'bun:test';
import { CurrencyMismatchError, Money } from '../../../src/shared/domain/money';
import { InsufficientFundsError, Wallet } from '../../../src/modules/wallet/domain/wallet';
import {
  LedgerDirection,
  UnbalancedLedgerEntryError,
  WalletLedgerEntry,
} from '../../../src/modules/wallet/domain/wallet-ledger-entry';
import { brl, T0, walletWith } from '../../support/builders';

const movement = (n = 1) => ({ entryId: `entry-${n}`, transactionId: `tx-${n}`, at: T0 });

describe('Wallet', () => {
  describe('open', () => {
    const props = {
      id: 'wallet-1',
      playerId: 'player-1',
      openingTransactionId: 'opening-tx',
      openingEntryId: 'opening-entry',
      at: T0,
    };

    test('with a positive balance creates version 1 and one CREDIT opening entry', () => {
      const { wallet, openingEntry } = Wallet.open({ ...props, initialBalance: brl('1000.00') });
      expect(wallet.balance.toJSON()).toEqual({ amount: '1000.00', currency: 'BRL' });
      expect(wallet.version).toBe(1);
      expect(wallet.currency).toBe('BRL');
      expect(openingEntry?.direction).toBe(LedgerDirection.Credit);
      expect(openingEntry?.walletVersion).toBe(1);
      expect(openingEntry?.balanceBefore.isZero()).toBe(true);
      expect(openingEntry?.balanceAfter.equals(brl('1000.00'))).toBe(true);
      expect(openingEntry?.transactionId).toBe('opening-tx');
    });

    test('with zero balance creates version 1 and no entry', () => {
      const { wallet, openingEntry } = Wallet.open({ ...props, initialBalance: brl('0.00') });
      expect(wallet.version).toBe(1);
      expect(wallet.balance.isZero()).toBe(true);
      expect(openingEntry).toBeUndefined();
    });
  });

  describe('debit', () => {
    test('reduces the balance, bumps the version and returns the DEBIT entry', () => {
      const wallet = walletWith('100.00');
      const entry = wallet.debit(brl('30.00'), movement());
      expect(wallet.balance.equals(brl('70.00'))).toBe(true);
      expect(wallet.version).toBe(2);
      expect(entry.direction).toBe(LedgerDirection.Debit);
      expect(entry.balanceBefore.equals(brl('100.00'))).toBe(true);
      expect(entry.balanceAfter.equals(brl('70.00'))).toBe(true);
      expect(entry.walletVersion).toBe(2);
      expect(entry.isBalanced()).toBe(true);
    });

    test('allows debiting the whole balance', () => {
      const wallet = walletWith('80.00');
      wallet.debit(brl('80.00'), movement());
      expect(wallet.balance.isZero()).toBe(true);
    });

    test('never lets the balance go negative', () => {
      const wallet = walletWith('100.00');
      expect(() => wallet.debit(brl('100.01'), movement())).toThrow(InsufficientFundsError);
      expect(wallet.balance.equals(brl('100.00'))).toBe(true);
      expect(wallet.version).toBe(1);
    });

    test('rejects another currency', () => {
      const wallet = walletWith('100.00');
      expect(() => wallet.debit(Money.from({ amount: '1.00', currency: 'USD' }), movement())).toThrow(
        CurrencyMismatchError,
      );
      expect(wallet.version).toBe(1);
    });
  });

  describe('credit', () => {
    test('increases the balance and bumps the version once per movement', () => {
      const wallet = walletWith('10.00', 3);
      const first = wallet.credit(brl('5.00'), movement(1));
      const second = wallet.credit(brl('0.01'), movement(2));
      expect(wallet.balance.equals(brl('15.01'))).toBe(true);
      expect(wallet.version).toBe(5);
      expect([first.walletVersion, second.walletVersion]).toEqual([4, 5]);
      expect(second.balanceBefore.equals(first.balanceAfter)).toBe(true);
    });

    test('rejects another currency', () => {
      expect(() => walletWith('1.00').credit(Money.from({ amount: '1.00', currency: 'USD' }), movement())).toThrow(
        CurrencyMismatchError,
      );
    });
  });

  test('rehydrate trusts persisted state', () => {
    const wallet = walletWith('42.00', 7);
    expect(wallet.version).toBe(7);
    expect(wallet.belongsTo('player-1')).toBe(true);
    expect(wallet.belongsTo('player-2')).toBe(false);
  });
});

describe('WalletLedgerEntry', () => {
  const base = {
    id: 'e1',
    walletId: 'w1',
    transactionId: 't1',
    walletVersion: 2,
    createdAt: T0,
  };

  test('create validates the arithmetic', () => {
    expect(() =>
      WalletLedgerEntry.create({
        ...base,
        direction: LedgerDirection.Debit,
        money: brl('30.00'),
        balanceBefore: brl('100.00'),
        balanceAfter: brl('80.00'),
      }),
    ).toThrow(UnbalancedLedgerEntryError);
  });

  test('create rejects zero amounts and negative balances', () => {
    expect(() =>
      WalletLedgerEntry.create({
        ...base,
        direction: LedgerDirection.Credit,
        money: brl('0.00'),
        balanceBefore: brl('1.00'),
        balanceAfter: brl('1.00'),
      }),
    ).toThrow(UnbalancedLedgerEntryError);
    expect(() =>
      WalletLedgerEntry.create({
        ...base,
        direction: LedgerDirection.Debit,
        money: brl('2.00'),
        balanceBefore: brl('1.00'),
        balanceAfter: brl('1.00').subtract(brl('2.00')),
      }),
    ).toThrow(UnbalancedLedgerEntryError);
  });

  test('is structurally immutable', () => {
    const entry = WalletLedgerEntry.create({
      ...base,
      direction: LedgerDirection.Credit,
      money: brl('1.00'),
      balanceBefore: brl('1.00'),
      balanceAfter: brl('2.00'),
    });
    expect(Object.isFrozen(entry)).toBe(true);
    expect(() => {
      (entry as unknown as { walletVersion: number }).walletVersion = 9;
    }).toThrow();
  });
});
