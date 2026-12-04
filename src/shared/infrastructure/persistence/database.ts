import { AsyncLocalStorage } from 'node:async_hooks';
import { Migrator } from '@mikro-orm/migrations';
import { MikroORM, defineConfig } from '@mikro-orm/postgresql';
import type { Pool, PoolClient, QueryResultRow } from 'pg';
import { migrations } from '../../../../migrations';
import { classifyDatabaseError } from './pg-errors';

export interface DatabaseOptions {
  readonly url: string;
  readonly poolMax: number;
  readonly statementTimeoutMs: number;
  readonly applicationName?: string;
}

/**
 * Owns the PostgreSQL connection pool.
 *
 * MikroORM manages the pool lifecycle and the versioned, reversible migrations.
 * Queries use the underlying `pg` pool directly with server-side parameter
 * binding ($1, $2…): every write path needs precise SQL (INSERT … ON CONFLICT,
 * SELECT … FOR UPDATE [SKIP LOCKED], keyset pagination) and repositories map
 * rows to domain objects explicitly through `rehydrate`.
 *
 * The current transaction's client travels in an AsyncLocalStorage, so
 * repositories join the unit of work without receiving it as a parameter.
 */
export class Database {
  private readonly transactionClient = new AsyncLocalStorage<PoolClient>();

  private poolPromise: Promise<Pool> | undefined;

  private constructor(readonly orm: MikroORM) {}

  static async connect(options: DatabaseOptions): Promise<Database> {
    const orm = await MikroORM.init(
      defineConfig({
        clientUrl: options.url,
        entities: [],
        discovery: { warnWhenNoEntities: false },
        extensions: [Migrator],
        migrations: { migrationsList: migrations, transactional: true, allOrNothing: true, snapshot: false, silent: true },
        pool: { min: 0, max: options.poolMax },
        driverOptions: {
          application_name: options.applicationName ?? 'wagering-processor',
          statement_timeout: options.statementTimeoutMs,
          connectionTimeoutMillis: 5000,
        },
        debug: false,
      }),
    );
    // No connection is opened here: the service starts (and reports not-ready) even while the
    // database is down, and connects on first use.
    return new Database(orm);
  }

  private pool(): Promise<Pool> {
    this.poolPromise ??= (this.orm.em.getConnection().getNativeClient() as Promise<Pool>).catch((error: unknown) => {
      this.poolPromise = undefined;
      throw classifyDatabaseError(error);
    });
    return this.poolPromise;
  }

  /** Runs `sql` in the current transaction when there is one, otherwise on a pooled connection. */
  async query<T extends QueryResultRow = QueryResultRow>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
    const client = this.transactionClient.getStore();
    try {
      const result = client
        ? await client.query<T>(sql, params as unknown[])
        : await (await this.pool()).query<T>(sql, params as unknown[]);
      return result.rows;
    } catch (error) {
      throw classifyDatabaseError(error);
    }
  }

  inTransaction(): boolean {
    return this.transactionClient.getStore() !== undefined;
  }

  /** Checks out one client, binds it to the async context and runs `work` with it. */
  async withClient<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    let client: PoolClient;
    try {
      client = await (await this.pool()).connect();
    } catch (error) {
      throw classifyDatabaseError(error);
    }
    let broken = false;
    try {
      return await this.transactionClient.run(client, () => work(client));
    } catch (error) {
      broken = classifyDatabaseError(error) !== error;
      throw error;
    } finally {
      client.release(broken);
    }
  }

  async ping(): Promise<void> {
    await this.query('SELECT 1');
  }

  getMigrator(): Migrator {
    return this.orm.migrator as Migrator;
  }

  async close(): Promise<void> {
    await this.orm.close(true);
  }
}
