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

  async publish(messages: readonly OutboxMessage[]): Promise<{ published: string[]; failed: string[] }> {
    const published: string[] = [];
    const failed: string[] = [];
    if (messages.length === 0) {
      return { published, failed };
    }
    const queueUrl = await this.queues.url(this.queueName);
    for (let offset = 0; offset < messages.length; offset += SQS_BATCH_LIMIT) {
      const batch = messages.slice(offset, offset + SQS_BATCH_LIMIT);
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
        batch.forEach((message, index) => (failedIds.has(`m${index}`) ? failed : published).push(message.id));
      } catch {
        failed.push(...batch.map((message) => message.id));
      }
    }
    return { published, failed };
  }
}
