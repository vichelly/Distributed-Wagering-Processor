import { z } from 'zod';
import { Money } from '../domain/money';
import { InvalidPayloadError } from './errors';

/** Non-empty, at most 255 chars, no leading/trailing whitespace (never normalized silently). */
export const identifierSchema = z
  .string({ error: 'must be a string' })
  .min(1, 'must not be empty')
  .max(255, 'must have at most 255 characters')
  .regex(/^\S(?:.*\S)?$/s, 'must not start or end with whitespace');

/** Canonical lowercase UUID (any version). */
export const uuidSchema = z
  .string({ error: 'must be a string' })
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, 'must be a lowercase UUID');

/** Money as `{ amount: "25.00", currency: "BRL" }`; numbers are rejected. */
export const moneySchema = z
  .object({
    amount: z
      .string({ error: 'must be a decimal string with exactly 2 decimal places, e.g. "25.00"' })
      .refine(Money.isValidAmount, 'must be a non-negative decimal string with exactly 2 decimal places, e.g. "25.00"'),
    currency: z
      .string({ error: 'must be an ISO-4217 code' })
      .refine(Money.isValidCurrency, 'must be an ISO-4217 code in upper case, e.g. "BRL"'),
  })
  .strict();

/** Parses `input` with `schema` or throws `InvalidPayloadError` with one violation per field. */
export function parseContract<T>(schema: z.ZodType<T>, input: unknown, pathPrefix = ''): T {
  const result = schema.safeParse(input);
  if (result.success) {
    return result.data;
  }
  throw new InvalidPayloadError(
    result.error.issues.map((issue) => ({
      field: [pathPrefix, ...issue.path.map(String)].filter(Boolean).join('.') || '(root)',
      message: issue.code === 'unrecognized_keys' ? `unknown field(s): ${issue.keys.join(', ')}` : issue.message,
    })),
  );
}
