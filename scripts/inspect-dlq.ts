/**
 * Lists messages in the dead-letter queue without consuming them for long
 * (they become visible again after 5 seconds).
 *
 *   bun scripts/inspect-dlq.ts
 */
import { GetQueueUrlCommand, ReceiveMessageCommand, SQSClient } from '@aws-sdk/client-sqs';

process.env.AWS_ACCESS_KEY_ID ??= 'test';
process.env.AWS_SECRET_ACCESS_KEY ??= 'test';

const queueName = process.env.SQS_WAGER_DLQ_NAME ?? 'wager-transactions-dlq.fifo';
const sqs = new SQSClient({ region: process.env.AWS_REGION ?? 'us-east-1', endpoint: process.env.SQS_ENDPOINT ?? 'http://localhost:4566' });
const { QueueUrl } = await sqs.send(new GetQueueUrlCommand({ QueueName: queueName }));

const output = await sqs.send(
  new ReceiveMessageCommand({
    QueueUrl,
    MaxNumberOfMessages: 10,
    WaitTimeSeconds: 1,
    VisibilityTimeout: 5,
    MessageAttributeNames: ['All'],
    MessageSystemAttributeNames: ['ApproximateReceiveCount', 'MessageGroupId'],
  }),
);

const messages = output.Messages ?? [];
console.log(`${messages.length} message(s) in ${queueName}`);
for (const message of messages) {
  console.log(
    JSON.stringify(
      {
        messageId: message.MessageId,
        reason: message.MessageAttributes?.deadLetterReason?.StringValue ?? '(redrive policy)',
        receiveCount: message.Attributes?.ApproximateReceiveCount,
        body: message.Body,
      },
      null,
      2,
    ),
  );
}
