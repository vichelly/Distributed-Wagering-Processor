import type { MigrationObject } from '@mikro-orm/core';
import { Migration20261203000100Wallets } from './Migration20261203000100_wallets';
import { Migration20261203000200WagerTransactions } from './Migration20261203000200_wager_transactions';
import { Migration20261203000300WalletLedgerEntries } from './Migration20261203000300_wallet_ledger_entries';
import { Migration20261203000400WalletLedgerConsistency } from './Migration20261203000400_wallet_ledger_consistency';
import { Migration20261203000500InboxOutbox } from './Migration20261203000500_inbox_outbox';
import { Migration20261204000600OutboxSequence } from './Migration20261204000600_outbox_sequence';

/**
 * Explicit, ordered migration list (no file discovery, so it works the same
 * under Bun, in tests and in the container). Applied migrations are never
 * edited: changes always go into a new migration.
 */
export const migrations: MigrationObject[] = [
  { name: 'Migration20261203000100_wallets', class: Migration20261203000100Wallets },
  { name: 'Migration20261203000200_wager_transactions', class: Migration20261203000200WagerTransactions },
  { name: 'Migration20261203000300_wallet_ledger_entries', class: Migration20261203000300WalletLedgerEntries },
  { name: 'Migration20261203000400_wallet_ledger_consistency', class: Migration20261203000400WalletLedgerConsistency },
  { name: 'Migration20261203000500_inbox_outbox', class: Migration20261203000500InboxOutbox },
  { name: 'Migration20261204000600_outbox_sequence', class: Migration20261204000600OutboxSequence },
];
