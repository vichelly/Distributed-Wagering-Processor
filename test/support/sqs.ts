import { GetQueueAttributesCommand, ReceiveMessageCommand, SendMessageCommand, DeleteMessageCommand } from '@aws-sdk/client-sqs';
import type { TestEnvironment } from './environment';

export interface WagerMessageInput {
  readonly messageId?: string;
  readonly idempotencyKey?: string;
  readonly data: Record<string, unknown> & { providerId: string; externalTransactionId: string; walletId: string };
}

export function wagerMessage(input: WagerMessageInput) {
  return {
    messageId: input.messageId ?? `msg-${Bun.randomUUIDv7()}`,
    type: 'WagerTransactionRequested',
    occurredAt: new Date().toISOString(),
    data: {
      ...input.data,
      idempotencyKey: input.idempotencyKey ?? `${input.data.providerId}:${input.data.externalTransactionId}`,
    },
  };
}

/** Sends a body to the wager queue. The SQS dedup id is random so tests control duplicates explicitly. */
export async function sendToWagerQueue(env: TestEnvironment, body: unknown, groupId: string): Promise<void> {
  await env.sqs.send(
    new SendMessageCommand({
      QueueUrl: await env.queueUrl(env.queues.wager),
      MessageBody: typeof body === 'string' ? body : JSON.stringify(body),
      MessageGroupId: groupId,
      MessageDeduplicationId: Bun.randomUUIDv7(),
    }),
  );
}

export async function queueDepth(env: TestEnvironment, queueName: string): Promise<{ visible: number; inFlight: number }> {
  const output = await env.sqs.send(
    new GetQueueAttributesCommand({
      QueueUrl: await env.queueUrl(queueName),
      AttributeNames: ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible'],
    }),
  );
  return {
    visible: Number.parseInt(output.Attributes?.ApproximateNumberOfMessages ?? '0', 10),
    inFlight: Number.parseInt(output.Attributes?.ApproximateNumberOfMessagesNotVisible ?? '0', 10),
  };
}

/** Drains a queue, returning parsed bodies (deletes what it reads). */
export async function drainQueue(env: TestEnvironment, queueName: string, idleRounds = 2): Promise<Record<string, unknown>[]> {
  const url = await env.queueUrl(queueName);
  const bodies: Record<string, unknown>[] = [];
  let idle = 0;
  while (idle < idleRounds) {
    const output = await env.sqs.send(new ReceiveMessageCommand({ QueueUrl: url, MaxNumberOfMessages: 10, WaitTimeSeconds: 1 }));
    const messages = output.Messages ?? [];
    if (messages.length === 0) {
      idle += 1;
      continue;
    }
    idle = 0;
    for (const message of messages) {
      bodies.push(parseBody(message.Body ?? ''));
      await env.sqs.send(new DeleteMessageCommand({ QueueUrl: url, ReceiptHandle: message.ReceiptHandle }));
    }
  }
  return bodies;
}

function parseBody(body: string): Record<string, unknown> {
  try {
    return JSON.parse(body) as Record<string, unknown>;
  } catch {
    return { raw: body };
  }
}
