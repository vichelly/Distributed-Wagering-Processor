import { DomainError } from './domain-error';

/** Wire/persistence representation of money: a fixed-scale decimal string plus an ISO-4217 code. */
export interface MoneyProps {
  readonly amount: string;
  readonly currency: string;
}

/**
 * Accepts only non-negative decimals with exactly two fractional digits and
 * no leading zeros, sign, exponent or surrounding whitespace. The integer part
 * is limited to 15 digits so every value fits NUMERIC(19,2).
 */
const AMOUNT_PATTERN = /^(0|[1-9]\d{0,14})\.(\d{2})$/;
const CURRENCY_PATTERN = /^[A-Z]{3}$/;
const SCALE = 2;
const MINOR_UNITS_PER_MAJOR = 100n;

export class InvalidMoneyError extends DomainError {
  readonly code = 'INVALID_MONEY';

  constructor(readonly field: 'amount' | 'currency', value: unknown) {
    super(`Invalid money ${field}: ${JSON.stringify(value)}`);
  }
}

export class CurrencyMismatchError extends DomainError {
  readonly code = 'CURRENCY_MISMATCH';

  constructor(
    readonly expected: string,
    readonly actual: string,
  ) {
    super(`Currency mismatch: expected ${expected}, got ${actual}`);
  }
}

/**
 * Immutable monetary Value Object.
 *
 * The amount is held as an integer number of minor units (cents) in a `bigint`,
 * so arithmetic is exact at any magnitude. JavaScript `number` is never used.
 * The scale is fixed at 2; supporting currencies with another ISO-4217 minor
 * unit (JPY = 0, BHD = 3) would require a currency → scale table.
 *
 * Negative values can exist as intermediate results (e.g. `subtract`), but are
 * never accepted from input contracts; "balance >= 0" is a Wallet invariant.
 */
export class Money {
  private constructor(
    private readonly minorUnits: bigint,
    readonly currency: string,
  ) {}

  /** Parses a contract value strictly. Rejects anything that is not `^\d+\.\d{2}$`. */
  static from(props: MoneyProps): Money {
    const { amount, currency } = props as { amount: unknown; currency: unknown };
    if (typeof amount !== 'string') {
      throw new InvalidMoneyError('amount', amount);
    }
    const match = AMOUNT_PATTERN.exec(amount);
    if (!match) {
      throw new InvalidMoneyError('amount', amount);
    }
    const [, integerPart, fractionPart] = match as unknown as [string, string, string];
    return new Money(
      BigInt(integerPart) * MINOR_UNITS_PER_MAJOR + BigInt(fractionPart),
      Money.assertCurrency(currency),
    );
  }

  static zero(currency: string): Money {
    return new Money(0n, Money.assertCurrency(currency));
  }

  /** Builds a value from minor units (cents). Intended for persistence and tests. */
  static fromMinorUnits(minorUnits: bigint, currency: string): Money {
    return new Money(minorUnits, Money.assertCurrency(currency));
  }

  static isValidAmount(amount: unknown): amount is string {
    return typeof amount === 'string' && AMOUNT_PATTERN.test(amount);
  }

  static isValidCurrency(currency: unknown): currency is string {
    return typeof currency === 'string' && CURRENCY_PATTERN.test(currency);
  }

  private static assertCurrency(currency: unknown): string {
    if (!Money.isValidCurrency(currency)) {
      throw new InvalidMoneyError('currency', currency);
    }
    return currency;
  }

  get minor(): bigint {
    return this.minorUnits;
  }

  add(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.minorUnits + other.minorUnits, this.currency);
  }

  subtract(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.minorUnits - other.minorUnits, this.currency);
  }

  negate(): Money {
    return new Money(-this.minorUnits, this.currency);
  }

  isZero(): boolean {
    return this.minorUnits === 0n;
  }

  isPositive(): boolean {
    return this.minorUnits > 0n;
  }

  isNegative(): boolean {
    return this.minorUnits < 0n;
  }

  isLessThan(other: Money): boolean {
    this.assertSameCurrency(other);
    return this.minorUnits < other.minorUnits;
  }

  equals(other: Money): boolean {
    this.assertSameCurrency(other);
    return this.minorUnits === other.minorUnits;
  }

  hasCurrency(currency: string): boolean {
    return this.currency === currency;
  }

  toJSON(): MoneyProps {
    return { amount: this.formatAmount(), currency: this.currency };
  }

  toString(): string {
    return `${this.formatAmount()} ${this.currency}`;
  }

  /** Decimal string with exactly two fractional digits, e.g. "25.00" or "-0.50". */
  private formatAmount(): string {
    const negative = this.minorUnits < 0n;
    const absolute = negative ? -this.minorUnits : this.minorUnits;
    const integerPart = absolute / MINOR_UNITS_PER_MAJOR;
    const fractionPart = (absolute % MINOR_UNITS_PER_MAJOR).toString().padStart(SCALE, '0');
    return `${negative ? '-' : ''}${integerPart.toString()}.${fractionPart}`;
  }

  private assertSameCurrency(other: Money): void {
    if (other.currency !== this.currency) {
      throw new CurrencyMismatchError(this.currency, other.currency);
    }
  }
}
