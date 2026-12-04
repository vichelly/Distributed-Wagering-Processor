import { describe, expect, test } from 'bun:test';
import fc from 'fast-check';
import { CurrencyMismatchError, InvalidMoneyError, Money } from '../../../src/shared/domain/money';

const brl = (amount: string) => Money.from({ amount, currency: 'BRL' });

describe('Money', () => {
  describe('parsing', () => {
    test('accepts a strict two-decimal amount and ISO currency', () => {
      expect(brl('25.00').toJSON()).toEqual({ amount: '25.00', currency: 'BRL' });
      expect(brl('0.00').isZero()).toBe(true);
      expect(brl('999999999999999.99').toJSON().amount).toBe('999999999999999.99');
    });

    test.each([
      ['number', 25],
      ['NaN', 'NaN'],
      ['Infinity', 'Infinity'],
      ['scientific', '1e3'],
      ['empty', ''],
      ['leading space', ' 10.00'],
      ['trailing space', '10.00 '],
      ['no decimals', '10'],
      ['one decimal', '10.5'],
      ['three decimals', '10.001'],
      ['negative', '-5.00'],
      ['explicit plus', '+5.00'],
      ['leading zero', '01.00'],
      ['comma', '10,00'],
      ['too many integer digits', '1000000000000000.00'],
      ['null', null],
    ])('rejects %s amount', (_label, amount) => {
      expect(() => Money.from({ amount: amount as string, currency: 'BRL' })).toThrow(InvalidMoneyError);
    });

    test.each(['brl', 'BR', 'REAL', '', 'B1L'])('rejects currency %p', (currency) => {
      expect(() => Money.from({ amount: '1.00', currency })).toThrow(InvalidMoneyError);
    });
  });

  describe('arithmetic', () => {
    test('is exact where floating point is not', () => {
      expect(brl('0.10').add(brl('0.20')).equals(brl('0.30'))).toBe(true);
    });

    test('is exact for large magnitudes', () => {
      const big = brl('999999999999999.99');
      expect(big.add(brl('0.01')).subtract(brl('0.01')).equals(big)).toBe(true);
      expect(big.add(brl('0.01')).toJSON().amount).toBe('1000000000000000.00');
    });

    test('subtract may produce a negative intermediate value', () => {
      const result = brl('10.00').subtract(brl('10.50'));
      expect(result.isNegative()).toBe(true);
      expect(result.toJSON().amount).toBe('-0.50');
      expect(result.negate().toJSON().amount).toBe('0.50');
    });

    test('is immutable', () => {
      const a = brl('10.00');
      a.add(brl('5.00'));
      a.subtract(brl('1.00'));
      a.negate();
      expect(a.toJSON().amount).toBe('10.00');
    });

    test('comparisons', () => {
      expect(brl('1.00').isLessThan(brl('1.01'))).toBe(true);
      expect(brl('1.01').isLessThan(brl('1.00'))).toBe(false);
      expect(brl('1.00').isPositive()).toBe(true);
      expect(Money.zero('BRL').isPositive()).toBe(false);
    });
  });

  describe('currency conflicts', () => {
    const usd = Money.from({ amount: '10.00', currency: 'USD' });

    test.each([
      ['add', () => brl('10.00').add(usd)],
      ['subtract', () => brl('10.00').subtract(usd)],
      ['isLessThan', () => brl('10.00').isLessThan(usd)],
      ['equals', () => brl('10.00').equals(usd)],
    ])('%s across currencies throws', (_label, operation) => {
      expect(operation).toThrow(CurrencyMismatchError);
    });
  });

  describe('serialization', () => {
    test('always renders two decimals', () => {
      expect(Money.fromMinorUnits(2500n, 'BRL').toJSON()).toEqual({ amount: '25.00', currency: 'BRL' });
      expect(Money.fromMinorUnits(5n, 'BRL').toJSON().amount).toBe('0.05');
      expect(JSON.stringify({ money: brl('25.00') })).toBe('{"money":{"amount":"25.00","currency":"BRL"}}');
      expect(brl('25.00').toString()).toBe('25.00 BRL');
    });
  });

  describe('properties', () => {
    const minor = fc.bigInt({ min: 0n, max: 99_999_999_999_999_999n });
    const money = minor.map((value) => Money.fromMinorUnits(value, 'BRL'));

    test('add then subtract is identity', () => {
      fc.assert(fc.property(money, money, (a, b) => a.add(b).subtract(b).equals(a)));
    });

    test('addition is commutative', () => {
      fc.assert(fc.property(money, money, (a, b) => a.add(b).equals(b.add(a))));
    });

    test('serialization round-trips', () => {
      fc.assert(fc.property(money, (a) => Money.from(a.toJSON()).equals(a)));
    });
  });
});
