import { IntegrationEvent, type EventContext } from '../../../shared/domain/integration-event';
import type { MoneyProps } from '../../../shared/domain/money';
import type { WagerTransaction } from './wager-transaction';

interface EventIdentity extends EventContext {
  readonly eventId: string;
  readonly occurredAt: Date;
}

export interface WagerTransactionData {
  transactionId: string;
  providerId: string;
  externalTransactionId: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: string;
  money: MoneyProps;
  referenceExternalTransactionId?: string;
  status: string;
}

export interface WagerTransactionProcessedData extends WagerTransactionData {
  referenceTransactionId?: string;
  balanceAfter: MoneyProps;
  processedAt: string;
}

export interface WagerTransactionRejectedData extends WagerTransactionData {
  failureCode: string;
  balance: MoneyProps;
  rejectedAt: string;
}

export interface WagerTransactionPendingReferenceData extends WagerTransactionData {
  referenceExternalTransactionId: string;
  attempts: number;
  nextAttemptAt: string;
}

function baseData(tx: WagerTransaction): WagerTransactionData {
  return {
    transactionId: tx.id,
    providerId: tx.providerId,
    externalTransactionId: tx.externalTransactionId,
    walletId: tx.walletId,
    playerId: tx.playerId,
    roundId: tx.roundId,
    gameId: tx.gameId,
    kind: tx.kind,
    money: tx.money.toJSON(),
    ...(tx.referenceExternalTransactionId === undefined
      ? {}
      : { referenceExternalTransactionId: tx.referenceExternalTransactionId }),
    status: tx.status,
  };
}

function requireValue<T>(value: T | undefined, field: string): T {
  if (value === undefined) {
    throw new Error(`Cannot build event: ${field} is missing`);
  }
  return value;
}

/**
 * Events are grouped by wallet (`aggregateId` = walletId): the wallet is the
 * consistency boundary, so consumers receive a wallet's events in order.
 */
export class WagerTransactionProcessed extends IntegrationEvent<WagerTransactionProcessedData> {
  readonly eventType = 'WagerTransactionProcessed';
  readonly version = 1;

  static from(tx: WagerTransaction, identity: EventIdentity): WagerTransactionProcessed {
    return new WagerTransactionProcessed({
      ...identity,
      aggregateId: tx.walletId,
      data: {
        ...baseData(tx),
        ...(tx.referenceTransactionId === undefined ? {} : { referenceTransactionId: tx.referenceTransactionId }),
        balanceAfter: requireValue(tx.balanceAfter, 'balanceAfter').toJSON(),
        processedAt: requireValue(tx.processedAt, 'processedAt').toISOString(),
      },
    });
  }
}

export class WagerTransactionRejected extends IntegrationEvent<WagerTransactionRejectedData> {
  readonly eventType = 'WagerTransactionRejected';
  readonly version = 1;

  static from(tx: WagerTransaction, identity: EventIdentity): WagerTransactionRejected {
    return new WagerTransactionRejected({
      ...identity,
      aggregateId: tx.walletId,
      data: {
        ...baseData(tx),
        failureCode: requireValue(tx.failureCode, 'failureCode'),
        balance: requireValue(tx.balanceAfter, 'balanceAfter').toJSON(),
        rejectedAt: requireValue(tx.processedAt, 'processedAt').toISOString(),
      },
    });
  }
}

export class WagerTransactionPendingReference extends IntegrationEvent<WagerTransactionPendingReferenceData> {
  readonly eventType = 'WagerTransactionPendingReference';
  readonly version = 1;

  static from(tx: WagerTransaction, identity: EventIdentity): WagerTransactionPendingReference {
    return new WagerTransactionPendingReference({
      ...identity,
      aggregateId: tx.walletId,
      data: {
        ...baseData(tx),
        referenceExternalTransactionId: requireValue(tx.referenceExternalTransactionId, 'reference'),
        attempts: tx.attempts,
        nextAttemptAt: requireValue(tx.nextAttemptAt, 'nextAttemptAt').toISOString(),
      },
    });
  }
}
