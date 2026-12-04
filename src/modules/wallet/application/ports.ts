import type { Money } from '../../../shared/domain/money';
import type { Wallet } from '../domain/wallet';
import type { WalletLedgerEntry } from '../domain/wallet-ledger-entry';

export class WalletAlreadyExistsError extends Error {
  constructor(playerId: string, currency: string) {
    super(`Wallet already exists for player ${playerId} in ${currency}`);
    this.name = 'WalletAlreadyExistsError';
  }
}

export class StaleWalletError extends Error {
  constructor(walletId: string, expectedVersion: number) {
    super(`Wallet ${walletId} is not at version ${expectedVersion}`);
    this.name = 'StaleWalletError';
  }
}

export interface WalletRepository {
  findById(id: string): Promise<Wallet | undefined>;
  exists(id: string): Promise<boolean>;
  /** SELECT … FOR UPDATE: serializes every balance change of this wallet across instances. */
  findByIdForUpdate(id: string): Promise<Wallet | undefined>;
  /** @throws WalletAlreadyExistsError when (playerId, currency) is taken. */
  insert(wallet: Wallet): Promise<void>;
  /** Persists balance/version, guarded by `version = expectedVersion`. @throws StaleWalletError */
  update(wallet: Wallet, expectedVersion: number): Promise<void>;
}

export interface LedgerPageEntry {
  readonly seq: bigint;
  readonly entry: WalletLedgerEntry;
}

export interface LedgerSummary {
  readonly calculatedBalance: Money;
  readonly entries: number;
  readonly lastBalanceAfter: Money | undefined;
  readonly lastWalletVersion: number | undefined;
}

export interface LedgerRepository {
  append(entry: WalletLedgerEntry): Promise<void>;
  /** Newest first; keyset pagination on the ledger sequence (stable under concurrent inserts). */
  page(walletId: string, options: { beforeSeq?: bigint | undefined; limit: number }): Promise<LedgerPageEntry[]>;
  summarize(walletId: string, currency: string): Promise<LedgerSummary>;
}

export const WALLET_REPOSITORY = Symbol('WalletRepository');
export const LEDGER_REPOSITORY = Symbol('LedgerRepository');
