import { Migration } from '@mikro-orm/migrations';

/**
 * Inbox (deduplication of consumed messages) and transactional outbox
 * (events written in the same transaction as the financial change).
 */
export class Migration20261203000500InboxOutbox extends Migration {
  override name = 'Migration20261203000500_inbox_outbox';

  override up(): void {
    this.addSql(`
      CREATE TABLE inbox_messages (
        consumer_name  text        NOT NULL,
        message_id     text        NOT NULL,
        payload_hash   char(64)    NOT NULL,
        received_at    timestamptz NOT NULL,
        processed_at   timestamptz,
        CONSTRAINT pk_inbox_messages PRIMARY KEY (consumer_name, message_id)
      );
    `);
    this.addSql(`GRANT SELECT, INSERT, UPDATE ON inbox_messages TO wagering_app;`);

    this.addSql(`
      CREATE TABLE outbox_messages (
        id               uuid        PRIMARY KEY,
        aggregate_id     uuid        NOT NULL,
        event_type       text        NOT NULL,
        payload          jsonb       NOT NULL,
        occurred_at      timestamptz NOT NULL,
        attempts         integer     NOT NULL DEFAULT 0 CONSTRAINT ck_outbox_attempts CHECK (attempts >= 0),
        next_attempt_at  timestamptz NOT NULL,
        published_at     timestamptz
      );
    `);
    this.addSql(`
      CREATE INDEX ix_outbox_due
        ON outbox_messages (next_attempt_at, occurred_at)
        WHERE published_at IS NULL;
    `);
    this.addSql(`GRANT SELECT, INSERT, UPDATE ON outbox_messages TO wagering_app;`);
  }

  override down(): void {
    this.addSql(`DROP TABLE outbox_messages;`);
    this.addSql(`DROP TABLE inbox_messages;`);
  }
}
