import { DomainError } from '../../../shared/domain/domain-error';
import { CurrencyMismatchError, Money } from '../../../shared/domain/money';
import { LedgerDirection, WalletLedgerEntry } from './wallet-ledger-entry';

export class InsufficientFundsError extends DomainError {
  readonly code = 'INSUFFICIENT_FUNDS';

  constructor(
    readonly balance: Money,
    readonly requested: Money,
  ) {
    super(`Insufficient funds: balance ${balance.toString()}, requested ${requested.toString()}`);
  }
}

export class InvalidOpeningBalanceError extends DomainError {
  readonly code = 'INVALID_OPENING_BALANCE';

  constructor(balance: Money) {
    super(`Opening balance must not be negative: ${balance.toString()}`);
  }
}

export interface WalletState {
  readonly id: string;
  readonly playerId: string;
  readonly currency: string;
  readonly balance: Money;
  readonly version: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface OpenWalletProps {
  readonly id: string;
  readonly playerId: string;
  readonly initialBalance: Money;
  /** Identity of the internal OPENING transaction, used only when the initial balance is positive. */
  readonly openingTransactionId: string;
  readonly openingEntryId: string;
  readonly at: Date;
}

export interface MovementProps {
  readonly entryId: string;
  readonly transactionId: string;
  readonly at: Date;
}

/**
 * Wallet aggregate root: the transactional consistency boundary for a balance.
 *
 * Every balance change goes through `debit`/`credit`, which return the ledger
 * entry describing it, so the balance cannot change without a ledger line.
 * `version` starts at 1 and increments only when the balance changes; the
 * opening credit is part of version 1.
 */
export class Wallet {
  private constructor(
    readonly id: string,
    readonly playerId: string,
    readonly currency: string,
    private _balance: Money,
    private _version: number,
    readonly createdAt: Date,
    private _updatedAt: Date,
  ) {}

  static open(props: OpenWalletProps): { wallet: Wallet; openingEntry: WalletLedgerEntry | undefined } {
    const { initialBalance, at } = props;
    if (initialBalance.isNegative()) {
      throw new InvalidOpeningBalanceError(initialBalance);
    }
    const wallet = new Wallet(props.id, props.playerId, initialBalance.currency, initialBalance, 1, at, at);
    const openingEntry = initialBalance.isPositive()
      ? WalletLedgerEntry.create({
          id: props.openingEntryId,
          walletId: wallet.id,
          transactionId: props.openingTransactionId,
          walletVersion: 1,
          direction: LedgerDirection.Credit,
          money: initialBalance,
          balanceBefore: Money.zero(initialBalance.currency),
          balanceAfter: initialBalance,
          createdAt: at,
        })
      : undefined;
    return { wallet, openingEntry };
  }

  /** Reconstruction from persistence: trusts the stored state, re-validates nothing. */
  static rehydrate(state: WalletState): Wallet {
    return new Wallet(
      state.id,
      state.playerId,
      state.currency,
      state.balance,
      state.version,
      state.createdAt,
      state.updatedAt,
    );
  }

  get balance(): Money {
    return this._balance;
  }

  get version(): number {
    return this._version;
  }

  get updatedAt(): Date {
    return this._updatedAt;
  }

  belongsTo(playerId: string): boolean {
    return this.playerId === playerId;
  }

  acceptsCurrency(currency: string): boolean {
    return this.currency === currency;
  }

  canDebit(money: Money): boolean {
    this.assertSameCurrency(money);
    return !this._balance.subtract(money).isNegative();
  }

  /** @throws InsufficientFundsError when the balance would become negative. */
  debit(money: Money, movement: MovementProps): WalletLedgerEntry {
    this.assertSameCurrency(money);
    if (!this.canDebit(money)) {
      throw new InsufficientFundsError(this._balance, money);
    }
    return this.apply(LedgerDirection.Debit, money, movement);
  }

  credit(money: Money, movement: MovementProps): WalletLedgerEntry {
    this.assertSameCurrency(money);
    return this.apply(LedgerDirection.Credit, money, movement);
  }

  move(direction: LedgerDirection, money: Money, movement: MovementProps): WalletLedgerEntry {
    return direction === LedgerDirection.Debit ? this.debit(money, movement) : this.credit(money, movement);
  }

  private apply(direction: LedgerDirection, money: Money, movement: MovementProps): WalletLedgerEntry {
    const balanceBefore = this._balance;
    const balanceAfter = direction === LedgerDirection.Credit ? balanceBefore.add(money) : balanceBefore.subtract(money);
    const entry = WalletLedgerEntry.create({
      id: movement.entryId,
      walletId: this.id,
      transactionId: movement.transactionId,
      walletVersion: this._version + 1,
      direction,
      money,
      balanceBefore,
      balanceAfter,
      createdAt: movement.at,
    });
    this._balance = balanceAfter;
    this._version = entry.walletVersion;
    this._updatedAt = movement.at;
    return entry;
  }

  private assertSameCurrency(money: Money): void {
    if (!this.acceptsCurrency(money.currency)) {
      throw new CurrencyMismatchError(this.currency, money.currency);
    }
  }
}
