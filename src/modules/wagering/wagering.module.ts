import type { SQSClient } from '@aws-sdk/client-sqs';
import { Module, type BeforeApplicationShutdown, type OnApplicationBootstrap } from '@nestjs/common';
import { EVENT_PUBLISHER, OUTBOX_REPOSITORY, type EventPublisher, type OutboxRepository } from '../../shared/application/messaging-ports';
import { UNIT_OF_WORK, type UnitOfWork } from '../../shared/application/unit-of-work';
import { CLOCK, HASHER, type Clock, type Hasher } from '../../shared/domain/ports';
import { APP_CONFIG, type AppConfig } from '../../shared/infrastructure/config/app-config';
import { Readiness } from '../../shared/infrastructure/http/readiness';
import { SQS_CLIENT } from '../../shared/infrastructure/infrastructure.module';
import { QueueDirectory } from '../../shared/infrastructure/messaging/sqs-client';
import { componentLogger } from '../../shared/infrastructure/observability/logger';
import { Metrics } from '../../shared/infrastructure/observability/metrics';
import { OutboxPublisher } from '../../shared/infrastructure/workers/outbox-publisher';
import {
  PENDING_REFERENCE_POLICY,
  ProcessWagerTransaction,
  WAGER_LOCK_TIMEOUT_MS,
  type PendingReferencePolicy,
} from './application/process-wager-transaction';
import { GetWagerTransaction } from './application/queries';
import { WageringController } from './http/wagering.controller';
import { PendingReferenceWorker } from './messaging/pending-reference-worker';
import { WagerSqsConsumer } from './messaging/wager-sqs-consumer';

/**
 * Starts the background workers of this instance and stops them on shutdown:
 * readiness flips to 503 first, then the consumer drains, then the workers stop.
 * The connection pool is closed afterwards (onApplicationShutdown).
 */
class WageringWorkers implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly logger = componentLogger('lifecycle');

  constructor(
    private readonly config: AppConfig,
    private readonly readiness: Readiness,
    private readonly consumer: WagerSqsConsumer,
    private readonly outboxPublisher: OutboxPublisher,
    private readonly pendingWorker: PendingReferenceWorker,
  ) {}

  onApplicationBootstrap(): void {
    if (this.config.SQS_CONSUMER_ENABLED) this.consumer.start();
    if (this.config.OUTBOX_PUBLISHER_ENABLED) this.outboxPublisher.start();
    if (this.config.PENDING_REFERENCE_WORKER_ENABLED) this.pendingWorker.start();
    this.logger.info('background workers started');
  }

  async beforeApplicationShutdown(signal?: string): Promise<void> {
    this.logger.info({ signal }, 'graceful shutdown started');
    this.readiness.stopAccepting();
    await this.consumer.stop();
    await Promise.all([this.outboxPublisher.stop(), this.pendingWorker.stop()]);
    this.logger.info('background workers stopped');
  }
}

@Module({
  controllers: [WageringController],
  providers: [
    {
      provide: PENDING_REFERENCE_POLICY,
      useFactory: (config: AppConfig): PendingReferencePolicy => ({
        maxAttempts: config.PENDING_REFERENCE_MAX_ATTEMPTS,
        ttlMs: config.PENDING_REFERENCE_TTL_MS,
        backoff: {
          baseMs: config.PENDING_REFERENCE_BACKOFF_BASE_MS,
          maxMs: config.PENDING_REFERENCE_BACKOFF_MAX_MS,
          jitterRatio: 0.1,
        },
      }),
      inject: [APP_CONFIG],
    },
    { provide: WAGER_LOCK_TIMEOUT_MS, useFactory: (config: AppConfig) => config.LOCK_TIMEOUT_MS, inject: [APP_CONFIG] },
    ProcessWagerTransaction,
    GetWagerTransaction,
    {
      provide: WagerSqsConsumer,
      useFactory: (
        config: AppConfig,
        sqs: SQSClient,
        queues: QueueDirectory,
        useCase: ProcessWagerTransaction,
        hasher: Hasher,
        metrics: Metrics,
      ) =>
        new WagerSqsConsumer(
          sqs,
          queues,
          useCase,
          hasher,
          metrics,
          {
            queueName: config.SQS_WAGER_QUEUE_NAME,
            dlqName: config.SQS_WAGER_DLQ_NAME,
            consumerName: config.SQS_CONSUMER_NAME,
            maxInFlight: config.SQS_MAX_IN_FLIGHT,
            waitTimeSeconds: config.SQS_WAIT_TIME_SECONDS,
            visibilityTimeoutSeconds: config.SQS_VISIBILITY_TIMEOUT_SECONDS,
            maxReceiveCount: config.SQS_MAX_RECEIVE_COUNT,
            maxRetryDelaySeconds: config.SQS_MAX_RETRY_DELAY_SECONDS,
            shutdownGraceMs: config.SHUTDOWN_GRACE_MS,
            crashAfterCommitBeforeAck: config.NODE_ENV === 'test' && config.FAIL_POINT === 'after_commit_before_ack',
          },
          componentLogger('sqs-consumer'),
        ),
      inject: [APP_CONFIG, SQS_CLIENT, QueueDirectory, ProcessWagerTransaction, HASHER, Metrics],
    },
    {
      provide: OutboxPublisher,
      useFactory: (
        config: AppConfig,
        uow: UnitOfWork,
        outbox: OutboxRepository,
        publisher: EventPublisher,
        clock: Clock,
        metrics: Metrics,
      ) =>
        new OutboxPublisher(
          uow,
          outbox,
          publisher,
          clock,
          metrics,
          {
            batchSize: config.OUTBOX_BATCH_SIZE,
            pollIntervalMs: config.OUTBOX_POLL_INTERVAL_MS,
            retry: { baseMs: config.OUTBOX_RETRY_BASE_MS, maxMs: config.OUTBOX_RETRY_MAX_MS, jitterRatio: 0.2 },
          },
          componentLogger('outbox-publisher'),
        ),
      inject: [APP_CONFIG, UNIT_OF_WORK, OUTBOX_REPOSITORY, EVENT_PUBLISHER, CLOCK, Metrics],
    },
    {
      provide: PendingReferenceWorker,
      useFactory: (config: AppConfig, useCase: ProcessWagerTransaction, metrics: Metrics) =>
        new PendingReferenceWorker(
          useCase,
          metrics,
          config.PENDING_REFERENCE_POLL_INTERVAL_MS,
          componentLogger('pending-reference-worker'),
        ),
      inject: [APP_CONFIG, ProcessWagerTransaction, Metrics],
    },
    {
      provide: WageringWorkers,
      useFactory: (
        config: AppConfig,
        readiness: Readiness,
        consumer: WagerSqsConsumer,
        publisher: OutboxPublisher,
        worker: PendingReferenceWorker,
      ) => new WageringWorkers(config, readiness, consumer, publisher, worker),
      inject: [APP_CONFIG, Readiness, WagerSqsConsumer, OutboxPublisher, PendingReferenceWorker],
    },
  ],
})
export class WageringModule {}
