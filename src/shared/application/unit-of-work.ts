export type IsolationLevel = 'READ COMMITTED' | 'REPEATABLE READ' | 'SERIALIZABLE';

export interface UnitOfWorkOptions {
  readonly isolation?: IsolationLevel;
  readonly readOnly?: boolean;
  /** Maximum time to wait for a row lock before failing with a transient error. */
  readonly lockTimeoutMs?: number;
}

/**
 * Runs `work` inside a single SQL transaction. Repositories called within
 * `work` join that transaction implicitly. If `work` throws, everything is
 * rolled back; otherwise everything is committed together.
 */
export interface UnitOfWork {
  run<T>(work: () => Promise<T>, options?: UnitOfWorkOptions): Promise<T>;
}

export const UNIT_OF_WORK = Symbol('UnitOfWork');
