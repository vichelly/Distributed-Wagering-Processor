import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { runWithContext, sanitizeCorrelationId } from '../observability/request-context';

export const CORRELATION_HEADER = 'X-Correlation-Id';

/**
 * Takes the correlation id from `X-Correlation-Id` (or generates one), echoes
 * it in the response and binds it to the async context of the request, so
 * logs and emitted events carry it.
 */
export function correlationMiddleware(request: Request, response: Response, next: NextFunction): void {
  const correlationId = sanitizeCorrelationId(request.header(CORRELATION_HEADER)) ?? randomUUID();
  response.setHeader(CORRELATION_HEADER, correlationId);
  runWithContext({ correlationId }, () => next());
}
