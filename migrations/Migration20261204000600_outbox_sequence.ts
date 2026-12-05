import { Migration } from '@mikro-orm/migrations';

/**
 * Per-aggregate publication order for the outbox.
 *
 * `seq` is assigned when the event is inserted, which happens while the
 * wallet row is locked; so, for one wallet, seq order is commit order and
 * wallet-version order. `occurred_at` cannot play that role: it is read from
 * each instance's clock, possibly before the lock is acquired.
 */
export class Migration20261204000600OutboxSequence extends Migration {
  override name = 'Migration20261204000600_outbox_sequence';

  override up(): void {
    this.addSql(`ALTER TABLE outbox_messages ADD COLUMN seq bigint GENERATED ALWAYS AS IDENTITY;`);
    this.addSql(`ALTER TABLE outbox_messages ADD CONSTRAINT uq_outbox_seq UNIQUE (seq);`);
    this.addSql(`DROP INDEX ix_outbox_due;`);
    this.addSql(`CREATE INDEX ix_outbox_pending_seq ON outbox_messages (seq) WHERE published_at IS NULL;`);
    this.addSql(`CREATE INDEX ix_outbox_pending_aggregate ON outbox_messages (aggregate_id, seq) WHERE published_at IS NULL;`);
  }

  override down(): void {
    this.addSql(`DROP INDEX ix_outbox_pending_aggregate;`);
    this.addSql(`DROP INDEX ix_outbox_pending_seq;`);
    this.addSql(`CREATE INDEX ix_outbox_due ON outbox_messages (next_attempt_at, occurred_at) WHERE published_at IS NULL;`);
    this.addSql(`ALTER TABLE outbox_messages DROP CONSTRAINT uq_outbox_seq;`);
    this.addSql(`ALTER TABLE outbox_messages DROP COLUMN seq;`);
  }
}
