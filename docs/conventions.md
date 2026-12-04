# Conventions

## Naming

- Use cases are verbs (`OpenWallet`, `ProcessWagerTransaction`, `ReconcileWallet`); queries start with `Get`.
- Ports are interfaces named by role (`WalletRepository`, `EventPublisher`) with a `Symbol` DI token in `UPPER_SNAKE_CASE`.
- Adapters are prefixed by technology (`PgWalletRepository`, `SqsEventPublisher`).
- Database: `snake_case`; constraints `pk_`, `uq_`, `ck_`, `ix_`, triggers `trg_`. Constraint names are part of the contract (error translation relies on them).

## Money

- Contracts: `{ "amount": "25.00", "currency": "BRL" }` — exactly two decimals, never a JSON number.
- Domain: `Money` (immutable, `bigint` minor units). Persistence: `NUMERIC(19,2)` + `CHAR(3)`, read back as strings.
- `parseFloat`, `Number()`, `toFixed()` and `Math.round` are forbidden by lint outside `money.ts`.

## Errors

| Layer | Mechanism |
|---|---|
| Domain rule violated during processing | returned as a `REJECTED` outcome with a `FailureCode` |
| Programming error (e.g. invalid state transition) | `DomainError` subclass, thrown |
| Invalid input contract | `InvalidPayloadError` with one violation per field → HTTP 400 / SQS DLQ |
| Retryable infrastructure failure | `TransientInfrastructureError(reason = SQLSTATE or cause)` → HTTP 503 + `Retry-After` / SQS retry |

HTTP error bodies follow RFC 9457 (`type`, `title`, `status`, `detail`, `code`, `correlationId`, `violations?`).
Business rejections (422) return the transaction result (`transactionId`, `status: REJECTED`, `balance`,
`failureCode`, `idempotentReplay`) because the transaction exists and can be queried.

## Failure codes

| Code | Meaning | Provider should |
|---|---|---|
| `INSUFFICIENT_FUNDS` | BET larger than the balance | give up |
| `REVERSAL_INSUFFICIENT_FUNDS` | reversal would make the balance negative | escalate to operations |
| `CURRENCY_MISMATCH` | operation currency ≠ wallet currency | fix the payload |
| `WALLET_NOT_FOUND` | wallet does not exist (not persisted) | fix the payload |
| `WALLET_PLAYER_MISMATCH` | wallet belongs to another player | fix the payload |
| `REFERENCE_NOT_FOUND` | reference never arrived (10 retries or 1 h) | resend the original, then the reversal |
| `REFERENCE_MISMATCH` | reference of another player/wallet/currency/round | fix the payload |
| `REFERENCE_KIND_NOT_REVERSIBLE` | kind cannot be referenced by this operation | fix the payload |
| `REVERSAL_AMOUNT_MISMATCH` | reversal amount ≠ reference amount | fix the payload |
| `REFERENCE_ALREADY_REVERSED` | reference already reversed (once in total) | give up — already done |
| `REFERENCE_NOT_PROCESSED` | reference was rejected/failed | give up |
| `IDEMPOTENCY_KEY_PAYLOAD_MISMATCH` (409) | key reused with another payload | use a new key |
| `DUPLICATE_EXTERNAL_TRANSACTION` (409) | provider operation sent under another key | do not resend |
| `INVALID_PAYLOAD` (400) | contract violation | fix the payload |
| `INFRA_UNAVAILABLE` (503) | transient failure | retry with backoff, same key |

## Logging

- JSON, one line, via `appLogger`/`componentLogger(component)`. Context (`correlationId`, `messageId`,
  `transactionId`, `walletId`, `providerId`) comes from `AsyncLocalStorage`; add fields with `enrichContext`.
- Log ids, kind, status and failure codes — never full payloads, credentials or headers.
- Metrics labels are low-cardinality only; never use wallet/transaction/player ids as labels.

## Tests

- Unit tests have no I/O. Integration and concurrency tests use real Postgres and SQS (never mocks).
- No fixed sleeps to wait for asynchronous work: use `waitFor(condition, timeout)`.
- Every scenario that touches a wallet ends with `assertLedgerConsistent(env, walletId)`.
