import { Inject, Injectable } from '@nestjs/common';
import { INBOX_REPOSITORY, OUTBOX_REPOSITORY, type InboxRepository, type OutboxRepository } from '../../../shared/application/messaging-ports';
import { UNIT_OF_WORK, type UnitOfWork } from '../../../shared/application/unit-of-work';
import { backoffDelayMs, type BackoffPolicy } from '../../../shared/domain/backoff';
import { InboxMessage } from '../../../shared/domain/inbox-message';
import type { EventContext, IntegrationEvent } from '../../../shared/domain/integration-event';
import { Money } from '../../../shared/domain/money';
import { OutboxMessage } from '../../../shared/domain/outbox-message';
import { CLOCK, HASHER, ID_GENERATOR, type Clock, type Hasher, type IdGenerator } from '../../../shared/domain/ports';
import { LEDGER_REPOSITORY, WALLET_REPOSITORY, type LedgerRepository, type WalletRepository } from '../../wallet/application/ports';
import { WalletBalanceChanged } from '../../wallet/domain/events';
import { InsufficientFundsError, type Wallet } from '../../wallet/domain/wallet';
import type { WalletLedgerEntry } from '../../wallet/domain/wallet-ledger-entry';
import { WagerTransactionPendingReference, WagerTransactionProcessed, WagerTransactionRejected } from '../domain/events';
import { computePayloadHash } from '../domain/payload-hash';
import { evaluateReference } from '../domain/reference-policy';
import { WagerTransaction } from '../domain/wager-transaction';
import { FailureCode, WagerTransactionKind } from '../domain/wager-transaction.types';
import { WAGER_TRANSACTION_REPOSITORY, type WagerTransactionRepository } from './ports';
import type { ValidatedWagerPayload } from './wager-contract';

export type WagerSource = 'http' | 'sqs' | 'worker';

export interface InboxReceipt {
  readonly consumerName: string;
  readonly messageId: string;
  readonly payloadHash: string;
}

export interface ProcessWagerCommand {
  readonly payload: ValidatedWagerPayload;
  readonly idempotencyKey: string;
  readonly source: WagerSource;
  readonly context: EventContext;
  /** Present when the command comes from a queue: deduplicated by (consumerName, messageId). */
  readonly inbox?: InboxReceipt | undefined;
}

export type SettledOutcome = 'PROCESSED' | 'REJECTED' | 'PENDING_REFERENCE';

export type ProcessWagerResult =
  | {
      readonly outcome: SettledOutcome;
      readonly transaction: WagerTransaction;
      /** Balance observed when the transaction was evaluated (the original one on replays). */
      readonly balance: Money;
      readonly replay: boolean;
    }
  | { readonly outcome: 'IDEMPOTENCY_CONFLICT'; readonly existing: WagerTransaction }
  | { readonly outcome: 'DUPLICATE_EXTERNAL_TRANSACTION'; readonly existing: WagerTransaction | undefined }
  | { readonly outcome: 'WALLET_NOT_FOUND' }
  | { readonly outcome: 'DUPLICATE_MESSAGE' };

export interface PendingReferencePolicy {
  readonly maxAttempts: number;
  readonly ttlMs: number;
  readonly backoff: BackoffPolicy;
}

export const PENDING_REFERENCE_POLICY = Symbol('PendingReferencePolicy');
export const WAGER_LOCK_TIMEOUT_MS = Symbol('WagerLockTimeoutMs');

const REFERENCEABLE_KINDS = new Set([WagerTransactionKind.Bet, WagerTransactionKind.Win, WagerTransactionKind.Refund]);

/**
 * The single write path for wager operations, shared by HTTP, the SQS consumer
 * and the pending-reference worker. Everything happens in one SQL transaction:
 *
 * 1. inbox registration (queue only) — a duplicate message ends here;
 * 2. idempotent insert of the transaction (PENDING) — a known key ends here as
 *    a replay or a conflict; an identical concurrent request blocks on the
 *    unique index and then becomes a replay;
 * 3. SELECT … FOR UPDATE on the wallet — serializes balance changes per wallet;
 * 4. reference resolution and business rules (domain);
 * 5. wallet update (version-guarded), ledger entry, final status, outbox events.
 *
 * Business outcomes are returned as values; only infrastructure failures throw.
 */
