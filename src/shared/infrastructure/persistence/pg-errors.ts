import { TransientInfrastructureError } from '../../application/errors';

interface PgErrorLike {
  code?: unknown;
  constraint?: unknown;
}

export const SQLSTATE = {
  uniqueViolation: '23505',
  foreignKeyViolation: '23503',
  checkViolation: '23514',
  serializationFailure: '40001',
  deadlockDetected: '40P01',
  lockNotAvailable: '55P03',
  queryCanceled: '57014',
  adminShutdown: '57P01',
  crashShutdown: '57P02',
  cannotConnectNow: '57P03',
  tooManyConnections: '53300',
} as const;

const TRANSIENT_SQLSTATES = new Set<string>([
  SQLSTATE.serializationFailure,
  SQLSTATE.deadlockDetected,
  SQLSTATE.lockNotAvailable,
  SQLSTATE.queryCanceled,
  SQLSTATE.adminShutdown,
  SQLSTATE.crashShutdown,
  SQLSTATE.cannotConnectNow,
  SQLSTATE.tooManyConnections,
]);

const TRANSIENT_NETWORK_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN']);

export function sqlStateOf(error: unknown): string | undefined {
  const code = (error as PgErrorLike | undefined)?.code;
  return typeof code === 'string' ? code : undefined;
}

export function constraintOf(error: unknown): string | undefined {
  const constraint = (error as PgErrorLike | undefined)?.constraint;
  return typeof constraint === 'string' ? constraint : undefined;
}

export function isUniqueViolation(error: unknown, constraint?: string): boolean {
  return sqlStateOf(error) === SQLSTATE.uniqueViolation && (constraint === undefined || constraintOf(error) === constraint);
}

function isConnectionFailure(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const code = sqlStateOf(error);
  if (code !== undefined && (code.startsWith('08') || TRANSIENT_NETWORK_CODES.has(code))) {
    return true;
  }
  return /Connection terminated|connection timeout|timeout exceeded when trying to connect|Client has encountered a connection error/i.test(
    error.message,
  );
}

/** Wraps retryable database failures in TransientInfrastructureError; returns other errors unchanged. */
export function classifyDatabaseError(error: unknown): unknown {
  if (error instanceof TransientInfrastructureError) {
    return error;
  }
  const code = sqlStateOf(error);
  if (code !== undefined && TRANSIENT_SQLSTATES.has(code)) {
    return new TransientInfrastructureError(`Database temporarily unavailable (${code})`, code, { cause: error });
  }
  if (isConnectionFailure(error)) {
    return new TransientInfrastructureError('Database unreachable', 'connection', { cause: error });
  }
  return error;
}
