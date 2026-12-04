# SQS emulator notes (MiniStack)

The service uses **MiniStack** (`ministackorg/ministack:1.5.46`, MIT, no account or token). It is in the
mandatory stack ("LocalStack or MiniStack"); `localstack/localstack` now requires `LOCALSTACK_AUTH_TOKEN`.
The application only knows `SQS_ENDPOINT` and queue names.

## Verified behaviour

`bun scripts/check-emulator.ts` (or `make check-emulator`) checks what the service relies on. Result on
2026-12-03 with MiniStack 1.5.46:

| Check | Result |
|---|---|
| FIFO deduplication (same `MessageDeduplicationId` twice → 1 message) | PASS |
| `ApproximateReceiveCount` increments on each receive | PASS |
| `ChangeMessageVisibility(0)` makes the message visible again immediately | PASS |
| `RedrivePolicy` moves the message to the DLQ after `maxReceiveCount` | PASS |

## Compensations in the application (defence in depth)

Correctness never depends on the broker: idempotency and the inbox live in PostgreSQL. Even so:

- permanent failures (invalid contract, domain errors) are sent to the DLQ **explicitly** by the consumer;
- transient failures are retried with `ChangeMessageVisibility` (2^receiveCount s, capped) and, after
  `SQS_MAX_RECEIVE_COUNT` receives, also dead-lettered explicitly — the same limit as the RedrivePolicy, so
  the outcome is identical whether or not the emulator honours the policy.
