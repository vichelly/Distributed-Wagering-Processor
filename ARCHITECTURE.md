# Architecture

Distributed Wagering Processor — decisions, trade-offs and limitations.

> One sentence: **PostgreSQL is the final guardian of every invariant**; code, broker and cache are optimisations.

## 1. Shape

```
             HTTP (Nest controllers)     SQS consumer (inbox)     Pending-reference worker
                       \                        |                        /
                        \_______________________|_______________________/
                                                |
                                  ProcessWagerTransaction (one use case)
                                                |
                         ONE SQL transaction: inbox → transaction (idempotent insert)
                         → wallet FOR NO KEY UPDATE → domain rules → wallet update
                         → ledger entry → final status → outbox events → COMMIT
                                                |
                                 Outbox publisher (SKIP LOCKED) → wallet-events.fifo
```

- **Modular monolith** (`wallet`, `wagering`, `shared`), one deployable, N replicas. Microservices would add
  distributed transactions between balance and ledger with no gain.
- **Hexagonal + tactical DDD.** `domain/` is pure TypeScript (no Nest, ORM, AWS, Bun); `application/` holds
  use cases and ports; adapters live in `infrastructure/`, `http/`, `messaging/`. Enforced by ESLint
  (`no-restricted-imports`) and `test/unit/architecture.test.ts`.
- **Aggregates with private constructors** and factories: `create`/`open` apply business rules;
  `rehydrate` rebuilds persisted state without re-validating transitions, so historical rows always load
  even if rules change later.
- **Wallet is the aggregate root** (transactional consistency boundary): `debit`/`credit` return the
  `WalletLedgerEntry`, so the balance cannot change without a ledger line. `version` starts at 1 (the
  opening credit is part of version 1) and increments only when the balance changes.
- **Use-case results are values** (`PROCESSED | REJECTED | PENDING_REFERENCE | IDEMPOTENCY_CONFLICT |
  DUPLICATE_EXTERNAL_TRANSACTION | WALLET_NOT_FOUND | DUPLICATE_MESSAGE`). Exceptions are reserved for
  transient infrastructure failures and programming errors, which makes HTTP mapping and SQS
  classification explicit and testable.

## 2. Money

`Money` holds **`bigint` minor units** + ISO-4217 currency. Contracts carry `{ "amount": "25.00", "currency":
"BRL" }`; the parser accepts only `^(0|[1-9]\d{0,14})\.\d{2}$` (exactly two decimals — the safest reading of
"fixed scale of 2"), rejecting numbers, `NaN`, `Infinity`, exponents, signs, spaces and padding.
PostgreSQL stores `NUMERIC(19,2)` + `CHAR(3)`; the `pg` driver returns NUMERIC as a string and it goes
straight back into `Money` — never through `number`.

- *Why not decimal.js?* The challenge fixes scale 2 and has no multiplication/division, so there is no
  rounding to decide; `bigint` is exact, native and fast.
- *Limitation:* currencies with another minor unit (JPY = 0, BHD = 3) would need a `currency → scale` table.
  The model is multi-currency (currency conflicts are tested), the scale is fixed.
- Lint forbids `parseFloat`, `Number()`, `toFixed()` and `Math.round` outside `money.ts`.

## 3. Persistence: MikroORM's role

MikroORM (preferred by the challenge) provides **connection-pool lifecycle and versioned, reversible
migrations** (`migrations/`, explicit SQL in `up()`/`down()`, tested `up → down → up`). Queries use the
`pg` pool MikroORM manages, with **server-side bind parameters**, through a small `Database` +
`PgUnitOfWork`:

- Every write path needs precise SQL that an Identity Map would hide: `INSERT … ON CONFLICT DO NOTHING
  RETURNING`, `SELECT … FOR NO KEY UPDATE`, `FOR UPDATE SKIP LOCKED`, keyset pagination, deferred
  constraint triggers. `em.execute()` in MikroORM 7 interpolates parameters client-side; for a financial
  system I preferred real bind parameters.
- Domain objects are mapped explicitly by repositories through `rehydrate` (option (a) of the guide: pure
  domain + explicit mappers), so the ORM never writes private fields.
