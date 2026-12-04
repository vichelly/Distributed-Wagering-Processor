import { z } from 'zod';
import { identifierSchema, moneySchema, parseContract, uuidSchema } from '../../../shared/application/contract';
import { InvalidPayloadError } from '../../../shared/application/errors';
import { EXTERNAL_KINDS, WagerTransactionKind } from '../domain/wager-transaction.types';
import type { WagerPayload } from '../domain/payload-hash';

const REQUIRES_REFERENCE = new Set<string>([WagerTransactionKind.Refund, WagerTransactionKind.Rollback]);
const FORBIDS_REFERENCE = new Set<string>([WagerTransactionKind.Bet, WagerTransactionKind.Loss]);

/**
 * Contract of a wager operation, shared by the HTTP body and the `data` of
 * SQS messages so that both channels validate exactly the same way.
 */
export const wagerPayloadSchema = z
  .object({
    providerId: identifierSchema,
    externalTransactionId: identifierSchema,
    playerId: uuidSchema,
    walletId: uuidSchema,
    roundId: identifierSchema,
    gameId: identifierSchema,
    kind: z.enum(EXTERNAL_KINDS, { error: `must be one of ${EXTERNAL_KINDS.join(', ')}` }),
    money: moneySchema,
    referenceExternalTransactionId: identifierSchema.optional(),
  })
  .strict()
  .superRefine((payload, ctx) => {
    const hasReference = payload.referenceExternalTransactionId !== undefined;
    if (REQUIRES_REFERENCE.has(payload.kind) && !hasReference) {
      ctx.addIssue({ code: 'custom', path: ['referenceExternalTransactionId'], message: `is required for ${payload.kind}` });
    }
    if (FORBIDS_REFERENCE.has(payload.kind) && hasReference) {
      ctx.addIssue({ code: 'custom', path: ['referenceExternalTransactionId'], message: `is not allowed for ${payload.kind}` });
    }
    if (payload.kind !== WagerTransactionKind.Loss && payload.money.amount === '0.00') {
      ctx.addIssue({ code: 'custom', path: ['money', 'amount'], message: `must be greater than zero for ${payload.kind}` });
    }
  });

export const idempotencyKeySchema = identifierSchema;

export const wagerMessageSchema = z.object({
  messageId: identifierSchema,
  type: z.literal('WagerTransactionRequested', { error: 'must be "WagerTransactionRequested"' }),
  occurredAt: z.iso.datetime({ offset: true, error: 'must be an ISO-8601 timestamp' }),
  data: z.unknown(),
});

export type ValidatedWagerPayload = WagerPayload & { readonly kind: (typeof EXTERNAL_KINDS)[number] };

export function parseWagerPayload(input: unknown, pathPrefix = ''): ValidatedWagerPayload {
  const parsed = parseContract(wagerPayloadSchema, input, pathPrefix);
  return {
    providerId: parsed.providerId,
    externalTransactionId: parsed.externalTransactionId,
    playerId: parsed.playerId,
    walletId: parsed.walletId,
    roundId: parsed.roundId,
    gameId: parsed.gameId,
    kind: parsed.kind,
    money: parsed.money,
    referenceExternalTransactionId: parsed.referenceExternalTransactionId,
  };
}

export function parseIdempotencyKey(input: unknown, field = 'Idempotency-Key'): string {
  return parseContract(idempotencyKeySchema, input, field);
}

export interface WagerMessage {
  readonly messageId: string;
  readonly occurredAt: string;
  readonly idempotencyKey: string;
  readonly payload: ValidatedWagerPayload;
}

/** Validates an SQS message body: envelope, `data.idempotencyKey` and the wager payload. */
export function parseWagerMessage(body: unknown): WagerMessage {
  const envelope = parseContract(wagerMessageSchema, body);
  const data = envelope.data;
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new InvalidPayloadError([{ field: 'data', message: 'must be an object' }]);
  }
  const { idempotencyKey, ...payload } = data as Record<string, unknown>;
  return {
    messageId: envelope.messageId,
    occurredAt: envelope.occurredAt,
    idempotencyKey: parseIdempotencyKey(idempotencyKey, 'data.idempotencyKey'),
    payload: parseWagerPayload(payload, 'data'),
  };
}
