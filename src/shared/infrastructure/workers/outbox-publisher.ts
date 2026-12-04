import type { Logger } from 'pino';
import type { EventPublisher, OutboxRepository } from '../../application/messaging-ports';
import type { UnitOfWork } from '../../application/unit-of-work';
import type { BackoffPolicy } from '../../domain/backoff';
import type { Clock } from '../../domain/ports';
import type { Metrics } from '../observability/metrics';
import { PollingLoop } from './polling-loop';

export interface OutboxPublisherSettings {
  readonly batchSize: number;
  readonly pollIntervalMs: number;
  readonly retry: BackoffPolicy;
}

/**
 * Publishes due outbox messages. Runs in every instance: each tick locks a
 * batch with FOR UPDATE SKIP LOCKED, publishes it and records the outcome in
 * the same transaction. A crash after publishing and before COMMIT republishes
 * the batch later — consumers deduplicate by eventId.
 *
 * Trade-off: the transaction stays open during the SQS call; batches are small
 * and the SDK has a short timeout. A lease column (locked_until) would avoid it.
 */
export class OutboxPublisher {
  private readonly loop: PollingLoop;

  constructor(
    private readonly uow: UnitOfWork,
    private readonly outbox: OutboxRepository,
    private readonly publisher: EventPublisher,
    private readonly clock: Clock,
    private readonly metrics: Metrics,
    private readonly settings: OutboxPublisherSettings,
    private readonly logger: Logger,
  ) {
    this.loop = new PollingLoop('outbox-publisher', () => this.publishBatch(), settings.pollIntervalMs, logger);
  }

  start(): void {
    this.loop.start();
  }

  stop(): Promise<void> {
    return this.loop.stop();
  }

  /** Publishes one batch; returns true when the batch was full (more may be waiting). */
  async publishBatch(): Promise<boolean> {
    const claimed = await this.uow.run(async () => {
      const now = this.clock.now();
      const due = await this.outbox.claimDue(now, this.settings.batchSize);
      if (due.length === 0) {
        return 0;
      }
      const { published } = await this.publisher.publish(due);
      const publishedIds = new Set(published);
      const done = due.filter((message) => publishedIds.has(message.id));
      const retry = due.filter((message) => !publishedIds.has(message.id));
      const at = this.clock.now();
      done.forEach((message) => message.markPublished(at));
      retry.forEach((message) => message.scheduleRetry(at, this.settings.retry));
      await this.outbox.markPublished(done);
      await this.outbox.reschedule(retry);
      this.metrics.outboxPublished.inc(done.length);
      if (retry.length > 0) {
        this.metrics.outboxPublishFailures.inc(retry.length);
        this.logger.warn({ failed: retry.length }, 'outbox messages rescheduled after publish failure');
      }
      return due.length;
    });
    await this.refreshGauges();
    return claimed >= this.settings.batchSize;
  }

  async refreshGauges(): Promise<void> {
    const stats = await this.outbox.stats(this.clock.now());
    this.metrics.outboxPending.set(stats.pending);
    this.metrics.outboxLag.set(stats.oldestPendingAgeSeconds);
  }
}