- The current transaction's client travels in an `AsyncLocalStorage`; repositories join the unit of work
  implicitly, and there is no shared Identity Map to leak between concurrent requests.
- *Trade-off:* no automatic change tracking — each repository writes exactly what changed. Acceptable for
  five tables and it keeps the SQL reviewable.

## 4. Schema: invariants in the database (constraint 9)

| Guarantee | Mechanism |
|---|---|
| Balance never negative | `CHECK (balance >= 0)` on wallets; `CHECK (>= 0)` on ledger balances |
| One wallet per player + currency | `UNIQUE (player_id, currency)` → 409 |
| Persistent idempotency | `UNIQUE (idempotency_key)`; `UNIQUE (provider_id, external_transaction_id)` |
| Reversal at most once | partial unique index on `reference_transaction_id WHERE status='PROCESSED' AND kind IN (REFUND, ROLLBACK)` |
| One ledger line per transaction per wallet | `UNIQUE (transaction_id, wallet_id)` |
| Ledger chain without gaps or forks | `UNIQUE (wallet_id, wallet_version)` |
| Ledger arithmetic | `CHECK (balance_after = balance_before ± amount)` |
| Ledger append-only | trigger rejecting UPDATE/DELETE/TRUNCATE **and** `REVOKE UPDATE, DELETE, TRUNCATE` from the runtime role `wagering_app` |
| Balance == ledger at every COMMIT | `CONSTRAINT TRIGGER … DEFERRABLE INITIALLY DEFERRED`: wallet balance/version must equal `balance_after`/`wallet_version` of its latest entry |
| Status coherence | `failure_code` iff REJECTED/FAILED; `next_attempt_at` iff PENDING_REFERENCE; `processed_at` iff terminal; reference required for REFUND/ROLLBACK, forbidden for OPENING/BET/LOSS |

The application connects as `wagering_app` (no ownership, minimal grants); migrations run as the owner.

## 5. Concurrency

**Pessimistic row lock per wallet** in `READ COMMITTED`, with `version` as a second guard in the UPDATE
(`WHERE version = $expected`, must affect one row) and the CHECK as the last line of defence.

- The unit of concurrency is the wallet; the typical stress is a **hot wallet**. Optimistic locking would
  turn 50 parallel bets into up to 49 conflicts and retries; a row lock forms a short queue in PostgreSQL.
  Different wallets run in parallel — there is no global lock (constraint 6).
- **`FOR NO KEY UPDATE`, not `FOR UPDATE`.** Found by the concurrency suite: inserting the transaction row
  checks the wallet FK with `FOR KEY SHARE`; with `FOR UPDATE`, two concurrent operations on the same wallet
  each held KEY SHARE and waited for the other's FOR UPDATE — a deadlock (`40P01`). `FOR NO KEY UPDATE`
  still conflicts with itself (so balance changes stay serialized) but not with FK checks; the wallet key
  is never updated.
- `SET LOCAL lock_timeout = 2s`; lock timeouts, deadlocks and serialization failures are **transient**:
  HTTP 503 + `Retry-After`, SQS retry with backoff, metric `lock_conflicts_total{sqlstate}`.
- Each transaction locks a single wallet, so lock cycles cannot form. A future transfer between wallets
  would lock in a deterministic order (smaller id first).
- *SERIALIZABLE* would also work but makes every path retry on `40001`; *conditional atomic update*
  (`UPDATE … WHERE balance >= x`) would move business rules (reversals, references) into SQL.
- Pool: 10 connections × 3 replicas = 30 (PostgreSQL default max is 100).

## 6. Idempotency

The row in `wager_transactions` **is** the idempotency record: it stores the payload hash and the
original outcome, including `balance_after` (the balance observed when the operation was evaluated), so a
replay returns the original balance, not the current one.

1. `INSERT … ON CONFLICT DO NOTHING RETURNING id` (status PENDING).
2. Not inserted → read by key: same `payloadHash` → **replay** (same status code class as the first time,
   `idempotentReplay: true`); different hash → **409 `IDEMPOTENCY_KEY_PAYLOAD_MISMATCH`**; key unknown but
   `(providerId, externalTransactionId)` exists → **409 `DUPLICATE_EXTERNAL_TRANSACTION`**.
