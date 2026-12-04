import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  type Message,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import type { Logger } from 'pino';
import type { Hasher } from '../../../shared/domain/ports';
import type { QueueDirectory } from '../../../shared/infrastructure/messaging/sqs-client';
import type { Metrics } from '../../../shared/infrastructure/observability/metrics';
import { enrichContext, runWithContext } from '../../../shared/infrastructure/observability/request-context';
import type { ProcessWagerTransaction } from '../application/process-wager-transaction';
import { parseWagerMessage } from '../application/wager-contract';
import { isTransient, recordTransientFailure, recordWagerResult } from '../infrastructure/record-wager-metrics';
import { dispositionForError, dispositionForResult, type MessageDisposition } from './message-disposition';

export interface WagerConsumerSettings {
  readonly queueName: string;
  readonly dlqName: string;
  readonly consumerName: string;
  readonly maxInFlight: number;
  readonly waitTimeSeconds: number;
  readonly visibilityTimeoutSeconds: number;
  readonly maxReceiveCount: number;
  readonly maxRetryDelaySeconds: number;
  readonly shutdownGraceMs: number;
  /** Test-only: exit the process right after COMMIT, before deleting the message. */
  readonly crashAfterCommitBeforeAck: boolean;
}

interface InFlight {
  readonly receiptHandle: string;
  readonly done: Promise<void>;
}

/**
 * Consumes wager-transactions.fifo with the same use case as the HTTP API.
 *
 * - inbox by (consumerName, messageId) in the same SQL transaction → a
 *   redelivery after a crash is acknowledged without a second effect;
 * - the message is deleted only after COMMIT;
 * - business outcomes are acked, transient failures retried with backoff via
 *   ChangeMessageVisibility, permanent failures sent to the DLQ;
 * - SIGTERM: stop polling, wait for in-flight messages up to a grace period and
 *   make the rest visible again immediately.
 */
export class WagerSqsConsumer {
  private running = false;
  private pollAbort: AbortController | undefined;
  private loopDone: Promise<void> | undefined;
  private readonly inFlight = new Map<string, InFlight>();

  constructor(
    private readonly sqs: SQSClient,
    private readonly queues: QueueDirectory,
    private readonly useCase: ProcessWagerTransaction,
    private readonly hasher: Hasher,
    private readonly metrics: Metrics,
    private readonly settings: WagerConsumerSettings,
    private readonly logger: Logger,
  ) {}

  start(): void {
    if (this.running) {
      return;
    }
    this.running = true;
    this.loopDone = this.pollLoop();
  }

  async stop(): Promise<void> {
    if (!this.running) {
      return;
    }
    this.running = false;
    this.pollAbort?.abort();
    await this.loopDone;

    const pending = [...this.inFlight.values()];
    const graceExpired = new Promise<'timeout'>((resolve) =>
      setTimeout(() => resolve('timeout'), this.settings.shutdownGraceMs).unref?.(),
    );
    const outcome = await Promise.race([Promise.all(pending.map((item) => item.done)).then(() => 'drained'), graceExpired]);
    if (outcome === 'timeout' && this.inFlight.size > 0) {
      const queueUrl = await this.queues.url(this.settings.queueName);
      this.logger.warn({ releasing: this.inFlight.size }, 'shutdown grace expired, releasing in-flight messages');
      await Promise.all(
        [...this.inFlight.values()].map((item) =>
          this.sqs
            .send(
              new ChangeMessageVisibilityCommand({
                QueueUrl: queueUrl,
                ReceiptHandle: item.receiptHandle,
                VisibilityTimeout: 0,
              }),
            )
            .catch(() => undefined),
        ),
      );
    }
    this.logger.info('wager consumer stopped');
  }

  private async pollLoop(): Promise<void> {
    let failures = 0;
    while (this.running) {
      const capacity = this.settings.maxInFlight - this.inFlight.size;
      if (capacity <= 0) {
        await Promise.race([...this.inFlight.values()].map((item) => item.done));
        continue;
      }
      try {
        const queueUrl = await this.queues.url(this.settings.queueName);
        this.pollAbort = new AbortController();
        const output = await this.sqs.send(
          new ReceiveMessageCommand({
            QueueUrl: queueUrl,
            MaxNumberOfMessages: Math.min(10, capacity),
            WaitTimeSeconds: this.settings.waitTimeSeconds,
            VisibilityTimeout: this.settings.visibilityTimeoutSeconds,
            MessageSystemAttributeNames: ['ApproximateReceiveCount', 'MessageGroupId'],
          }),
          { abortSignal: this.pollAbort.signal },
        );
        failures = 0;
        for (const message of output.Messages ?? []) {
          this.dispatch(queueUrl, message);
        }
      } catch (error) {
        if (!this.running) {
          break;
        }
        failures += 1;
        this.logger.warn({ err: error, failures }, 'failed to receive messages');
        await new Promise((resolve) => setTimeout(resolve, Math.min(1000 * 2 ** failures, 30_000)));
      }
    }
  }

