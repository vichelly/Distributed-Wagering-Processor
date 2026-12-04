import { AsyncLocalStorage } from 'node:async_hooks';

/** Diagnostic identifiers propagated through logs without passing them to every function. */
export interface RequestContext {
  correlationId: string;
  causationId?: string;
  messageId?: string;
  transactionId?: string;
  walletId?: string;
  providerId?: string;
}

const storage = new AsyncLocalStorage<RequestContext>();

export function runWithContext<T>(context: RequestContext, work: () => T): T {
  return storage.run(context, work);
}

export function currentContext(): RequestContext | undefined {
  return storage.getStore();
}

/** Adds identifiers to the current context (e.g. once the transaction id is known). */
export function enrichContext(fields: Partial<RequestContext>): void {
  const context = storage.getStore();
  if (context) {
    for (const [key, value] of Object.entries(fields)) {
      if (value !== undefined) {
        (context as unknown as Record<string, unknown>)[key] = value;
      }
    }
  }
}

const SAFE_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/** Accepts a caller-supplied correlation id only when it is short and safe to log. */
export function sanitizeCorrelationId(value: unknown): string | undefined {
  return typeof value === 'string' && SAFE_ID.test(value) ? value : undefined;
}
