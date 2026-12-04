import { z } from 'zod';

const bool = z
  .enum(['true', 'false', '1', '0'])
  .transform((value) => value === 'true' || value === '1');
const int = (fallback: number) => z.coerce.number().int().nonnegative().default(fallback);

/** Process configuration, validated once at startup; an invalid environment stops the process. */
const configSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: int(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  DATABASE_POOL_MAX: int(10),
  LOCK_TIMEOUT_MS: int(2000),
  STATEMENT_TIMEOUT_MS: int(10000),

  AWS_REGION: z.string().min(1).default('us-east-1'),
  SQS_ENDPOINT: z.url().optional(),
  SQS_WAGER_QUEUE_NAME: z.string().min(1).default('wager-transactions.fifo'),
  SQS_WAGER_DLQ_NAME: z.string().min(1).default('wager-transactions-dlq.fifo'),
  SQS_EVENTS_QUEUE_NAME: z.string().min(1).default('wallet-events.fifo'),
  SQS_CONSUMER_ENABLED: bool.default(true),
  SQS_CONSUMER_NAME: z.string().min(1).default('wager-transactions-consumer'),
  SQS_MAX_IN_FLIGHT: int(10),
  SQS_WAIT_TIME_SECONDS: int(20),
  SQS_VISIBILITY_TIMEOUT_SECONDS: int(30),
  SQS_MAX_RETRY_DELAY_SECONDS: int(300),
  /** Receives before dead-lettering; mirrors the RedrivePolicy maxReceiveCount of the queue. */
  SQS_MAX_RECEIVE_COUNT: int(5),

  OUTBOX_PUBLISHER_ENABLED: bool.default(true),
  OUTBOX_POLL_INTERVAL_MS: int(500),
  OUTBOX_BATCH_SIZE: int(50),
  OUTBOX_RETRY_BASE_MS: int(1000),
  OUTBOX_RETRY_MAX_MS: int(60000),

  PENDING_REFERENCE_WORKER_ENABLED: bool.default(true),
  PENDING_REFERENCE_POLL_INTERVAL_MS: int(1000),
  PENDING_REFERENCE_MAX_ATTEMPTS: int(10),
  PENDING_REFERENCE_TTL_MS: int(3_600_000),
  PENDING_REFERENCE_BACKOFF_BASE_MS: int(1000),
  PENDING_REFERENCE_BACKOFF_MAX_MS: int(300_000),

  SHUTDOWN_GRACE_MS: int(20000),
  /** Test-only crash injection, honoured only when NODE_ENV=test. */
  FAIL_POINT: z.enum(['after_commit_before_ack']).optional(),
});

export type AppConfig = z.infer<typeof configSchema>;

export const APP_CONFIG = Symbol('AppConfig');

export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const result = configSchema.safeParse(env);
  if (!result.success) {
    const details = result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('\n  ');
    throw new Error(`Invalid configuration:\n  ${details}`);
  }
  return result.data;
}
