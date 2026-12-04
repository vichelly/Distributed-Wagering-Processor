import type { UnitOfWork, UnitOfWorkOptions } from '../../application/unit-of-work';
import type { Database } from './database';
import { classifyDatabaseError } from './pg-errors';

/**
 * One SQL transaction per call. Nested calls join the outer transaction.
 * Defaults to READ COMMITTED: per-wallet consistency comes from row locks
 * (SELECT … FOR UPDATE), not from the isolation level.
 */
export class PgUnitOfWork implements UnitOfWork {
  constructor(private readonly database: Database) {}

  run<T>(work: () => Promise<T>, options: UnitOfWorkOptions = {}): Promise<T> {
    if (this.database.inTransaction()) {
      return work();
    }
    return this.database.withClient(async (client) => {
      const isolation = options.isolation ?? 'READ COMMITTED';
      const access = options.readOnly ? 'READ ONLY' : 'READ WRITE';
      try {
        await client.query(`BEGIN ISOLATION LEVEL ${isolation} ${access}`);
        if (options.lockTimeoutMs !== undefined) {
          // SET LOCAL does not accept bind parameters; the value is an integer from configuration.
          await client.query(`SET LOCAL lock_timeout = '${Math.trunc(options.lockTimeoutMs)}ms'`);
        }
        const result = await work();
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw classifyDatabaseError(error);
      }
    });
  }
}
