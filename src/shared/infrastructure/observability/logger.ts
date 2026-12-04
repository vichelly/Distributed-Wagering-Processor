import pino, { type Logger } from 'pino';
import { currentContext } from './request-context';

/**
 * Single JSON logger for the process. Every line carries the identifiers of the
 * current request/message (correlationId, messageId, transactionId, walletId,
 * providerId). Credentials are redacted; full financial payloads are never
 * logged — only ids, kind, status and failure codes.
 */
export const appLogger: Logger = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  base: { service: 'wagering-processor' },
  timestamp: pino.stdTimeFunctions.isoTime,
  messageKey: 'message',
  formatters: {
    level: (label) => ({ level: label }),
  },
  mixin: () => ({ ...currentContext() }),
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'req.headers["x-api-key"]',
      'res.headers["set-cookie"]',
      'headers.authorization',
      'authorization',
      'password',
      'token',
    ],
    censor: '[REDACTED]',
  },
});

export function componentLogger(component: string): Logger {
  return appLogger.child({ component });
}
