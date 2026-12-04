import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from '@prometheus-io/client';

/**
 * Prometheus metrics. Labels are low-cardinality only (kind, status, failure
 * code, source, reason): wallet, transaction and player ids belong in logs.
 */
export class Metrics {
  readonly registry = new Registry();

  readonly wagerTransactions = new Counter({
    name: 'wager_transactions_total',
    help: 'Wager transactions by outcome',
    labelNames: ['kind', 'status', 'failure_code', 'source'] as const,
    registers: [this.registry],
  });

  readonly idempotentReplays = new Counter({
    name: 'idempotent_replays_total',
    help: 'Requests answered with the original result of an already-known idempotency key',
    labelNames: ['source'] as const,
    registers: [this.registry],
  });

  readonly idempotencyConflicts = new Counter({
    name: 'idempotency_conflicts_total',
    help: 'Idempotency key reused with a different payload, or provider operation reused with another key',
    labelNames: ['reason', 'source'] as const,
    registers: [this.registry],
  });

  readonly inboxDuplicates = new Counter({
    name: 'inbox_duplicates_total',
    help: 'Queue messages already present in the inbox (redeliveries)',
    registers: [this.registry],
  });

  readonly sqsRetries = new Counter({
    name: 'sqs_retries_total',
    help: 'Queue messages left for redelivery after a transient failure',
    labelNames: ['reason'] as const,
    registers: [this.registry],
  });

  readonly sqsDlqMessages = new Counter({
    name: 'sqs_dlq_messages_total',
    help: 'Queue messages sent to the dead-letter queue',
    labelNames: ['reason'] as const,
    registers: [this.registry],
  });

  readonly lockConflicts = new Counter({
    name: 'lock_conflicts_total',
    help: 'Lock timeouts, deadlocks and serialization failures',
    labelNames: ['sqlstate'] as const,
    registers: [this.registry],
  });

  readonly transientFailures = new Counter({
    name: 'transient_failures_total',
    help: 'Requests or messages failed by a transient infrastructure error',
    labelNames: ['reason', 'source'] as const,
    registers: [this.registry],
  });

  readonly outboxPending = new Gauge({
    name: 'outbox_pending',
    help: 'Outbox messages not yet published',
    registers: [this.registry],
  });

  readonly outboxLag = new Gauge({
    name: 'outbox_lag_seconds',
    help: 'Age of the oldest unpublished outbox message',
    registers: [this.registry],
  });

  readonly outboxPublished = new Counter({
    name: 'outbox_published_total',
    help: 'Outbox messages published',
    registers: [this.registry],
  });

  readonly outboxPublishFailures = new Counter({
    name: 'outbox_publish_failures_total',
    help: 'Outbox messages whose publication failed and was rescheduled',
    registers: [this.registry],
  });

  readonly processingDuration = new Histogram({
    name: 'wager_processing_duration_seconds',
    help: 'Time to process a wager operation, including the database transaction',
    labelNames: ['kind', 'source'] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
    registers: [this.registry],
  });

  readonly reconciliationMismatches = new Counter({
    name: 'reconciliation_mismatch_total',
    help: 'Reconciliations where the stored balance differs from the ledger',
    registers: [this.registry],
  });

  constructor() {
    collectDefaultMetrics({ register: this.registry });
  }
}

const LOCK_SQLSTATES = new Set(['40001', '40P01', '55P03']);

export function isLockConflict(reason: string): boolean {
  return LOCK_SQLSTATES.has(reason);
}
