import { Migration } from '@mikro-orm/migrations';

/**
 * Append-only ledger. Immutability has three layers: the domain class has no
 * mutators, a trigger rejects UPDATE/DELETE/TRUNCATE, and the application role
 * has no UPDATE/DELETE/TRUNCATE privilege on the table.
 */
export class Migration20261203000300WalletLedgerEntries extends Migration {
  override name = 'Migration20261203000300_wallet_ledger_entries';

  override up(): void {
    this.addSql(`
      CREATE TABLE wallet_ledger_entries (
        id              uuid          PRIMARY KEY,
        seq             bigint        GENERATED ALWAYS AS IDENTITY,
        wallet_id       uuid          NOT NULL REFERENCES wallets (id),
        transaction_id  uuid          NOT NULL REFERENCES wager_transactions (id),
        wallet_version  integer       NOT NULL CONSTRAINT ck_ledger_wallet_version CHECK (wallet_version >= 1),
        direction       text          NOT NULL CONSTRAINT ck_ledger_direction CHECK (direction IN ('DEBIT', 'CREDIT')),
        amount          numeric(19,2) NOT NULL CONSTRAINT ck_ledger_amount_positive CHECK (amount > 0),
        currency        char(3)       NOT NULL CONSTRAINT ck_ledger_currency CHECK (currency ~ '^[A-Z]{3}$'),
        balance_before  numeric(19,2) NOT NULL CONSTRAINT ck_ledger_balance_before CHECK (balance_before >= 0),
        balance_after   numeric(19,2) NOT NULL CONSTRAINT ck_ledger_balance_after CHECK (balance_after >= 0),
        created_at      timestamptz   NOT NULL,
        CONSTRAINT uq_ledger_seq UNIQUE (seq),
        -- At most one entry per transaction per wallet.
        CONSTRAINT uq_ledger_transaction_wallet UNIQUE (transaction_id, wallet_id),
        -- One entry per wallet version: the chain has no gaps or forks; two writers on the same version collide.
        CONSTRAINT uq_ledger_wallet_version UNIQUE (wallet_id, wallet_version),
        CONSTRAINT ck_ledger_arithmetic CHECK (
          balance_after = balance_before + CASE direction WHEN 'CREDIT' THEN amount ELSE -amount END)
      );
    `);
    // Keyset pagination of a wallet's ledger, newest first.
    this.addSql(`CREATE INDEX ix_ledger_wallet_seq ON wallet_ledger_entries (wallet_id, seq DESC);`);

    this.addSql(`
      CREATE FUNCTION forbid_ledger_mutation() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'wallet_ledger_entries is append-only (% rejected)', TG_OP
          USING ERRCODE = 'P0001';
      END $$;
    `);
    this.addSql(`
      CREATE TRIGGER trg_ledger_immutable
        BEFORE UPDATE OR DELETE ON wallet_ledger_entries
        FOR EACH ROW EXECUTE FUNCTION forbid_ledger_mutation();
    `);
    this.addSql(`
      CREATE TRIGGER trg_ledger_no_truncate
        BEFORE TRUNCATE ON wallet_ledger_entries
        FOR EACH STATEMENT EXECUTE FUNCTION forbid_ledger_mutation();
    `);

    this.addSql(`GRANT SELECT, INSERT ON wallet_ledger_entries TO wagering_app;`);
    this.addSql(`REVOKE UPDATE, DELETE, TRUNCATE ON wallet_ledger_entries FROM wagering_app;`);
  }

  override down(): void {
    this.addSql(`DROP TABLE wallet_ledger_entries;`);
    this.addSql(`DROP FUNCTION forbid_ledger_mutation();`);
  }
}