  private dispatch(queueUrl: string, message: Message): void {
    const key = message.MessageId ?? message.ReceiptHandle ?? String(Math.random());
    const done = this.handle(queueUrl, message)
      .then(() => undefined)
      .catch((error: unknown) => this.logger.error({ err: error }, 'unhandled consumer error'))
      .finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, { receiptHandle: message.ReceiptHandle ?? '', done });
  }

  /** Processes one message and applies its disposition. Exposed for tests. */
  async handle(queueUrl: string, message: Message): Promise<MessageDisposition> {
    const body = message.Body ?? '';
    const receiveCount = Number.parseInt(message.Attributes?.ApproximateReceiveCount ?? '1', 10);
    const correlationId = message.MessageId ?? 'unknown';
    return runWithContext({ correlationId, messageId: message.MessageId ?? 'unknown' }, async () => {
      const started = performance.now();
      let disposition: MessageDisposition;
      try {
        const parsed = parseWagerMessage(JSON.parse(body));
        enrichContext({
          correlationId: parsed.messageId,
          messageId: parsed.messageId,
          walletId: parsed.payload.walletId,
          providerId: parsed.payload.providerId,
        });
        const result = await this.useCase.execute({
          payload: parsed.payload,
          idempotencyKey: parsed.idempotencyKey,
          source: 'sqs',
          context: { correlationId: parsed.messageId, causationId: parsed.messageId },
          inbox: {
            consumerName: this.settings.consumerName,
            messageId: parsed.messageId,
            payloadHash: this.hasher.sha256Hex(body),
          },
        });
        if ('transaction' in result) {
          enrichContext({ transactionId: result.transaction.id });
        }
        recordWagerResult(this.metrics, result, 'sqs', parsed.payload.kind, (performance.now() - started) / 1000);
        if (this.settings.crashAfterCommitBeforeAck) {
          this.logger.fatal('FAIL_POINT after_commit_before_ack: exiting before deleting the message');
          process.exit(1);
        }
        disposition = dispositionForResult(result);
      } catch (error) {
        if (isTransient(error)) {
          recordTransientFailure(this.metrics, error, 'sqs');
        }
        disposition = dispositionForError(error, receiveCount, {
          maxReceiveCount: this.settings.maxReceiveCount,
          maxDelaySeconds: this.settings.maxRetryDelaySeconds,
        });
        this.logger.warn({ err: error, receiveCount, disposition }, 'wager message failed');
      }
      await this.apply(queueUrl, message, disposition);
      this.logger.info({ receiveCount, disposition: disposition.action, reason: disposition.reason }, 'wager message handled');
      return disposition;
    });
  }

  private async apply(queueUrl: string, message: Message, disposition: MessageDisposition): Promise<void> {
    const receiptHandle = message.ReceiptHandle ?? '';
    switch (disposition.action) {
      case 'ack':
        await this.sqs.send(new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: receiptHandle }));
        return;
      case 'retry':
        this.metrics.sqsRetries.inc({ reason: disposition.reason });
        await this.sqs
          .send(
            new ChangeMessageVisibilityCommand({
              QueueUrl: queueUrl,
              ReceiptHandle: receiptHandle,
              VisibilityTimeout: disposition.delaySeconds,
            }),
          )
          .catch((error: unknown) => this.logger.warn({ err: error }, 'could not change visibility; timeout applies'));
        return;
      case 'dead-letter': {
        const dlqUrl = await this.queues.url(this.settings.dlqName);
        await this.sqs.send(
          new SendMessageCommand({
            QueueUrl: dlqUrl,
            MessageBody: message.Body ?? '',
            MessageGroupId: message.Attributes?.MessageGroupId ?? 'dead-letter',
            MessageDeduplicationId: message.MessageId,
            MessageAttributes: {
              deadLetterReason: { DataType: 'String', StringValue: disposition.reason.slice(0, 256) },
            },
          }),
        );
        await this.sqs.send(new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: receiptHandle }));
        this.metrics.sqsDlqMessages.inc({ reason: disposition.reason.split(':')[0] ?? 'unknown' });
        return;
      }
    }
  }
}