3. Two identical requests in the same millisecond: the second blocks on the unique index until the first
   commits, then `ON CONFLICT` returns nothing and it replays. No cache, no in-memory lock.

**payloadHash** = lowercase hex SHA-256 of the canonical JSON (keys sorted recursively, no whitespace,
UTF-8, absent fields omitted) of `providerId, externalTransactionId, playerId, walletId, roundId, gameId,
kind, money.amount, money.currency, referenceExternalTransactionId`. The header, `messageId`, `occurredAt`
and correlation ids are excluded. Values are never normalised silently (spaces are rejected instead).
HTTP and SQS share the same keys: an operation sent by HTTP and later by SQS is a replay.

*Why not Redis?* Redis and PostgreSQL do not share a transaction: the key could be stored and the
financial transaction fail, or the opposite — and constraint 2 forbids it.

## 7. Business rules and interpretations

| Operation | Effect | Ledger |
|---|---|---|
| BET | debit (`INSUFFICIENT_FUNDS` if it would go negative) | 1 DEBIT |
| WIN | credit; may reference a BET of the same round (validated if present) | 1 CREDIT |
| LOSS | none (balance, version, ledger untouched) | none |
| REFUND | credit; references a PROCESSED BET, same amount | 1 CREDIT |
| ROLLBACK | inverse of the reference (BET → credit, WIN/REFUND → debit), same amount | 1 inverted |

Reference validation order (first failure wins): missing or still pending → `PENDING_REFERENCE`;
rejected/failed → `REFERENCE_NOT_PROCESSED`; other player/wallet/currency/round → `REFERENCE_MISMATCH`;
kind not allowed → `REFERENCE_KIND_NOT_REVERSIBLE`; different amount → `REVERSAL_AMOUNT_MISMATCH`; already
reversed → `REFERENCE_ALREADY_REVERSED`; reversal without funds → `REVERSAL_INSUFFICIENT_FUNDS` (distinct
from `INSUFFICIENT_FUNDS`: an operations problem, not a player one). References are resolved **after**
the wallet lock, so a BET and its REFUND racing each other always see one another.

Documented interpretations:

- **A transaction is reversed at most once in total** (REFUND *or* ROLLBACK), stricter than "once per
  kind": otherwise a BET could be refunded and rolled back, crediting twice. Loosening it is a one-line
  index change. ROLLBACK of a REFUND is allowed; ROLLBACK of ROLLBACK/LOSS/OPENING is not.
- Amount must be > 0 for BET/WIN/REFUND/ROLLBACK (a zero entry would be a ledger line without movement);
  LOSS accepts `0.00`.
- Unknown `walletId` → 422 `WALLET_NOT_FOUND`, **not persisted** (the FK has nothing to point to); a resend
  is re-evaluated. Logged and counted.
- `OPENING` is internal (provider `internal`, key `opening:{walletId}`); the API and the queue reject it.

## 8. Out-of-order references

A transaction whose reference is missing (or still pending) is stored as `PENDING_REFERENCE` (202 +
`Location`, event `WagerTransactionPendingReference`). A worker in every replica claims due rows with
`FOR UPDATE SKIP LOCKED` and re-runs the **same use case**; backoff `min(2^attempts s, 5 min)` (+10%
jitter). Processing a BET/WIN/REFUND wakes its dependents (`next_attempt_at = now()`, also with SKIP LOCKED
so it never waits on a worker). **Limit: 10 attempts or 1 hour, whichever first** → `REJECTED
REFERENCE_NOT_FOUND` + event. Rationale: providers resend the original within seconds or minutes; a
reversal pending for an hour needs a human.

## 9. Messaging

**At-least-once + inbox + outbox = exactly-once effect** in the database.

Consumer (`wager-transactions.fifo`, `MessageGroupId = walletId`):

- inbox row `(consumerName, messageId)` inserted with `ON CONFLICT DO NOTHING` in the same transaction;
  a duplicate is acked without effect (`inbox_duplicates_total`). The inbox complements the idempotency
  key (two messageIds can carry the same operation).
