import { Inject, Injectable } from '@nestjs/common';
import { OUTBOX_REPOSITORY, type OutboxRepository } from '../../../shared/application/messaging-ports';
import { UNIT_OF_WORK, type UnitOfWork } from '../../../shared/application/unit-of-work';
import { canonicalJson } from '../../../shared/domain/canonical-json';
import type { EventContext } from '../../../shared/domain/integration-event';
import type { Money } from '../../../shared/domain/money';
import { OutboxMessage } from '../../../shared/domain/outbox-message';
import { CLOCK, HASHER, ID_GENERATOR, type Clock, type Hasher, type IdGenerator } from '../../../shared/domain/ports';
import { WAGER_TRANSACTION_REPOSITORY, type WagerTransactionRepository } from '../../wagering/application/ports';
import { WagerTransactionProcessed } from '../../wagering/domain/events';
import { WagerTransaction } from '../../wagering/domain/wager-transaction';
import { WagerTransactionKind } from '../../wagering/domain/wager-transaction.types';
import { WalletBalanceChanged } from '../domain/events';
import { Wallet } from '../domain/wallet';
import {
  LEDGER_REPOSITORY,
  WALLET_REPOSITORY,
  WalletAlreadyExistsError,
  type LedgerRepository,
  type WalletRepository,
} from './ports';

export interface OpenWalletCommand {
  readonly playerId: string;
  readonly initialBalance: Money;
  readonly context: EventContext;
}

export type OpenWalletResult =
  | { readonly outcome: 'OPENED'; readonly wallet: Wallet }
  | { readonly outcome: 'ALREADY_EXISTS' };

/** Provider id used for internal transactions such as OPENING. */
export const INTERNAL_PROVIDER_ID = 'internal';

/**
 * Creates a wallet. A positive initial balance is recorded, in the same SQL
 * transaction, as an internal OPENING transaction (PROCESSED) plus one CREDIT
 * ledger entry, so the ledger explains the whole balance from day one.
 */
@Injectable()
export class OpenWallet {
  constructor(
    @Inject(UNIT_OF_WORK) private readonly uow: UnitOfWork,
    @Inject(WALLET_REPOSITORY) private readonly wallets: WalletRepository,
    @Inject(LEDGER_REPOSITORY) private readonly ledger: LedgerRepository,
    @Inject(WAGER_TRANSACTION_REPOSITORY) private readonly transactions: WagerTransactionRepository,
    @Inject(OUTBOX_REPOSITORY) private readonly outbox: OutboxRepository,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ID_GENERATOR) private readonly ids: IdGenerator,
    @Inject(HASHER) private readonly hasher: Hasher,
  ) {}

  async execute(command: OpenWalletCommand): Promise<OpenWalletResult> {
    try {
      const wallet = await this.uow.run(() => this.open(command));
      return { outcome: 'OPENED', wallet };
    } catch (error) {
      if (error instanceof WalletAlreadyExistsError) {
        return { outcome: 'ALREADY_EXISTS' };
      }
      throw error;
    }
  }

  private async open(command: OpenWalletCommand): Promise<Wallet> {
    const now = this.clock.now();
    const walletId = this.ids.next();
    const openingTransactionId = this.ids.next();
    const { wallet, openingEntry } = Wallet.open({
      id: walletId,
      playerId: command.playerId,
      initialBalance: command.initialBalance,
      openingTransactionId,
      openingEntryId: this.ids.next(),
      at: now,
    });
    await this.wallets.insert(wallet);

    if (openingEntry) {
      const opening = WagerTransaction.create({
        id: openingTransactionId,
        providerId: INTERNAL_PROVIDER_ID,
        externalTransactionId: `opening:${walletId}`,
        idempotencyKey: `opening:${walletId}`,
        payloadHash: this.hasher.sha256Hex(
          canonicalJson({ walletId, playerId: command.playerId, kind: 'OPENING', money: command.initialBalance.toJSON() }),
        ),
        walletId,
        playerId: command.playerId,
        roundId: 'opening',
        gameId: 'opening',
        kind: WagerTransactionKind.Opening,
        money: command.initialBalance,
        referenceExternalTransactionId: undefined,
        createdAt: now,
      });
      opening.markProcessed(undefined, wallet.balance, now);
      await this.transactions.insertIfAbsent(opening);
      await this.ledger.append(openingEntry);
      await this.outbox.enqueue([
        OutboxMessage.enqueue(
          WagerTransactionProcessed.from(opening, { eventId: this.ids.next(), occurredAt: now, ...command.context }),
        ),
        OutboxMessage.enqueue(
          WalletBalanceChanged.from(wallet, openingEntry, { eventId: this.ids.next(), occurredAt: now, ...command.context }),
        ),
      ]);
    }
    return wallet;
  }
}
