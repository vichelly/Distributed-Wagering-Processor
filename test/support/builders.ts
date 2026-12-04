import { Money } from '../../src/shared/domain/money';
import type { Clock, Hasher, IdGenerator } from '../../src/shared/domain/ports';
import { Wallet } from '../../src/modules/wallet/domain/wallet';
import {
  WagerTransaction,
  type CreateWagerTransactionProps,
} from '../../src/modules/wagering/domain/wager-transaction';
import { WagerTransactionKind } from '../../src/modules/wagering/domain/wager-transaction.types';

export const brl = (amount: string): Money => Money.from({ amount, currency: 'BRL' });

export const T0 = new Date('2026-07-29T15:00:00.000Z');

export class FixedClock implements Clock {
  constructor(private current: Date = T0) {}

  now(): Date {
    return new Date(this.current.getTime());
  }

  advance(ms: number): void {
    this.current = new Date(this.current.getTime() + ms);
  }

  set(at: Date): void {
    this.current = at;
  }
}

export class SequentialIdGenerator implements IdGenerator {
  private counter = 0;

  constructor(private readonly prefix = '00000000-0000-7000-8000-') {}

  next(): string {
    this.counter += 1;
    return `${this.prefix}${this.counter.toString(16).padStart(12, '0')}`;
  }
}

export const sha256Hasher: Hasher = {
  sha256Hex: (input) => new Bun.CryptoHasher('sha256').update(input).digest('hex'),
};

export function walletWith(balance: string, version = 1): Wallet {
  return Wallet.rehydrate({
    id: 'wallet-1',
    playerId: 'player-1',
    currency: 'BRL',
    balance: brl(balance),
    version,
    createdAt: T0,
    updatedAt: T0,
  });
}

export function aTransaction(overrides: Partial<CreateWagerTransactionProps> = {}): WagerTransaction {
  const kind = overrides.kind ?? WagerTransactionKind.Bet;
  return WagerTransaction.create({
    id: `tx-${overrides.externalTransactionId ?? 'ext-1'}`,
    providerId: 'provider-a',
    externalTransactionId: 'ext-1',
    idempotencyKey: `provider-a:${overrides.externalTransactionId ?? 'ext-1'}`,
    payloadHash: 'a'.repeat(64),
    walletId: 'wallet-1',
    playerId: 'player-1',
    roundId: 'round-1',
    gameId: 'game-1',
    kind,
    money: brl('25.00'),
    referenceExternalTransactionId: undefined,
    createdAt: T0,
    ...overrides,
  });
}

/** A transaction already PROCESSED, as it would be loaded from the database. */
export function aProcessedTransaction(overrides: Partial<CreateWagerTransactionProps> = {}): WagerTransaction {
  const tx = aTransaction(overrides);
  tx.markProcessed(undefined, brl('100.00'), T0);
  return tx;
}