@Injectable()
export class ProcessWagerTransaction {
  constructor(
    @Inject(UNIT_OF_WORK) private readonly uow: UnitOfWork,
    @Inject(WAGER_TRANSACTION_REPOSITORY) private readonly transactions: WagerTransactionRepository,
    @Inject(WALLET_REPOSITORY) private readonly wallets: WalletRepository,
    @Inject(LEDGER_REPOSITORY) private readonly ledger: LedgerRepository,
    @Inject(OUTBOX_REPOSITORY) private readonly outbox: OutboxRepository,
    @Inject(INBOX_REPOSITORY) private readonly inbox: InboxRepository,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ID_GENERATOR) private readonly ids: IdGenerator,
    @Inject(HASHER) private readonly hasher: Hasher,
    @Inject(PENDING_REFERENCE_POLICY) private readonly pendingPolicy: PendingReferencePolicy,
    @Inject(WAGER_LOCK_TIMEOUT_MS) private readonly lockTimeoutMs: number,
  ) {}

  execute(command: ProcessWagerCommand): Promise<ProcessWagerResult> {
    return this.uow.run(() => this.processInTransaction(command), { lockTimeoutMs: this.lockTimeoutMs });
  }

  /**
   * Retries the next due PENDING_REFERENCE transaction (claimed with SKIP LOCKED).
   * Returns undefined when nothing is due.
   */
  resumeNextPendingReference(context: EventContext): Promise<ProcessWagerResult | undefined> {
    return this.uow.run(
      async () => {
        const pending = await this.transactions.claimNextDuePendingReference(this.clock.now());
        if (!pending) {
          return undefined;
        }
        const events: IntegrationEvent<unknown>[] = [];
        const result = await this.settle(pending, { ...context, causationId: pending.id }, events, true);
        await this.outbox.enqueue(events.map((event) => OutboxMessage.enqueue(event)));
        return result;
      },
      { lockTimeoutMs: this.lockTimeoutMs },
    );
  }

  private async processInTransaction(command: ProcessWagerCommand): Promise<ProcessWagerResult> {
    const now = this.clock.now();
    const inboxMessage = command.inbox
      ? InboxMessage.receive({ ...command.inbox, receivedAt: now })
      : undefined;
    if (inboxMessage && !(await this.inbox.tryReceive(inboxMessage))) {
      return { outcome: 'DUPLICATE_MESSAGE' };
    }

    const result = await this.admit(command, now);
    if (inboxMessage) {
      inboxMessage.markProcessed(this.clock.now());
      await this.inbox.markProcessed(inboxMessage);
    }
    return result;
  }

  private async admit(command: ProcessWagerCommand, now: Date): Promise<ProcessWagerResult> {
    const { payload } = command;
    // Wallets are never deleted, so this check cannot race; it avoids a FK violation aborting the transaction.
    if (!(await this.wallets.exists(payload.walletId))) {
      return { outcome: 'WALLET_NOT_FOUND' };
    }

    const transaction = WagerTransaction.create({
      id: this.ids.next(),
      providerId: payload.providerId,
      externalTransactionId: payload.externalTransactionId,
      idempotencyKey: command.idempotencyKey,
      payloadHash: computePayloadHash(payload, this.hasher),
      walletId: payload.walletId,
      playerId: payload.playerId,
      roundId: payload.roundId,
      gameId: payload.gameId,
      kind: payload.kind as WagerTransactionKind,
      money: Money.from(payload.money),
      referenceExternalTransactionId: payload.referenceExternalTransactionId,
      createdAt: now,
    });

    if (!(await this.transactions.insertIfAbsent(transaction))) {
      return this.resolveExisting(transaction);
    }

    const events: IntegrationEvent<unknown>[] = [];
    const result = await this.settle(transaction, command.context, events, false);
    await this.outbox.enqueue(events.map((event) => OutboxMessage.enqueue(event)));
    return result;
  }

  private async resolveExisting(candidate: WagerTransaction): Promise<ProcessWagerResult> {
    const existing = await this.transactions.findByIdempotencyKey(candidate.idempotencyKey);
    if (!existing) {
      const sameOperation = await this.transactions.findByProviderExternalId(
        candidate.providerId,
        candidate.externalTransactionId,
      );
      return { outcome: 'DUPLICATE_EXTERNAL_TRANSACTION', existing: sameOperation };
    }
    if (!existing.matchesPayload(candidate.payloadHash)) {
      return { outcome: 'IDEMPOTENCY_CONFLICT', existing };
    }
    return replayOf(existing);
  }

  /** Applies the business rules to a PENDING or PENDING_REFERENCE transaction under the wallet lock. */
  private async settle(
    transaction: WagerTransaction,
    context: EventContext,
    events: IntegrationEvent<unknown>[],
    isRetry: boolean,
  ): Promise<ProcessWagerResult> {
    const now = this.clock.now();
    const wallet = await this.wallets.findByIdForUpdate(transaction.walletId);
    if (!wallet) {
      throw new Error(`Wallet ${transaction.walletId} disappeared while processing ${transaction.id}`);
    }

    if (!wallet.belongsTo(transaction.playerId)) {
      return this.reject(transaction, FailureCode.WalletPlayerMismatch, wallet, context, events);
    }
    if (!wallet.acceptsCurrency(transaction.money.currency)) {
      return this.reject(transaction, FailureCode.CurrencyMismatch, wallet, context, events);
    }

    let reference: WagerTransaction | undefined;
    if (transaction.hasReference()) {
      const found = await this.transactions.findByProviderExternalId(
        transaction.providerId,
        transaction.referenceExternalTransactionId as string,
      );
      const alreadyReversed =
        found !== undefined && transaction.isReversal() && (await this.transactions.hasProcessedReversal(found.id));
      const decision = evaluateReference(transaction, { reference: found, alreadyReversed });
      switch (decision.outcome) {
        case 'AWAIT_REFERENCE':
          return this.awaitReference(transaction, wallet, context, events, isRetry);
        case 'REJECT':
          return this.reject(transaction, decision.code, wallet, context, events);
        case 'ACCEPT':
          reference = decision.reference;
          break;
        case 'NOT_REQUIRED':
          break;
      }
    }

    let entry: WalletLedgerEntry | undefined;
    if (transaction.affectsBalance()) {
      const expectedVersion = wallet.version;
      try {
        entry = wallet.move(transaction.ledgerDirectionFor(reference), transaction.money, {
          entryId: this.ids.next(),
          transactionId: transaction.id,
          at: now,
        });
      } catch (error) {
        if (error instanceof InsufficientFundsError) {
          const code = transaction.isReversal() ? FailureCode.ReversalInsufficientFunds : FailureCode.InsufficientFunds;
          return this.reject(transaction, code, wallet, context, events);
        }
        throw error;
      }
      await this.wallets.update(wallet, expectedVersion);
    }
    transaction.markProcessed(reference?.id, wallet.balance, now);
    await this.transactions.update(transaction);
    if (entry) {
      await this.ledger.append(entry);
    }

    // Same order everywhere: the transaction outcome first, then the balance change it caused.
    events.push(WagerTransactionProcessed.from(transaction, this.eventIdentity(context, now)));
    if (entry) {
      events.push(WalletBalanceChanged.from(wallet, entry, this.eventIdentity(context, now)));
    }
    if (REFERENCEABLE_KINDS.has(transaction.kind)) {
      await this.transactions.wakeDependents(transaction.providerId, transaction.externalTransactionId, now);
    }
    return { outcome: 'PROCESSED', transaction, balance: wallet.balance, replay: false };
  }

  private async awaitReference(
    transaction: WagerTransaction,
    wallet: Wallet,
    context: EventContext,
    events: IntegrationEvent<unknown>[],
    isRetry: boolean,
  ): Promise<ProcessWagerResult> {
    const now = this.clock.now();
    const attemptsAfterThis = isRetry ? transaction.attempts + 1 : 0;
    const expired =
      isRetry &&
      (attemptsAfterThis >= this.pendingPolicy.maxAttempts ||
        now.getTime() - transaction.createdAt.getTime() >= this.pendingPolicy.ttlMs);
    if (expired) {
      return this.reject(transaction, FailureCode.ReferenceNotFound, wallet, context, events);
    }
    const delay = backoffDelayMs(attemptsAfterThis, this.pendingPolicy.backoff);
    transaction.markPendingReference(wallet.balance, new Date(now.getTime() + delay));
    await this.transactions.update(transaction);
    if (!isRetry) {
      events.push(WagerTransactionPendingReference.from(transaction, this.eventIdentity(context, now)));
    }
    return { outcome: 'PENDING_REFERENCE', transaction, balance: wallet.balance, replay: false };
  }

  private async reject(
    transaction: WagerTransaction,
    code: FailureCode,
    wallet: Wallet,
    context: EventContext,
    events: IntegrationEvent<unknown>[],
  ): Promise<ProcessWagerResult> {
    const now = this.clock.now();
    transaction.reject(code, wallet.balance, now);
    await this.transactions.update(transaction);
    events.push(WagerTransactionRejected.from(transaction, this.eventIdentity(context, now)));
    return { outcome: 'REJECTED', transaction, balance: wallet.balance, replay: false };
  }

  private eventIdentity(context: EventContext, now: Date) {
    return { eventId: this.ids.next(), occurredAt: now, ...context };
  }
}

/** Rebuilds the original result of an already-known transaction. */
export function replayOf(existing: WagerTransaction): ProcessWagerResult {
  const balance = existing.balanceAfter;
  if (balance === undefined) {
    throw new Error(`Transaction ${existing.id} has no observed balance to replay`);
  }
  const outcome: SettledOutcome = existing.isProcessed()
    ? 'PROCESSED'
    : existing.isAwaitingReference()
      ? 'PENDING_REFERENCE'
      : 'REJECTED';
  return { outcome, transaction: existing, balance, replay: true };
}