- delete (**ack) only after COMMIT**.
- classification: business outcome → ack; transient (DB down, `40P01`, `55P03`, timeouts) → keep the
  message and `ChangeMessageVisibility(min(2^receiveCount s, 300 s))`; permanent (invalid JSON/contract,
  `OPENING`, domain errors) → send to the DLQ explicitly and delete. After `maxReceiveCount = 5` receives
  the consumer dead-letters explicitly too, mirroring the RedrivePolicy (see `docs/emulator-notes.md`).
- FIFO is an optimisation, not a guarantee: HTTP competes outside the queue and dedup lasts 5 minutes —
  the row lock and the unique keys are what keep the invariants (constraint 3).
- **SIGTERM**: readiness flips to 503, long polling is aborted, in-flight messages get up to
  `SHUTDOWN_GRACE_MS` (20 s) to finish, the rest are released with `ChangeMessageVisibility(0)`, the pool
  closes last. `stop_grace_period: 30s` in compose.
- Crash after COMMIT and before ACK: the message reappears after the visibility timeout, the inbox
  recognises it, the consumer acks (concurrency scenario 5, with a real `process.exit` via
  `FAIL_POINT=after_commit_before_ack`, test-only).

**Transactional outbox**: events are inserted in the same transaction as the financial change (nothing is
published before COMMIT — constraint 4). A publisher in every replica claims due rows with `FOR UPDATE
SKIP LOCKED` (batch 50, `ORDER BY seq`), sends them to `wallet-events.fifo` with `MessageGroupId =
walletId` and `MessageDeduplicationId = eventId`, and marks them published in the same transaction;
failures are rescheduled with exponential backoff + jitter. If a publisher dies holding a batch, its
transaction aborts and another replica publishes it. Republication is possible (published, then died
before COMMIT) — the `eventId` is stable, so consumers deduplicate.

**Per-wallet event order with several publishers.** FIFO only keeps the order in which messages are
*sent*, so the publishers must send a wallet's events in commit order:

- `outbox_messages.seq` (identity) is assigned at insert, while the wallet row is locked, so for one
  wallet `seq` order is commit order. `occurred_at` is not used for ordering: it comes from each
  instance's clock and is read before the lock is acquired.
- A claimed row is only published if no earlier unpublished row of the same wallet is outside the batch
  (held by another publisher, or waiting for a retry). Otherwise it is left for a later tick —
  head-of-line blocking per wallet, never across wallets.
- Each `SendMessageBatch` call carries at most one event per wallet, and a wallet's remaining events are
  not sent after one of its events fails, so a partial batch failure cannot reorder them.

Found by an end-to-end run against the 3 replicas (28/30 wallets received events out of order before
the fix); covered by `test/integration/outbox.test.ts` with three publishers and small batches.

- *Trade-off:* a wallet's events go out one SQS call at a time, so a single wallet is capped at roughly
  one event per round-trip (~200/s here). Across wallets the calls still carry 10 events. In the load
  test (30% of requests on a few hot wallets) the outbox lags during the burst and drains ~8 s after it.
  AWS documents that FIFO batches keep in-batch order, but not what happens to later same-group entries
  when one entry fails, so we do not put several events of one wallet in the same call.

- *Trade-off:* the publisher keeps its transaction open during the SQS call. Batches are small and the
  SDK has short timeouts; a lease column (`locked_until`) would avoid holding it.
- Events: `WagerTransactionProcessed` (including LOSS and OPENING), `WagerTransactionRejected`,
  `WalletBalanceChanged` (only when the balance changes), `WagerTransactionPendingReference`. Envelope:
  abstract `IntegrationEvent<T>` with `eventType`/`version` declared by each subclass; `data` carries
  `MoneyProps` strings. `aggregateId` is the **walletId** for all events: the wallet is the consistency
  boundary, so a consumer receives a wallet's events in order.

## 10. HTTP contract

| Situation | Status | Body |
|---|---|---|
| Processed (first time) / replay | 201 / 200 | `{ transactionId, status, balance, idempotentReplay }` |
| Business rejection (also on replay) | 422 | same shape + `failureCode` (the transaction exists and is queryable) |
| Waiting for reference | 202 + `Location` | same shape, `status: PENDING_REFERENCE` |
| Invalid payload / missing header | 400 | Problem Details `INVALID_PAYLOAD` + `violations` per field |
| Idempotency conflict / duplicate wallet | 409 | Problem Details |
| Unknown wallet on submission | 422 | Problem Details `WALLET_NOT_FOUND` |
| Not found (GET) | 404 | Problem Details |
| Transient failure | 503 + `Retry-After` | Problem Details `INFRA_UNAVAILABLE` |

