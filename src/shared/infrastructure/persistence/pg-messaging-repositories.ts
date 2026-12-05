import type { InboxRepository, OutboxRepository } from '../../application/messaging-ports';
import type { InboxMessage } from '../../domain/inbox-message';
import { OutboxMessage } from '../../domain/outbox-message';
import type { Database } from './database';
import { toDate, toOptionalDate } from './row-mapping';

interface OutboxRow {
  id: string;
  aggregate_id: string;
  event_type: string;
  payload: Record<string, unknown>;
  occurred_at: string | Date;
  attempts: number;
  next_attempt_at: string | Date;
  published_at: string | Date | null;
}

function toOutboxMessage(row: OutboxRow): OutboxMessage {
  return OutboxMessage.rehydrate({
    id: row.id,
    aggregateId: row.aggregate_id,
    eventType: row.event_type,
    payload: row.payload,
    occurredAt: toDate(row.occurred_at),
    attempts: row.attempts,
    nextAttemptAt: toDate(row.next_attempt_at),
    publishedAt: toOptionalDate(row.published_at),
  });
}

export class PgOutboxRepository implements OutboxRepository {
  constructor(private readonly db: Database) {}

  async enqueue(messages: readonly OutboxMessage[]): Promise<void> {
    for (const message of messages) {
      await this.db.query(
        `INSERT INTO outbox_messages (id, aggregate_id, event_type, payload, occurred_at, attempts, next_attempt_at)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7)`,
        [
          message.id,
          message.aggregateId,
          message.eventType,
          JSON.stringify(message.payload),
          message.occurredAt,
          message.attempts,
          message.nextAttemptAt,
        ],
      );
    }
  }

  /**
   * Locks a batch of due messages, in per-aggregate order (`seq`). SKIP LOCKED
   * lets several publishers work in parallel on different batches; if a
   * publisher dies, its transaction aborts, the locks vanish and another
   * instance picks the batch up.
   *
   * A message is only returned when every earlier unpublished message of the
   * same aggregate is in this batch too. Otherwise an earlier one is held by
   * another publisher or waiting for a retry, and publishing this one now would
   * overtake it; it stays locked until COMMIT and is picked up on a later tick.
   */
  async claimDue(now: Date, limit: number): Promise<OutboxMessage[]> {
    const rows = await this.db.query<OutboxRow>(
      `WITH claimed AS MATERIALIZED (
         SELECT id, aggregate_id, seq
           FROM outbox_messages
          WHERE published_at IS NULL AND next_attempt_at <= $1
          ORDER BY seq
          LIMIT $2
          FOR UPDATE SKIP LOCKED
       )
       SELECT o.id, o.aggregate_id, o.event_type, o.payload, o.occurred_at, o.attempts, o.next_attempt_at, o.published_at
         FROM claimed c
         JOIN outbox_messages o ON o.id = c.id
        WHERE NOT EXISTS (
                SELECT 1
                  FROM outbox_messages earlier
                 WHERE earlier.aggregate_id = c.aggregate_id
                   AND earlier.published_at IS NULL
                   AND earlier.seq < c.seq
                   AND earlier.id NOT IN (SELECT id FROM claimed)
              )
        ORDER BY o.seq`,
      [now, limit],
    );
    return rows.map(toOutboxMessage);
  }

  async markPublished(messages: readonly OutboxMessage[]): Promise<void> {
    for (const message of messages) {
      await this.db.query(`UPDATE outbox_messages SET published_at = $2 WHERE id = $1`, [message.id, message.publishedAt]);
    }
  }

  async reschedule(messages: readonly OutboxMessage[]): Promise<void> {
    for (const message of messages) {
      await this.db.query(`UPDATE outbox_messages SET attempts = $2, next_attempt_at = $3 WHERE id = $1`, [
        message.id,
        message.attempts,
        message.nextAttemptAt,
      ]);
    }
  }

  async stats(now: Date): Promise<{ pending: number; oldestPendingAgeSeconds: number }> {
    const [row] = await this.db.query<{ pending: string; oldest: string | Date | null }>(
      `SELECT COUNT(*)::text AS pending, MIN(occurred_at) AS oldest FROM outbox_messages WHERE published_at IS NULL`,
    );
    const oldest = toOptionalDate(row?.oldest);
    return {
      pending: Number.parseInt(row?.pending ?? '0', 10),
      oldestPendingAgeSeconds: oldest ? Math.max(0, (now.getTime() - oldest.getTime()) / 1000) : 0,
    };
  }
}

export class PgInboxRepository implements InboxRepository {
  constructor(private readonly db: Database) {}

  async tryReceive(message: InboxMessage): Promise<boolean> {
    const rows = await this.db.query(
      `INSERT INTO inbox_messages (consumer_name, message_id, payload_hash, received_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (consumer_name, message_id) DO NOTHING
       RETURNING message_id`,
      [message.consumerName, message.messageId, message.payloadHash, message.receivedAt],
    );
    return rows.length === 1;
  }

  async markProcessed(message: InboxMessage): Promise<void> {
    await this.db.query(`UPDATE inbox_messages SET processed_at = $3 WHERE consumer_name = $1 AND message_id = $2`, [
      message.consumerName,
      message.messageId,
      message.processedAt ?? null,
    ]);
  }
}
