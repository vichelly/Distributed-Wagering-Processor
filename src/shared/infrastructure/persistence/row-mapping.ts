import { Money } from '../../domain/money';

/** pg returns timestamptz as text (MikroORM keeps the raw value); accept both forms. */
export function toDate(value: unknown): Date {
  if (value instanceof Date) {
    return value;
  }
  if (typeof value === 'string') {
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) {
      return date;
    }
  }
  throw new TypeError(`Unexpected timestamp value from database: ${String(value)}`);
}

export function toOptionalDate(value: unknown): Date | undefined {
  return value === null || value === undefined ? undefined : toDate(value);
}

/** NUMERIC(19,2) arrives as an exact decimal string (e.g. "25.00"); it never goes through `number`. */
export function toMoney(amount: unknown, currency: unknown): Money {
  return Money.from({ amount: String(amount), currency: String(currency) });
}

export function toOptionalMoney(amount: unknown, currency: unknown): Money | undefined {
  return amount === null || amount === undefined ? undefined : toMoney(amount, currency);
}

/** Decimal string for a NUMERIC bind parameter. */
export function amountOf(money: Money): string {
  return money.toJSON().amount;
}

export function toOptionalString(value: unknown): string | undefined {
  return value === null || value === undefined ? undefined : String(value);
}
