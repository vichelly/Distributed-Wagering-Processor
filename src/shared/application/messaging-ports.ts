import type { InboxMessage } from '../domain/inbox-message';
import type { OutboxMessage } from '../domain/outbox-message';

export interface OutboxRepository {
  enqueue(messages: readonly OutboxMessage[]): Promise<void>;
  /** Locks up to `limit` due messages with FOR UPDATE SKIP LOCKED (must run inside a unit of work). */
  claimDue(now: Date, limit: number): Promise<OutboxMessage[]>;
  markPublished(messages: readonly OutboxMessage[]): Promise<void>;
  reschedule(messages: readonly OutboxMessage[]): Promise<void>;
  stats(now: Date): Promise<{ pending: number; oldestPendingAgeSeconds: number }>;
}

export interface InboxRepository {
  /** Inserts the message; returns false when it was already received (duplicate). */
  tryReceive(message: InboxMessage): Promise<boolean>;
  markProcessed(message: InboxMessage): Promise<void>;
}

/** Publishes serialized integration events to the message broker. */
export interface EventPublisher {
  /** Returns the ids that were published successfully. */
  publish(messages: readonly OutboxMessage[]): Promise<{ published: string[]; failed: string[] }>;
}

export const OUTBOX_REPOSITORY = Symbol('OutboxRepository');
export const INBOX_REPOSITORY = Symbol('InboxRepository');
export const EVENT_PUBLISHER = Symbol('EventPublisher');
