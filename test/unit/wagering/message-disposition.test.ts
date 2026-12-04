import { describe, expect, test } from 'bun:test';
import { InvalidPayloadError, TransientInfrastructureError } from '../../../src/shared/application/errors';
import { InvalidTransactionStateError } from '../../../src/modules/wagering/domain/wager-transaction';
import { WagerTransactionStatus } from '../../../src/modules/wagering/domain/wager-transaction.types';
import {
  dispositionForError,
  dispositionForResult,
} from '../../../src/modules/wagering/messaging/message-disposition';

const settings = { maxReceiveCount: 5, maxDelaySeconds: 300 };

describe('message disposition', () => {
  test.each(['WALLET_NOT_FOUND', 'DUPLICATE_MESSAGE', 'IDEMPOTENCY_CONFLICT'] as const)(
    'business outcome %s is acked',
    (outcome) => {
      expect(dispositionForResult({ outcome } as never).action).toBe('ack');
    },
  );

  test('invalid payloads and JSON errors go to the DLQ immediately', () => {
    expect(dispositionForError(new InvalidPayloadError([]), 1, settings)).toEqual({
      action: 'dead-letter',
      reason: 'invalid_payload',
    });
    expect(dispositionForError(new SyntaxError('bad json'), 1, settings).action).toBe('dead-letter');
  });

  test('domain errors are permanent', () => {
    const error = new InvalidTransactionStateError('t', WagerTransactionStatus.Processed, WagerTransactionStatus.Rejected);
    expect(dispositionForError(error, 1, settings).action).toBe('dead-letter');
  });

  test('transient errors are retried with exponential backoff, capped', () => {
    const transient = new TransientInfrastructureError('db down', 'connection');
    expect(dispositionForError(transient, 1, settings)).toEqual({ action: 'retry', reason: 'connection', delaySeconds: 2 });
    expect(dispositionForError(transient, 3, settings)).toEqual({ action: 'retry', reason: 'connection', delaySeconds: 8 });
    expect(dispositionForError(transient, 4, { maxReceiveCount: 10, maxDelaySeconds: 10 })).toEqual({
      action: 'retry',
      reason: 'connection',
      delaySeconds: 10,
    });
  });

  test('after maxReceiveCount the message is dead-lettered', () => {
    const transient = new TransientInfrastructureError('lock', '55P03');
    expect(dispositionForError(transient, 5, settings)).toEqual({
      action: 'dead-letter',
      reason: 'retries_exhausted:55P03',
    });
    expect(dispositionForError(new Error('bug'), 5, settings).reason).toBe('retries_exhausted:unexpected_error');
  });
});
