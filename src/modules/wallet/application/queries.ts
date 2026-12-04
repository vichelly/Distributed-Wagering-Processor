import { Inject, Injectable } from '@nestjs/common';
import { UNIT_OF_WORK, type UnitOfWork } from '../../../shared/application/unit-of-work';
import type { Money } from '../../../shared/domain/money';
import type { Wallet } from '../domain/wallet';
import {
  LEDGER_REPOSITORY,
  WALLET_REPOSITORY,
  type LedgerPageEntry,
  type LedgerRepository,
  type WalletRepository,
} from './ports';

export const LEDGER_PAGE_DEFAULT_LIMIT = 50;
export const LEDGER_PAGE_MAX_LIMIT = 200;

@Injectable()
export class GetWallet {
  constructor(@Inject(WALLET_REPOSITORY) private readonly wallets: WalletRepository) {}

  execute(walletId: string): Promise<Wallet | undefined> {
    return this.wallets.findById(walletId);
  }
}

export interface LedgerPage {
  readonly entries: readonly LedgerPageEntry[];
  /** Sequence to continue from, or undefined at the end. */
  readonly nextBeforeSeq: bigint | undefined;
}

@Injectable()
export class GetLedgerPage {
  constructor(
    @Inject(WALLET_REPOSITORY) private readonly wallets: WalletRepository,
    @Inject(LEDGER_REPOSITORY) private readonly ledger: LedgerRepository,
  ) {}

  /** Returns undefined when the wallet does not exist. */
  async execute(walletId: string, beforeSeq: bigint | undefined, limit: number): Promise<LedgerPage | undefined> {
    if (!(await this.wallets.exists(walletId))) {
      return undefined;
    }
    // Fetch one extra row to know whether another page exists.
    const rows = await this.ledger.page(walletId, { beforeSeq, limit: limit + 1 });
    const entries = rows.slice(0, limit);
    const last = entries.at(-1);
    return { entries, nextBeforeSeq: rows.length > limit && last ? last.seq : undefined };
  }
}

export interface ReconciliationReport {
  readonly walletId: string;
  readonly storedBalance: Money;
  readonly calculatedBalance: Money;
  readonly difference: Money;
  readonly consistent: boolean;
  readonly checkedEntries: number;
}

/**
 * Compares the materialized balance with the balance rebuilt from the ledger,
 * both read from the same REPEATABLE READ snapshot. Never corrects anything:
 * a divergence is reported to the caller, who logs it and counts it.
 */
@Injectable()
export class ReconcileWallet {
  constructor(
    @Inject(UNIT_OF_WORK) private readonly uow: UnitOfWork,
    @Inject(WALLET_REPOSITORY) private readonly wallets: WalletRepository,
    @Inject(LEDGER_REPOSITORY) private readonly ledger: LedgerRepository,
  ) {}

  execute(walletId: string): Promise<ReconciliationReport | undefined> {
    return this.uow.run(
      async () => {
        const wallet = await this.wallets.findById(walletId);
        if (!wallet) {
          return undefined;
        }
        const summary = await this.ledger.summarize(walletId, wallet.currency);
        const difference = wallet.balance.subtract(summary.calculatedBalance);
        const lastLineMatches =
          summary.lastBalanceAfter === undefined
            ? wallet.balance.isZero()
            : summary.lastBalanceAfter.equals(wallet.balance);
        return {
          walletId,
          storedBalance: wallet.balance,
          calculatedBalance: summary.calculatedBalance,
          difference,
          consistent: difference.isZero() && lastLineMatches,
          checkedEntries: summary.entries,
        };
      },
      { isolation: 'REPEATABLE READ', readOnly: true },
    );
  }
}
