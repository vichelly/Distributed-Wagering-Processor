import { canonicalJson } from '../../../shared/domain/canonical-json';
import type { MoneyProps } from '../../../shared/domain/money';
import type { Hasher } from '../../../shared/domain/ports';

/** The business fields of a wager operation — the only input of the payload hash. */
export interface WagerPayload {
  readonly providerId: string;
  readonly externalTransactionId: string;
  readonly playerId: string;
  readonly walletId: string;
  readonly roundId: string;
  readonly gameId: string;
  readonly kind: string;
  readonly money: MoneyProps;
  readonly referenceExternalTransactionId?: string | undefined;
}

/**
 * payloadHash = lowercase hex SHA-256 of the canonical JSON (keys sorted
 * recursively, no whitespace, UTF-8, absent fields omitted) of the business
 * fields. The idempotency key, messageId, occurredAt and correlation ids are
 * transport metadata and never part of the hash. Values are not normalized:
 * invalid formatting is rejected by validation instead.
 */
export function computePayloadHash(payload: WagerPayload, hasher: Hasher): string {
  const businessFields = {
    providerId: payload.providerId,
    externalTransactionId: payload.externalTransactionId,
    playerId: payload.playerId,
    walletId: payload.walletId,
    roundId: payload.roundId,
    gameId: payload.gameId,
    kind: payload.kind,
    money: { amount: payload.money.amount, currency: payload.money.currency },
    referenceExternalTransactionId: payload.referenceExternalTransactionId,
  };
  return hasher.sha256Hex(canonicalJson(businessFields));
}
