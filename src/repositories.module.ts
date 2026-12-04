import { Global, Module } from '@nestjs/common';
import { WAGER_TRANSACTION_REPOSITORY } from './modules/wagering/application/ports';
import { PgWagerTransactionRepository } from './modules/wagering/infrastructure/pg-wager-transaction-repository';
import { LEDGER_REPOSITORY, WALLET_REPOSITORY } from './modules/wallet/application/ports';
import { PgLedgerRepository } from './modules/wallet/infrastructure/pg-ledger-repository';
import { PgWalletRepository } from './modules/wallet/infrastructure/pg-wallet-repository';
import { Database } from './shared/infrastructure/persistence/database';

/** Binds the repository ports of both modules to their PostgreSQL adapters. */
@Global()
@Module({
  providers: [
    { provide: WALLET_REPOSITORY, useFactory: (db: Database) => new PgWalletRepository(db), inject: [Database] },
    { provide: LEDGER_REPOSITORY, useFactory: (db: Database) => new PgLedgerRepository(db), inject: [Database] },
    {
      provide: WAGER_TRANSACTION_REPOSITORY,
      useFactory: (db: Database) => new PgWagerTransactionRepository(db),
      inject: [Database],
    },
  ],
  exports: [WALLET_REPOSITORY, LEDGER_REPOSITORY, WAGER_TRANSACTION_REPOSITORY],
})
export class RepositoriesModule {}
