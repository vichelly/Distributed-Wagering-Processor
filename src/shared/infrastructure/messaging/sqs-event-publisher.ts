import { SendMessageBatchCommand, type SQSClient } from '@aws-sdk/client-sqs';
import type { EventPublisher } from '../../application/messaging-ports';
import type { OutboxMessage } from '../../domain/outbox-message';
import type { QueueDirectory } from './sqs-client';

const SQS_BATCH_LIMIT = 10;

/**
 * Publishes outbox messages to a FIFO queue. MessageGroupId = aggregateId keeps
 * a wallet's events in order; MessageDeduplicationId = eventId makes broker-side
 * deduplication (5 minutes) and consumer-side deduplication use the same key.
 */
export class SqsEventPublisher implements EventPublisher {
  constructor(
    private readonly sqs: SQSClient,
    private readonly queues: QueueDirectory,
    private readonly queueName: string,
  ) {}

  /**
   * `messages` come in per-aggregate order. Each SendMessageBatch call carries
   * at most one message per aggregate, so a partial batch failure can never
   * let a later event of a wallet through while an earlier one failed; after
   * a failure the aggregate's remaining messages are not sent (they are
   * rescheduled and retried in order).
   */
  async publish(messages: readonly OutboxMessage[]): Promise<{ published: string[]; failed: string[] }> {
    const published: string[] = [];
    const failed: string[] = [];
    if (messages.length === 0) {
      return { published, failed };
    }
    const queueUrl = await this.queues.url(this.queueName);
    const blocked = new Set<string>();
    let pending = [...messages];
    while (pending.length > 0) {
      const { batch, rest } = nextBatch(pending, blocked, failed);
      pending = rest;
      if (batch.length === 0) {
        continue;
      }
      try {
        const output = await this.sqs.send(
          new SendMessageBatchCommand({
            QueueUrl: queueUrl,
            Entries: batch.map((message, index) => ({
              Id: `m${index}`,
              MessageBody: JSON.stringify(message.payload),
              MessageGroupId: message.aggregateId,
              MessageDeduplicationId: message.id,
              MessageAttributes: { eventType: { DataType: 'String', StringValue: message.eventType } },
            })),
          }),
        );
        const failedIds = new Set((output.Failed ?? []).map((entry) => entry.Id));
        batch.forEach((message, index) => {
          if (failedIds.has(`m${index}`)) {
            failed.push(message.id);
            blocked.add(message.aggregateId);
          } else {
            published.push(message.id);
          }
        });
      } catch {
        failed.push(...batch.map((message) => message.id));
        batch.forEach((message) => blocked.add(message.aggregateId));
      }
    }
    return { published, failed };
  }
}

/**
 * Picks the next SendMessageBatch: the first pending message of up to
 * SQS_BATCH_LIMIT distinct aggregates. Once an aggregate is deferred, all its
 * later messages are deferred too; messages of blocked aggregates fail.
 */
export function nextBatch(
  pending: readonly OutboxMessage[],
  blocked: ReadonlySet<string>,
  failed: string[],
): { batch: OutboxMessage[]; rest: OutboxMessage[] } {
  const batch: OutboxMessage[] = [];
  const rest: OutboxMessage[] = [];
  const taken = new Set<string>();
  for (const message of pending) {
    if (blocked.has(message.aggregateId)) {
      failed.push(message.id);
    } else if (taken.has(message.aggregateId) || batch.length === SQS_BATCH_LIMIT) {
      taken.add(message.aggregateId);
      rest.push(message);
    } else {
      taken.add(message.aggregateId);
      batch.push(message);
    }
  }
  return { batch, rest };
}
