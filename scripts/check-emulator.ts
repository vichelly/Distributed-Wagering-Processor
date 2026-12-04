/**
 * Checks the SQS behaviours the service relies on against the configured emulator:
 * RedrivePolicy, ChangeMessageVisibility, ApproximateReceiveCount and FIFO deduplication.
 *
 *   SQS_ENDPOINT=http://localhost:4566 bun scripts/check-emulator.ts
 */
import {
  ChangeMessageVisibilityCommand,
  CreateQueueCommand,
  DeleteQueueCommand,
  GetQueueAttributesCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';

process.env.AWS_ACCESS_KEY_ID ??= 'test';
process.env.AWS_SECRET_ACCESS_KEY ??= 'test';

const sqs = new SQSClient({ region: 'us-east-1', endpoint: process.env.SQS_ENDPOINT ?? 'http://localhost:4566' });
const suffix = Date.now().toString(36);
const results: { check: string; ok: boolean; detail: string }[] = [];

function record(check: string, ok: boolean, detail: string): void {
  results.push({ check, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${check} — ${detail}`);
}

async function receive(url: string, visibility: number, wait = 2) {
  const output = await sqs.send(
    new ReceiveMessageCommand({
      QueueUrl: url,
      MaxNumberOfMessages: 1,
      WaitTimeSeconds: wait,
      VisibilityTimeout: visibility,
      MessageSystemAttributeNames: ['ApproximateReceiveCount'],
    }),
  );
  return output.Messages?.[0];
}

const dlq = await sqs.send(new CreateQueueCommand({ QueueName: `check-${suffix}-dlq.fifo`, Attributes: { FifoQueue: 'true' } }));
const dlqArn = (await sqs.send(new GetQueueAttributesCommand({ QueueUrl: dlq.QueueUrl, AttributeNames: ['QueueArn'] })))
  .Attributes?.QueueArn;
const main = await sqs.send(
  new CreateQueueCommand({
    QueueName: `check-${suffix}.fifo`,
    Attributes: {
      FifoQueue: 'true',
      VisibilityTimeout: '1',
      RedrivePolicy: JSON.stringify({ deadLetterTargetArn: dlqArn, maxReceiveCount: '2' }),
    },
  }),
);
const mainUrl = main.QueueUrl as string;
const dlqUrl = dlq.QueueUrl as string;

try {
  // FIFO deduplication: same MessageDeduplicationId within 5 minutes is delivered once.
  for (let i = 0; i < 2; i += 1) {
    await sqs.send(new SendMessageCommand({ QueueUrl: mainUrl, MessageBody: 'm1', MessageGroupId: 'g', MessageDeduplicationId: 'd1' }));
  }
  const depth = await sqs.send(new GetQueueAttributesCommand({ QueueUrl: mainUrl, AttributeNames: ['ApproximateNumberOfMessages'] }));
  record('FIFO deduplication', depth.Attributes?.ApproximateNumberOfMessages === '1', `messages after 2 identical sends: ${depth.Attributes?.ApproximateNumberOfMessages}`);

  // ApproximateReceiveCount + ChangeMessageVisibility(0) makes it visible again immediately.
  const first = await receive(mainUrl, 30);
  record('ApproximateReceiveCount (1st)', first?.Attributes?.ApproximateReceiveCount === '1', `got ${first?.Attributes?.ApproximateReceiveCount}`);
  await sqs.send(new ChangeMessageVisibilityCommand({ QueueUrl: mainUrl, ReceiptHandle: first?.ReceiptHandle, VisibilityTimeout: 0 }));
  const second = await receive(mainUrl, 1, 1);
  record('ChangeMessageVisibility(0)', second !== undefined, second ? 'visible again immediately' : 'not visible after reset');
  record('ApproximateReceiveCount (2nd)', second?.Attributes?.ApproximateReceiveCount === '2', `got ${second?.Attributes?.ApproximateReceiveCount}`);

  // RedrivePolicy: after maxReceiveCount (2) receives without delete, the next receive moves it to the DLQ.
  await Bun.sleep(1500);
  const third = await receive(mainUrl, 1, 2);
  const dead = await receive(dlqUrl, 30, 3);
  record('RedrivePolicy → DLQ', third === undefined && dead !== undefined, `main: ${third ? 'still delivered' : 'empty'}, dlq: ${dead ? 'has message' : 'empty'}`);
} finally {
  await sqs.send(new DeleteQueueCommand({ QueueUrl: mainUrl })).catch(() => undefined);
  await sqs.send(new DeleteQueueCommand({ QueueUrl: dlqUrl })).catch(() => undefined);
}

process.exit(results.every((r) => r.ok) ? 0 : 1);
