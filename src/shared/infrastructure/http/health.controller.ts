import { Controller, Get, HttpStatus, Inject, Res } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import type { Response } from 'express';
import { APP_CONFIG, type AppConfig } from '../config/app-config';
import { QueueDirectory } from '../messaging/sqs-client';
import { Metrics } from '../observability/metrics';
import { Database } from '../persistence/database';
import { Readiness } from './readiness';

const PROBE_TIMEOUT_MS = 1000;

async function probe(check: () => Promise<void>): Promise<'up' | 'down'> {
  try {
    await Promise.race([
      check(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), PROBE_TIMEOUT_MS)),
    ]);
    return 'up';
  } catch {
    return 'down';
  }
}

@ApiExcludeController()
@Controller()
export class HealthController {
  constructor(
    private readonly database: Database,
    private readonly queues: QueueDirectory,
    private readonly readiness: Readiness,
    private readonly metrics: Metrics,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** Liveness: the process answers. Never depends on external systems. */
  @Get('health/live')
  live(): { status: 'ok' } {
    return { status: 'ok' };
  }

  /** Readiness: PostgreSQL and SQS reachable, and the instance is not shutting down. */
  @Get('health/ready')
  async ready(@Res({ passthrough: true }) response: Response): Promise<Record<string, unknown>> {
    const [database, sqs] = await Promise.all([
      probe(() => this.database.ping()),
      probe(() => this.queues.ping(this.config.SQS_WAGER_QUEUE_NAME, PROBE_TIMEOUT_MS)),
    ]);
    const accepting = this.readiness.isAccepting();
    const ok = accepting && database === 'up' && sqs === 'up';
    response.status(ok ? HttpStatus.OK : HttpStatus.SERVICE_UNAVAILABLE);
    return { status: ok ? 'ok' : 'unavailable', checks: { database, sqs, shuttingDown: !accepting } };
  }

  @Get('metrics')
  async metricsEndpoint(@Res() response: Response): Promise<void> {
    response.setHeader('Content-Type', this.metrics.registry.contentType);
    response.send(await this.metrics.registry.metrics());
  }
}
