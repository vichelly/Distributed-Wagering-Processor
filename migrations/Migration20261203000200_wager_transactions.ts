import { Migration } from '@mikro-orm/migrations';

/**
 * Wager transactions: the idempotency record (UNIQUE idempotency_key keeps the
 * original outcome for replays) and the audit trail of every operation,
 * including rejections.
 */
export class Migration20261203000200WagerTransactions extends Migration {
  override name = 'Migration20261203000200_wager_transactions';

  override up(): void {
    this.addSql(`
      CREATE TABLE wager_transactions (
        id                                uuid          PRIMARY KEY,
        provider_id                       text          NOT NULL,
        external_transaction_id           text          NOT NULL,
        idempotency_key                   text          NOT NULL,
        payload_hash                      char(64)      NOT NULL CONSTRAINT ck_tx_payload_hash CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
        wallet_id                         uuid          NOT NULL REFERENCES wallets (id),
        player_id                         uuid          NOT NULL,
        round_id                          text          NOT NULL,
        game_id                           text          NOT NULL,
        kind                              text          NOT NULL CONSTRAINT ck_tx_kind
                                            CHECK (kind IN ('OPENING', 'BET', 'WIN', 'LOSS', 'REFUND', 'ROLLBACK')),
        amount                            numeric(19,2) NOT NULL CONSTRAINT ck_tx_amount_non_negative CHECK (amount >= 0),
        currency                          char(3)       NOT NULL CONSTRAINT ck_tx_currency CHECK (currency ~ '^[A-Z]{3}$'),
        reference_external_transaction_id text,
        reference_transaction_id          uuid          REFERENCES wager_transactions (id),
        status                            text          NOT NULL CONSTRAINT ck_tx_status
                                            CHECK (status IN ('PENDING', 'PENDING_REFERENCE', 'PROCESSED', 'REJECTED', 'FAILED')),
        failure_code                      text,
        balance_after                     numeric(19,2) CONSTRAINT ck_tx_balance_after_non_negative CHECK (balance_after >= 0),
        attempts                          integer       NOT NULL DEFAULT 0 CONSTRAINT ck_tx_attempts CHECK (attempts >= 0),
        next_attempt_at                   timestamptz,
        created_at                        timestamptz   NOT NULL,
        processed_at                      timestamptz,
        CONSTRAINT uq_tx_idempotency_key UNIQUE (idempotency_key),
        CONSTRAINT uq_tx_provider_external UNIQUE (provider_id, external_transaction_id),
        -- REFUND/ROLLBACK must reference something; OPENING/BET/LOSS never do; WIN may.
        CONSTRAINT ck_tx_reference CHECK (
          CASE
            WHEN kind IN ('REFUND', 'ROLLBACK') THEN reference_external_transaction_id IS NOT NULL
            WHEN kind IN ('OPENING', 'BET', 'LOSS') THEN reference_external_transaction_id IS NULL
            ELSE TRUE
          END),
        CONSTRAINT ck_tx_amount_positive CHECK (kind = 'LOSS' OR amount > 0),
        CONSTRAINT ck_tx_failure_code CHECK ((status IN ('REJECTED', 'FAILED')) = (failure_code IS NOT NULL)),
        CONSTRAINT ck_tx_next_attempt CHECK ((status = 'PENDING_REFERENCE') = (next_attempt_at IS NOT NULL)),
        CONSTRAINT ck_tx_processed_at CHECK ((status IN ('PROCESSED', 'REJECTED', 'FAILED')) = (processed_at IS NOT NULL)),
        CONSTRAINT ck_tx_reference_id_only_when_processed CHECK (reference_transaction_id IS NULL OR status = 'PROCESSED')
      );
    `);

    // A transaction can be reversed (REFUND or ROLLBACK) at most once in total, even under races.
    this.addSql(`
      CREATE UNIQUE INDEX uq_tx_single_reversal
        ON wager_transactions (reference_transaction_id)
        WHERE status = 'PROCESSED' AND kind IN ('REFUND', 'ROLLBACK');
    `);
    // Queue of the pending-reference worker.
    this.addSql(`
      CREATE INDEX ix_tx_pending_reference_due
        ON wager_transactions (next_attempt_at)
        WHERE status = 'PENDING_REFERENCE';
    `);
    // Finds pending transactions waiting for a given provider operation.
    this.addSql(`
      CREATE INDEX ix_tx_pending_reference_lookup
        ON wager_transactions (provider_id, reference_external_transaction_id)
        WHERE status = 'PENDING_REFERENCE';
    `);
    this.addSql(`CREATE INDEX ix_tx_wallet ON wager_transactions (wallet_id);`);
    this.addSql(`GRANT SELECT, INSERT, UPDATE ON wager_transactions TO wagering_app;`);
  }

  override down(): void {
    this.addSql(`DROP TABLE wager_transactions;`);
  }
}
