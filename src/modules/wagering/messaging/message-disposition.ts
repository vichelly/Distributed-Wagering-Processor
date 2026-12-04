import { InvalidPayloadError, TransientInfrastructureError } from '../../../shared/application/errors';
import { DomainError } from '../../../shared/domain/domain-error';
import type { ProcessWagerResult } from '../application/process-wager-transaction';

/**
 * What to do with a queue message after an attempt:
 * - ack: delete it (effect committed, business outcome, or duplicate);
 * - retry: keep it, make it visible again after `delaySeconds`;
 * - dead-letter: send it to the DLQ and delete it (it can never succeed).
 */
export type MessageDisposition =
  | { readonly action: 'ack'; readonly reason: string }
  | { readonly action: 'retry'; readonly reason: string; readonly delaySeconds: number }
  | { readonly action: 'dead-letter'; readonly reason: string };

export interface RetrySettings {
  /** Receives allowed before giving up (mirrors the queue RedrivePolicy maxReceiveCount). */
  readonly maxReceiveCount: number;
  readonly maxDelaySeconds: number;
}

/** Every use-case result is a business outcome: it was committed (or needs no effect), so the message is acked. */
export function dispositionForResult(result: ProcessWagerResult): MessageDisposition {
  return { action: 'ack', reason: result.outcome.toLowerCase() };
}

/**
 * Invalid contracts and domain-rule violations are permanent (dead-letter now).
 * Transient infrastructure errors and unexpected errors are retried with
 * exponential backoff (2^receiveCount s, capped) until maxReceiveCount, then
 * dead-lettered — the application does it explicitly so correctness does not
 * depend on the emulator honouring the RedrivePolicy.
 */
export function dispositionForError(error: unknown, receiveCount: number, settings: RetrySettings): MessageDisposition {
  if (error instanceof InvalidPayloadError || error instanceof SyntaxError) {
    return { action: 'dead-letter', reason: 'invalid_payload' };
  }
  if (error instanceof DomainError) {
    return { action: 'dead-letter', reason: 'domain_error' };
  }
  const reason = error instanceof TransientInfrastructureError ? error.reason : 'unexpected_error';
  if (receiveCount >= settings.maxReceiveCount) {
    return { action: 'dead-letter', reason: `retries_exhausted:${reason}` };
  }
  const delaySeconds = Math.min(2 ** Math.max(receiveCount, 1), settings.maxDelaySeconds);
  return { action: 'retry', reason, delaySeconds };
}
