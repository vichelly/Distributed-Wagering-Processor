import { TransientInfrastructureError } from '../../../shared/application/errors';
import { isLockConflict, type Metrics } from '../../../shared/infrastructure/observability/metrics';
import type { ProcessWagerResult, WagerSource } from '../application/process-wager-transaction';

/** Records the outcome of one wager operation in the metrics, whatever channel it came from. */
export function recordWagerResult(
  metrics: Metrics,
  result: ProcessWagerResult,
  source: WagerSource,
  kind: string,
  seconds: number,
): void {
  metrics.processingDuration.observe({ kind, source }, seconds);
  switch (result.outcome) {
    case 'PROCESSED':
    case 'REJECTED':
    case 'PENDING_REFERENCE':
      if (result.replay) {
        metrics.idempotentReplays.inc({ source });
      } else {
        metrics.wagerTransactions.inc({
          kind,
          status: result.outcome,
          failure_code: result.transaction.failureCode ?? 'none',
          source,
        });
      }
      return;
    case 'IDEMPOTENCY_CONFLICT':
      metrics.idempotencyConflicts.inc({ reason: 'payload_mismatch', source });
      return;
    case 'DUPLICATE_EXTERNAL_TRANSACTION':
      metrics.idempotencyConflicts.inc({ reason: 'duplicate_external_transaction', source });
      return;
    case 'WALLET_NOT_FOUND':
      metrics.wagerTransactions.inc({ kind, status: 'REJECTED', failure_code: 'WALLET_NOT_FOUND', source });
      return;
    case 'DUPLICATE_MESSAGE':
      metrics.inboxDuplicates.inc();
      return;
  }
}

export function recordTransientFailure(metrics: Metrics, error: TransientInfrastructureError, source: WagerSource): void {
  metrics.transientFailures.inc({ reason: error.reason, source });
  if (isLockConflict(error.reason)) {
    metrics.lockConflicts.inc({ sqlstate: error.reason });
  }
}

export function isTransient(error: unknown): error is TransientInfrastructureError {
  return error instanceof TransientInfrastructureError;
}
