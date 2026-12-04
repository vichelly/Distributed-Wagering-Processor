/**
 * Sends a WagerTransactionRequested message to the wager queue.
 *
 *   bun scripts/send-message.ts --wallet <uuid> --player <uuid> --kind BET --amount 25.00 \
 *     [--external tx-1] [--reference bet-1] [--round round-1] [--message-id msg-1]
 */
import { GetQueueUrlCommand, SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { parseArgs } from 'node:util';

process.env.AWS_ACCESS_KEY_ID ??= 'test';
process.env.AWS_SECRET_ACCESS_KEY ??= 'test';

const { values } = parseArgs({
  options: {
    wallet: { type: 'string' },
    player: { type: 'string' },
    kind: { type: 'string', default: 'BET' },
    amount: { type: 'string', default: '10.00' },
    currency: { type: 'string', default: 'BRL' },
    provider: { type: 'string', default: 'provider-a' },
    external: { type: 'string' },
    reference: { type: 'string' },
    round: { type: 'string', default: 'round-1' },
    game: { type: 'string', default: 'fortune-chimp' },
    'message-id': { type: 'string' },
    queue: { type: 'string', default: process.env.SQS_WAGER_QUEUE_NAME ?? 'wager-transactions.fifo' },
  },
});

if (!values.wallet || !values.player) {
  console.error('usage: bun scripts/send-message.ts --wallet <uuid> --player <uuid> [--kind BET] [--amount 10.00] ...');
  process.exit(2);
}

const externalTransactionId = values.external ?? `tx-${Bun.randomUUIDv7()}`;
const message = {
  messageId: values['message-id'] ?? `msg-${Bun.randomUUIDv7()}`,
  type: 'WagerTransactionRequested',
  occurredAt: new Date().toISOString(),
  data: {
    providerId: values.provider,
    externalTransactionId,
    idempotencyKey: `${values.provider}:${externalTransactionId}`,
    playerId: values.player,
    walletId: values.wallet,
    roundId: values.round,
    gameId: values.game,
    kind: values.kind,
    money: { amount: values.amount, currency: values.currency },
    ...(values.reference ? { referenceExternalTransactionId: values.reference } : {}),
  },
};

const sqs = new SQSClient({ region: process.env.AWS_REGION ?? 'us-east-1', endpoint: process.env.SQS_ENDPOINT ?? 'http://localhost:4566' });
const { QueueUrl } = await sqs.send(new GetQueueUrlCommand({ QueueName: values.queue }));
await sqs.send(
  new SendMessageCommand({
    QueueUrl,
    MessageBody: JSON.stringify(message),
    MessageGroupId: values.wallet,
    MessageDeduplicationId: message.messageId,
  }),
);
console.log(JSON.stringify(message, null, 2));
