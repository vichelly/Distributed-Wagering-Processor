/**
 * A failure of infrastructure that may succeed if retried (database down,
 * deadlock, lock timeout, serialization failure, broker throttling).
 * Adapters translate it to HTTP 503 + Retry-After, or to an SQS retry.
 */
export class TransientInfrastructureError extends Error {
  constructor(
    message: string,
    readonly reason: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'TransientInfrastructureError';
  }
}

/** A field-level validation problem in an input contract. */
export interface FieldViolation {
  readonly field: string;
  readonly message: string;
}

export class InvalidPayloadError extends Error {
  constructor(readonly violations: readonly FieldViolation[]) {
    super(`Invalid payload: ${violations.map((v) => `${v.field}: ${v.message}`).join('; ')}`);
    this.name = 'InvalidPayloadError';
  }
}
