import { CreateQueueCommand, GetQueueAttributesCommand, PurgeQueueCommand, type SQSClient } from '@aws-sdk/client-sqs';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Client } from 'pg';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { loadConfig, type AppConfig } from '../../src/shared/infrastructure/config/app-config';
import { createSqsClient } from '../../src/shared/infrastructure/messaging/sqs-client';
import { Database } from '../../src/shared/infrastructure/persistence/database';

/**
 * Real PostgreSQL and a real SQS emulator for integration and concurrency
 * tests — nothing is mocked.
 *
 * - With TEST_POSTGRES_URL (superuser URL to the `postgres` database) and
 *   TEST_SQS_ENDPOINT set (CI services, or `docker compose up -d postgres sqs`),
 *   those are used.
 * - Otherwise Testcontainers starts postgres:16 and MiniStack once per process.
 *
 * Every TestEnvironment gets its own database (migrated) and its own queues,
 * so test files are isolated from each other.
 */
// The SQS emulator accepts any credentials; set dummy ones so the SDK never probes real AWS providers.
process.env.AWS_ACCESS_KEY_ID ??= 'test';
process.env.AWS_SECRET_ACCESS_KEY ??= 'test';
process.env.AWS_REGION ??= 'us-east-1';

interface SharedInfra {
  readonly adminUrl: URL;
  readonly sqsEndpoint: string;
}

let shared: Promise<SharedInfra> | undefined;
const containers: StartedTestContainer[] = [];

async function startSharedInfra(): Promise<SharedInfra> {
  const adminUrl = process.env.TEST_POSTGRES_URL;
  const sqsEndpoint = process.env.TEST_SQS_ENDPOINT;
  if (adminUrl && sqsEndpoint) {
    return { adminUrl: new URL(adminUrl), sqsEndpoint };
  }
  const [postgres, ministack] = await Promise.all([
    new PostgreSqlContainer('postgres:16.16-alpine')
      .withDatabase('postgres')
      .withUsername('postgres')
      .withPassword('postgres')
      .withCommand(['postgres', '-c', 'max_connections=300', '-c', 'fsync=off'])
      .start(),
    new GenericContainer('ministackorg/ministack:1.5.46')
      .withExposedPorts(4566)
      .withWaitStrategy(Wait.forListeningPorts())
      .start(),
  ]);
  containers.push(postgres as StartedPostgreSqlContainer, ministack);
  return {
    adminUrl: new URL(postgres.getConnectionUri()),
    sqsEndpoint: `http://${ministack.getHost()}:${ministack.getMappedPort(4566)}`,
  };
}

export function sharedInfra(): Promise<SharedInfra> {
  shared ??= startSharedInfra();
  return shared;
}

export async function stopSharedInfra(): Promise<void> {
  await Promise.all(containers.splice(0).map((container) => container.stop()));
  shared = undefined;
}

function withDatabase(url: URL, database: string, user?: { name: string; password: string }): string {
  const copy = new URL(url.toString());
  copy.pathname = `/${database}`;
  if (user) {
    copy.username = user.name;
    copy.password = user.password;
  }
  return copy.toString();
}

