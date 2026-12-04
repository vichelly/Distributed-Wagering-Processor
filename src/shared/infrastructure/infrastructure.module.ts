import type { SQSClient } from '@aws-sdk/client-sqs';
import { Global, Module, type DynamicModule, type OnApplicationShutdown } from '@nestjs/common';
import { INBOX_REPOSITORY, OUTBOX_REPOSITORY, EVENT_PUBLISHER } from '../application/messaging-ports';
import { UNIT_OF_WORK } from '../application/unit-of-work';
import { CLOCK, HASHER, ID_GENERATOR, type Clock, type Hasher, type IdGenerator } from '../domain/ports';
import { APP_CONFIG, type AppConfig } from './config/app-config';
import { AnonymousProviderIdentity, NoopAuthGuard, PROVIDER_IDENTITY } from './http/auth';
import { Readiness } from './http/readiness';
import { QueueDirectory, createSqsClient } from './messaging/sqs-client';
import { SqsEventPublisher } from './messaging/sqs-event-publisher';
import { Metrics } from './observability/metrics';
import { Database } from './persistence/database';
import { PgInboxRepository, PgOutboxRepository } from './persistence/pg-messaging-repositories';
import { PgUnitOfWork } from './persistence/pg-unit-of-work';

export const SQS_CLIENT = Symbol('SQSClient');

const systemClock: Clock = { now: () => new Date() };
const uuidV7Generator: IdGenerator = { next: () => Bun.randomUUIDv7() };
const sha256Hasher: Hasher = {
  sha256Hex: (input) => new Bun.CryptoHasher('sha256').update(input).digest('hex'),
};

/** Closes the connection pool last, after workers and consumers have stopped. */
class DatabaseLifecycle implements OnApplicationShutdown {
  constructor(private readonly database: Database) {}

  async onApplicationShutdown(): Promise<void> {
    await this.database.close();
  }
}

@Global()
@Module({})
export class InfrastructureModule {
  static register(config: AppConfig, overrides: { database?: Database } = {}): DynamicModule {
    return {
      module: InfrastructureModule,
      providers: [
        { provide: APP_CONFIG, useValue: config },
        { provide: CLOCK, useValue: systemClock },
        { provide: ID_GENERATOR, useValue: uuidV7Generator },
        { provide: HASHER, useValue: sha256Hasher },
        Metrics,
        Readiness,
        NoopAuthGuard,
        { provide: PROVIDER_IDENTITY, useClass: AnonymousProviderIdentity },
        {
          provide: Database,
          useFactory: () =>
            overrides.database ??
            Database.connect({
              url: config.DATABASE_URL,
              poolMax: config.DATABASE_POOL_MAX,
              statementTimeoutMs: config.STATEMENT_TIMEOUT_MS,
            }),
        },
        { provide: DatabaseLifecycle, useFactory: (db: Database) => new DatabaseLifecycle(db), inject: [Database] },
        { provide: UNIT_OF_WORK, useFactory: (db: Database) => new PgUnitOfWork(db), inject: [Database] },
        { provide: OUTBOX_REPOSITORY, useFactory: (db: Database) => new PgOutboxRepository(db), inject: [Database] },
        { provide: INBOX_REPOSITORY, useFactory: (db: Database) => new PgInboxRepository(db), inject: [Database] },
        {
          provide: SQS_CLIENT,
          useFactory: () => createSqsClient({ region: config.AWS_REGION, endpoint: config.SQS_ENDPOINT }),
        },
        { provide: QueueDirectory, useFactory: (sqs: SQSClient) => new QueueDirectory(sqs), inject: [SQS_CLIENT] },
        {
          provide: EVENT_PUBLISHER,
          useFactory: (sqs: SQSClient, queues: QueueDirectory) =>
            new SqsEventPublisher(sqs, queues, config.SQS_EVENTS_QUEUE_NAME),
          inject: [SQS_CLIENT, QueueDirectory],
        },
      ],
      exports: [
        APP_CONFIG,
        CLOCK,
        ID_GENERATOR,
        HASHER,
        Metrics,
        Readiness,
        NoopAuthGuard,
        PROVIDER_IDENTITY,
        Database,
        UNIT_OF_WORK,
        OUTBOX_REPOSITORY,
        INBOX_REPOSITORY,
        SQS_CLIENT,
        QueueDirectory,
        EVENT_PUBLISHER,
      ],
    };
  }
}