Errors follow RFC 9457 (`type`, `title`, `status`, `detail`, `code`, `correlationId`). Validation is a
single strict zod schema shared by the HTTP body and the SQS `data` (unknown fields rejected, no implicit
conversion). OpenAPI at `/docs` documents money as strings. Ledger pagination is keyset on a `seq` identity
column; the cursor is `base64url({"seq":"…"})` — opaque and stable under concurrent inserts.

## 11. Observability

- **Logs**: pino JSON, one line; `correlationId` (from `X-Correlation-Id` or generated, echoed back, copied
  into events), `messageId`, `transactionId`, `walletId`, `providerId` through `AsyncLocalStorage`.
  Authorization/cookies redacted; request logs carry method, path and status only.
- **Metrics** (`/metrics`, Prometheus): `wager_transactions_total{kind,status,failure_code,source}`,
  `idempotent_replays_total`, `idempotency_conflicts_total`, `inbox_duplicates_total`, `sqs_retries_total`,
  `sqs_dlq_messages_total`, `lock_conflicts_total{sqlstate}`, `transient_failures_total`, `outbox_pending`,
  `outbox_lag_seconds`, `outbox_published_total`, `wager_processing_duration_seconds`,
  `reconciliation_mismatch_total`, plus process metrics. No high-cardinality labels.
- **Health**: `/health/live` never touches dependencies; `/health/ready` checks `SELECT 1` and
  `GetQueueAttributes` with 1 s timeouts and turns 503 during shutdown. The service starts even if
  PostgreSQL is down (it connects on first use) and reports not-ready until it is back.
- **Reconciliation**: `REPEATABLE READ READ ONLY` snapshot; compares the stored balance with the ledger sum
  and the last `balance_after`. Divergence is logged at error level, counted, and returned as
  `consistent: false` — never corrected automatically.

## 12. Authentication (not implemented — not scored)

Extension points exist: `NoopAuthGuard` on the API controllers and `ProviderIdentityPort`. Intended
design: **Keycloak** in compose, one confidential client per provider (client-credentials grant). The
guard validates the JWT (issuer, audience, signature via JWKS); `ProviderIdentityPort` returns the
`azp`/client id, and the use case rejects a payload whose `providerId` differs (403). Health and metrics
stay open; queue messages are an internal trusted channel but still go through the same domain
validation.

## 13. Testing

- **Unit** (no I/O): Money (incl. property-based with fast-check), Wallet, WagerTransaction transitions,
  reference policy, payload hash, contracts, SQS disposition, outbox backoff, architecture rules.
- **Integration** (real PostgreSQL + MiniStack; Testcontainers or the compose services): every constraint
  by plain SQL, migrations up/down/up, API contracts, idempotency, reversals, pending references,
  atomicity (injected failure after the ledger insert), lock timeout → 503, outbox takeover and concurrent
  publishers, inbox redelivery, retries and DLQ, shutdown, observability.
- **Concurrency** (real parallelism, OS processes): the 8 mandatory scenarios, plus a hot-wallet storm.
  Every test ends with `wallet.balance == balance rebuilt from the ledger`.
- Determinism: injected `Clock`/`IdGenerator`, `waitFor` instead of sleeps, CI runs the concurrency suite 3×.
- **Load**: `bun run test:load`, results in `docs/load-test.md`.

## 14. Scaling and what I would do with more time

- 10× volume: partition the ledger (by time or wallet hash); read replicas for GETs and reconciliation;
  more consumers (FIFO parallelises by group); larger outbox batches with a lease instead of holding the
  transaction; PgBouncer in transaction mode (works with `SET LOCAL`).
- Double-entry ledger (house account vs player wallets) so money can never appear from nowhere.
- Keycloak integration (section 12), OpenTelemetry tracing across HTTP → outbox → SQS.
- Per-currency scale table for JPY/BHD.
- An outbox consumer-side example that deduplicates by `eventId`.