async function admin<T>(url: string, work: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

export interface QueueNames {
  readonly wager: string;
  readonly dlq: string;
  readonly events: string;
}

export class TestEnvironment {
  private constructor(
    readonly name: string,
    readonly ownerUrl: string,
    readonly appUrl: string,
    readonly sqsEndpoint: string,
    readonly queues: QueueNames,
    readonly database: Database,
    readonly sqs: SQSClient,
    private readonly adminUrl: string,
  ) {}

  static async create(options: { maxReceiveCount?: number; visibilityTimeoutSeconds?: number } = {}): Promise<TestEnvironment> {
    const infra = await sharedInfra();
    const name = `t_${Bun.randomUUIDv7().replaceAll('-', '').slice(-16)}`;
    const adminUrl = withDatabase(infra.adminUrl, 'postgres');

    await admin(adminUrl, async (client) => {
      await client.query(`
        DO $$ BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'wagering_owner') THEN
            CREATE ROLE wagering_owner LOGIN PASSWORD 'wagering_owner' CREATEROLE;
          END IF;
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'wagering_app') THEN
            CREATE ROLE wagering_app LOGIN PASSWORD 'wagering_app';
          END IF;
        END $$;`);
      await client.query(`CREATE DATABASE ${name} OWNER wagering_owner`);
      await client.query(`GRANT CONNECT ON DATABASE ${name} TO wagering_app`);
    });

    const ownerUrl = withDatabase(infra.adminUrl, name, { name: 'wagering_owner', password: 'wagering_owner' });
    const appUrl = withDatabase(infra.adminUrl, name, { name: 'wagering_app', password: 'wagering_app' });

    const migrator = await Database.connect({ url: ownerUrl, poolMax: 1, statementTimeoutMs: 0 });
    await migrator.getMigrator().up();
    await migrator.close();

    const sqs = createSqsClient({ region: 'us-east-1', endpoint: infra.sqsEndpoint });
    const queues: QueueNames = {
      wager: `${name}-wager.fifo`,
      dlq: `${name}-dlq.fifo`,
      events: `${name}-events.fifo`,
    };
    await createQueues(sqs, queues, options.maxReceiveCount ?? 5, options.visibilityTimeoutSeconds ?? 5);

    const database = await Database.connect({ url: appUrl, poolMax: 20, statementTimeoutMs: 10_000 });
    return new TestEnvironment(name, ownerUrl, appUrl, infra.sqsEndpoint, queues, database, sqs, adminUrl);
  }

  /** Application configuration pointing at this environment. */
  config(overrides: Record<string, string> = {}): AppConfig {
    return loadConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: process.env.TEST_LOG_LEVEL ?? 'silent',
      DATABASE_URL: this.appUrl,
      DATABASE_POOL_MAX: '20',
      SQS_ENDPOINT: this.sqsEndpoint,
      AWS_REGION: 'us-east-1',
      SQS_WAGER_QUEUE_NAME: this.queues.wager,
      SQS_WAGER_DLQ_NAME: this.queues.dlq,
      SQS_EVENTS_QUEUE_NAME: this.queues.events,
      SQS_WAIT_TIME_SECONDS: '1',
      SQS_VISIBILITY_TIMEOUT_SECONDS: '5',
      OUTBOX_POLL_INTERVAL_MS: '100',
      PENDING_REFERENCE_POLL_INTERVAL_MS: '100',
      PENDING_REFERENCE_BACKOFF_BASE_MS: '100',
      PENDING_REFERENCE_BACKOFF_MAX_MS: '1000',
      SHUTDOWN_GRACE_MS: '5000',
      ...overrides,
    });
  }

  /** Environment variables to start the service as a separate process against this environment. */
  processEnv(overrides: Record<string, string> = {}): Record<string, string> {
    return {
      ...(process.env as Record<string, string>),
      NODE_ENV: 'test',
      LOG_LEVEL: process.env.TEST_LOG_LEVEL ?? 'silent',
      DATABASE_URL: this.appUrl,
      DATABASE_POOL_MAX: '10',
      SQS_ENDPOINT: this.sqsEndpoint,
      AWS_REGION: 'us-east-1',
      AWS_ACCESS_KEY_ID: 'test',
      AWS_SECRET_ACCESS_KEY: 'test',
      SQS_WAGER_QUEUE_NAME: this.queues.wager,
      SQS_WAGER_DLQ_NAME: this.queues.dlq,
      SQS_EVENTS_QUEUE_NAME: this.queues.events,
      SQS_WAIT_TIME_SECONDS: '1',
      SQS_VISIBILITY_TIMEOUT_SECONDS: '5',
      OUTBOX_POLL_INTERVAL_MS: '100',
      PENDING_REFERENCE_POLL_INTERVAL_MS: '100',
      PENDING_REFERENCE_BACKOFF_BASE_MS: '100',
      PENDING_REFERENCE_BACKOFF_MAX_MS: '1000',
      SHUTDOWN_GRACE_MS: '5000',
      ...overrides,
    };
  }

  /** Runs SQL as the schema owner (to inspect state or to bypass the application on purpose). */
  asOwner<T>(work: (client: Client) => Promise<T>): Promise<T> {
    return admin(this.ownerUrl, work);
  }

  async queueUrl(name: string): Promise<string> {
    const { GetQueueUrlCommand } = await import('@aws-sdk/client-sqs');
    const output = await this.sqs.send(new GetQueueUrlCommand({ QueueName: name }));
    return output.QueueUrl as string;
  }

  async purgeQueues(): Promise<void> {
    for (const name of Object.values(this.queues)) {
      await this.sqs.send(new PurgeQueueCommand({ QueueUrl: await this.queueUrl(name) })).catch(() => undefined);
    }
  }

  async dispose(): Promise<void> {
    await this.database.close();
    const { DeleteQueueCommand } = await import('@aws-sdk/client-sqs');
    for (const name of Object.values(this.queues)) {
      const url = await this.queueUrl(name).catch(() => undefined);
      if (url) {
        await this.sqs.send(new DeleteQueueCommand({ QueueUrl: url })).catch(() => undefined);
      }
    }
    this.sqs.destroy();
    await admin(this.adminUrl, (client) => client.query(`DROP DATABASE IF EXISTS ${this.name} WITH (FORCE)`)).catch(
      () => undefined,
    );
  }
}

async function createQueues(sqs: SQSClient, queues: QueueNames, maxReceiveCount: number, visibility: number) {
  const dlq = await sqs.send(
    new CreateQueueCommand({ QueueName: queues.dlq, Attributes: { FifoQueue: 'true', ContentBasedDeduplication: 'false' } }),
  );
  const dlqArn = await sqs.send(
    new GetQueueAttributesCommand({ QueueUrl: dlq.QueueUrl, AttributeNames: ['QueueArn'] }),
  );
  await sqs.send(
    new CreateQueueCommand({
      QueueName: queues.wager,
      Attributes: {
        FifoQueue: 'true',
        ContentBasedDeduplication: 'false',
        VisibilityTimeout: String(visibility),
        RedrivePolicy: JSON.stringify({
          deadLetterTargetArn: dlqArn.Attributes?.QueueArn,
          maxReceiveCount: String(maxReceiveCount),
        }),
      },
    }),
  );
  await sqs.send(
    new CreateQueueCommand({ QueueName: queues.events, Attributes: { FifoQueue: 'true', ContentBasedDeduplication: 'false' } }),
  );
}
