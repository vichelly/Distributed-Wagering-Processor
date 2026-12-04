import { Migration } from '@mikro-orm/migrations';

/**
 * Deferred consistency check between the materialized balance and the ledger.
 *
 * At COMMIT, for every wallet touched by the transaction, the balance and
 * version must equal balance_after / wallet_version of its latest ledger entry
 * (or 0.00 / 1 when it has no entries). A bug that changes a balance without a
 * ledger line, or vice versa, makes the commit fail.
 */
export class Migration20261203000400WalletLedgerConsistency extends Migration {
  override name = 'Migration20261203000400_wallet_ledger_consistency';

  override up(): void {
    this.addSql(`
      CREATE FUNCTION assert_wallet_matches_ledger() RETURNS trigger
      LANGUAGE plpgsql AS $$
      DECLARE
        -- TG_ARGV[0] names the column holding the wallet id ('id' on wallets, 'wallet_id' on the ledger).
        target_wallet uuid := (to_jsonb(NEW) ->> TG_ARGV[0])::uuid;
        stored_balance numeric(19,2);
        stored_version integer;
        last_balance numeric(19,2);
        last_version integer;
      BEGIN
        SELECT balance, version INTO stored_balance, stored_version FROM wallets WHERE id = target_wallet;

        SELECT balance_after, wallet_version INTO last_balance, last_version
          FROM wallet_ledger_entries
         WHERE wallet_id = target_wallet
         ORDER BY wallet_version DESC
         LIMIT 1;

        IF NOT FOUND THEN
          last_balance := 0;
          last_version := 1;
        END IF;

        IF stored_balance <> last_balance OR stored_version <> last_version THEN
          RAISE EXCEPTION 'wallet % diverges from its ledger: balance %/% version %/%',
            target_wallet, stored_balance, last_balance, stored_version, last_version
            USING ERRCODE = '23514', CONSTRAINT = 'ck_wallet_matches_ledger';
        END IF;
        RETURN NULL;
      END $$;
    `);
    this.addSql(`
      CREATE CONSTRAINT TRIGGER trg_wallet_matches_ledger
        AFTER INSERT OR UPDATE ON wallets
        DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW EXECUTE FUNCTION assert_wallet_matches_ledger('id');
    `);
    this.addSql(`
      CREATE CONSTRAINT TRIGGER trg_ledger_matches_wallet
        AFTER INSERT ON wallet_ledger_entries
        DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW EXECUTE FUNCTION assert_wallet_matches_ledger('wallet_id');
    `);
  }

  override down(): void {
    this.addSql(`DROP TRIGGER trg_ledger_matches_wallet ON wallet_ledger_entries;`);
    this.addSql(`DROP TRIGGER trg_wallet_matches_ledger ON wallets;`);
    this.addSql(`DROP FUNCTION assert_wallet_matches_ledger();`);
  }
}
