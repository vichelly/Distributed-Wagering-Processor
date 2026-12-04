import { Migration } from '@mikro-orm/migrations';

/**
 * Runtime role and wallets.
 *
 * The application connects as `wagering_app` (created here as NOLOGIN when it
 * does not exist; local/dev setups create it with LOGIN beforehand), which only
 * receives the privileges it needs. Migrations run as the schema owner.
 */
export class Migration20261203000100Wallets extends Migration {
  override name = 'Migration20261203000100_wallets';

  override up(): void {
    this.addSql(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'wagering_app') THEN
          CREATE ROLE wagering_app NOLOGIN;
        END IF;
      END $$;
    `);
    this.addSql(`GRANT USAGE ON SCHEMA public TO wagering_app;`);

    this.addSql(`
      CREATE TABLE wallets (
        id          uuid          PRIMARY KEY,
        player_id   uuid          NOT NULL,
        currency    char(3)       NOT NULL CONSTRAINT ck_wallet_currency CHECK (currency ~ '^[A-Z]{3}$'),
        balance     numeric(19,2) NOT NULL CONSTRAINT ck_wallet_balance_non_negative CHECK (balance >= 0),
        version     integer       NOT NULL CONSTRAINT ck_wallet_version_positive CHECK (version >= 1),
        created_at  timestamptz   NOT NULL,
        updated_at  timestamptz   NOT NULL,
        CONSTRAINT uq_wallet_player_currency UNIQUE (player_id, currency)
      );
    `);
    this.addSql(`GRANT SELECT, INSERT, UPDATE ON wallets TO wagering_app;`);
  }

  override down(): void {
    this.addSql(`DROP TABLE wallets;`);
    this.addSql(`REVOKE USAGE ON SCHEMA public FROM wagering_app;`);
  }
}
