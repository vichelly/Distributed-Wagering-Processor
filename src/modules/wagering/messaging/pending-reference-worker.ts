import { randomUUID } from 'node:crypto';
import type { Logger } from 'pino';
import type { Metrics } from '../../../shared/infrastructure/observability/metrics';
import { enrichContext, runWithContext } from '../../../shared/infrastructure/observability/request-context';
import { PollingLoop } from '../../../shared/infrastructure/workers/polling-loop';
import type { ProcessWagerTransaction } from '../application/process-wager-transaction';
import { isTransient, recordTransientFailure, recordWagerResult } from '../infrastructure/record-wager-metrics';

/**
 * Retries PENDING_REFERENCE transactions through the same use case as HTTP and
 * SQS. Runs in every instance; each claim uses FOR UPDATE SKIP LOCKED, so a
 * pending transaction is handled by at most one instance at a time.
 */
export class PendingReferenceWorker {
  private readonly loop: PollingLoop;

  constructor(
    private readonly useCase: ProcessWagerTransaction,
    private readonly metrics: Metrics,
    pollIntervalMs: number,
    private readonly logger: Logger,
  ) {
    this.loop = new PollingLoop('pending-reference-worker', () => this.resumeOne(), pollIntervalMs, logger);
  }

  start(): void {
    this.loop.start();
  }

  stop(): Promise<void> {
    return this.loop.stop();
  }

  /** Processes one due pending transaction; returns true when one was found (there may be more). */
  resumeOne(): Promise<boolean> {
    const correlationId = randomUUID();
    return runWithContext({ correlationId }, async () => {
      const started = performance.now();
      try {
        const result = await this.useCase.resumeNextPendingReference({ correlationId });
        if (!result) {
          return false;
        }
        if ('transaction' in result) {
          enrichContext({
            transactionId: result.transaction.id,
            walletId: result.transaction.walletId,
            providerId: result.transaction.providerId,
          });
          recordWagerResult(this.metrics, result, 'worker', result.transaction.kind, (performance.now() - started) / 1000);
          this.logger.info(
            {
              kind: result.transaction.kind,
              status: result.transaction.status,
              failureCode: result.transaction.failureCode,
              attempts: result.transaction.attempts,
            },
            'pending reference retried',
          );
        }
        return true;
      } catch (error) {
        if (isTransient(error)) {
          recordTransientFailure(this.metrics, error, 'worker');
        }
        throw error;
      }
    });
  }
}
