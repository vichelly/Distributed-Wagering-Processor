import type { FieldViolation } from '../../application/errors';

/** Stable error codes of the HTTP API (in addition to the transaction failure codes). */
export const ApiErrorCode = {
  InvalidPayload: 'INVALID_PAYLOAD',
  IdempotencyKeyPayloadMismatch: 'IDEMPOTENCY_KEY_PAYLOAD_MISMATCH',
  DuplicateExternalTransaction: 'DUPLICATE_EXTERNAL_TRANSACTION',
  WalletAlreadyExists: 'WALLET_ALREADY_EXISTS',
  WalletNotFound: 'WALLET_NOT_FOUND',
  NotFound: 'NOT_FOUND',
  InfraUnavailable: 'INFRA_UNAVAILABLE',
  InternalError: 'INTERNAL_ERROR',
} as const;

export const PROBLEM_CONTENT_TYPE = 'application/problem+json';

/** RFC 9457 Problem Details body, plus `code`, `correlationId` and optional extension members. */
export interface ProblemDetails {
  type: string;
  title: string;
  status: number;
  detail: string;
  code: string;
  correlationId: string;
  violations?: readonly FieldViolation[];
  [extension: string]: unknown;
}

/** Thrown by controllers to answer with a Problem Details body. */
export class ApiProblem extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly title: string,
    readonly detail: string,
    readonly extensions: Record<string, unknown> = {},
    readonly headers: Record<string, string> = {},
  ) {
    super(detail);
    this.name = 'ApiProblem';
  }
}

export function problemType(code: string): string {
  return `https://wagering-processor.local/problems/${code.toLowerCase().replaceAll('_', '-')}`;
}
