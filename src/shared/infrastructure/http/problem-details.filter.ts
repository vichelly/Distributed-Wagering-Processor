import { Catch, HttpException, HttpStatus, type ArgumentsHost, type ExceptionFilter } from '@nestjs/common';
import type { Request, Response } from 'express';
import { InvalidPayloadError, TransientInfrastructureError } from '../../application/errors';
import { componentLogger } from '../observability/logger';
import { isLockConflict, Metrics } from '../observability/metrics';
import { currentContext } from '../observability/request-context';
import { ApiErrorCode, ApiProblem, PROBLEM_CONTENT_TYPE, problemType, type ProblemDetails } from './problem';

const RETRY_AFTER_SECONDS = '1';

/**
 * Translates every error into an RFC 9457 Problem Details response with a stable
 * `code`, keeping the classes distinguishable by status: 400 invalid payload,
 * 404 not found, 409 conflict, 422 business rejection, 503 transient failure.
 */
@Catch()
export class ProblemDetailsFilter implements ExceptionFilter {
  private readonly logger = componentLogger('http');

  constructor(private readonly metrics: Metrics) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<Response>();
    const request = host.switchToHttp().getRequest<Request>();
    const correlationId = currentContext()?.correlationId ?? 'unknown';
    const { problem, headers } = this.toProblem(exception, correlationId);

    if (problem.status >= 500 && problem.code !== ApiErrorCode.InfraUnavailable) {
      this.logger.error({ err: exception, method: request.method, path: request.path }, 'unhandled error');
    }
    for (const [name, value] of Object.entries(headers)) {
      response.setHeader(name, value);
    }
    response.status(problem.status).type(PROBLEM_CONTENT_TYPE).send(JSON.stringify(problem));
  }

  private toProblem(exception: unknown, correlationId: string): { problem: ProblemDetails; headers: Record<string, string> } {
    const build = (status: number, code: string, title: string, detail: string, extra: Record<string, unknown> = {}) => ({
      type: problemType(code),
      title,
      status,
      detail,
      code,
      correlationId,
      ...extra,
    });

    if (exception instanceof ApiProblem) {
      return {
        problem: build(exception.status, exception.code, exception.title, exception.detail, exception.extensions),
        headers: exception.headers,
      };
    }
    if (exception instanceof InvalidPayloadError) {
      return {
        problem: build(HttpStatus.BAD_REQUEST, ApiErrorCode.InvalidPayload, 'Invalid payload', exception.message, {
          violations: exception.violations,
        }),
        headers: {},
      };
    }
    if (exception instanceof TransientInfrastructureError) {
      this.metrics.transientFailures.inc({ reason: exception.reason, source: 'http' });
      if (isLockConflict(exception.reason)) {
        this.metrics.lockConflicts.inc({ sqlstate: exception.reason });
      }
      this.logger.warn({ err: exception, reason: exception.reason }, 'transient infrastructure failure');
      return {
        problem: build(
          HttpStatus.SERVICE_UNAVAILABLE,
          ApiErrorCode.InfraUnavailable,
          'Service temporarily unavailable',
          'A dependency is temporarily unavailable; retry with backoff using the same Idempotency-Key.',
        ),
        headers: { 'Retry-After': RETRY_AFTER_SECONDS },
      };
    }
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const code =
        status === HttpStatus.NOT_FOUND
          ? ApiErrorCode.NotFound
          : status < 500
            ? ApiErrorCode.InvalidPayload
            : ApiErrorCode.InternalError;
      return { problem: build(status, code, HttpStatus[status] ?? 'Error', exception.message), headers: {} };
    }
    return {
      problem: build(HttpStatus.INTERNAL_SERVER_ERROR, ApiErrorCode.InternalError, 'Internal error', 'Unexpected error'),
      headers: {},
    };
  }
}
