# Distributed Wagering Processor

[![ci](https://github.com/vichelly/Distributed-Wagering-Processor/actions/workflows/ci.yml/badge.svg)](https://github.com/vichelly/Distributed-Wagering-Processor/actions/workflows/ci.yml)

Financial service that processes wagering operations (BET, WIN, LOSS, REFUND, ROLLBACK) from multiple game
providers, over HTTP and SQS, and stays correct with duplicated, out-of-order and concurrent deliveries
across several instances. Jungle Gaming backend challenge.

**Stack:** Bun 1.4 · TypeScript (strict) · NestJS 12 · PostgreSQL 16 · MikroORM 7 (pool + migrations) ·
AWS SQS via MiniStack · Docker Compose.

Design decisions, trade-offs and limitations: **[ARCHITECTURE.md](ARCHITECTURE.md)**.
Specs (behaviour, as OpenSpec): [`openspec/`](openspec). Load test: [docs/load-test.md](docs/load-test.md).

## Prerequisites

| Tool | Version |
|---|---|
| Bun | 1.4.x (`curl -fsSL https://bun.sh/install \| bash`) |
| Docker + Compose v2 | Docker Desktop, OrbStack or Colima |
| make, curl, uuidgen | for the helper targets and the demo |

No cloud account or token is needed: SQS is emulated by MiniStack.

## Quick start

```bash
bun install
make up        # Postgres, MiniStack + queues, migrations, 3 application replicas (ports 3000-3002)
make demo      # 100.00 BRL wallet, two concurrent 80.00 BETs, replay, ledger, reconciliation
```

API docs (OpenAPI): <http://localhost:3000/docs>.

### Running the service locally (without the app containers)

```bash
make deps                  # Postgres + MiniStack + queues
cp .env.example .env
bun run migrate:up         # uses MIGRATION_DATABASE_URL (schema owner)
bun run dev                # http://localhost:3000, connects as the restricted role wagering_app
```

## Commands

| Command | What it does |
|---|---|
| `bun run dev` / `bun run start` | run the service (watch / plain) |
| `bun run migrate:up` / `bun run migrate:down [n\|all]` | apply / revert migrations |
| `bun run test` | unit tests (no I/O) |
| `make test-integration` | integration tests against real Postgres + MiniStack |
| `make test-concurrency` | the 8 mandatory concurrency scenarios (3 OS processes, crash, restart…) |
| `make verify` | typecheck + lint + unit + integration — the definition of done |
| `bun run test:load` | load test against the running replicas |
| `make check-emulator` | verifies RedrivePolicy, visibility, receive count and FIFO dedup on MiniStack |
| `bun scripts/send-message.ts --wallet <id> --player <id> --kind BET --amount 10.00` | publish to the wager queue |
| `bun scripts/inspect-dlq.ts` | list dead-lettered messages |

Integration/concurrency suites use the compose services when `TEST_POSTGRES_URL` and `TEST_SQS_ENDPOINT`
are set (the Makefile does it after `make deps`); otherwise they start their own containers with
Testcontainers. Each test file gets its own database and queues.

## API

| Method | Path | |
|---|---|---|
| POST | `/wallets` | `{ playerId, initialBalance: { amount, currency } }` → 201 / 409 |
| GET | `/wallets/:walletId` | balance and version |
| GET | `/wallets/:walletId/ledger?cursor=&limit=` | newest first, opaque stable cursor, limit ≤ 200 |
| POST | `/wallets/:walletId/reconciliation` | stored vs ledger balance, `consistent` |
| POST | `/wagering/transactions` | header `Idempotency-Key` (required) |
| GET | `/wagering/transactions/:transactionId` | |
| GET | `/providers/:providerId/wagering/transactions/:externalTransactionId` | |
| GET | `/health/live`, `/health/ready`, `/metrics` | open endpoints |

Money is always `{ "amount": "25.00", "currency": "BRL" }` — a decimal string with exactly two places.

Status codes: 201 processed · 200 replay · 202 waiting for reference · 400 invalid payload · 409
idempotency conflict / duplicate wallet · 422 business rejection (`failureCode`) · 404 not found · 503
transient failure (`Retry-After`). Failure codes are listed in [docs/conventions.md](docs/conventions.md).

SQS message (`wager-transactions.fifo`, `MessageGroupId` = walletId):

```json
{ "messageId": "msg-123", "type": "WagerTransactionRequested", "occurredAt": "2026-07-29T15:00:00.000Z",
  "data": { "providerId": "provider-a", "externalTransactionId": "transaction-123",
            "idempotencyKey": "provider-a:transaction-123", "playerId": "…", "walletId": "…",
            "roundId": "round-987", "gameId": "fortune-chimp", "kind": "BET",
            "money": { "amount": "25.00", "currency": "BRL" } } }
```

Events are published to `wallet-events.fifo`.

## Configuration

All variables are validated at startup (`src/shared/infrastructure/config/app-config.ts`); see
[.env.example](.env.example). Main ones:

| Variable | Default | |
|---|---|---|
| `DATABASE_URL` | — | runtime role (`wagering_app`, no UPDATE/DELETE on the ledger) |
| `MIGRATION_DATABASE_URL` | `DATABASE_URL` | schema owner, used by `migrate:*` |
| `DATABASE_POOL_MAX` | 10 | per instance |
| `LOCK_TIMEOUT_MS` | 2000 | wallet row-lock wait before a retryable 503 |
| `SQS_ENDPOINT` | — | MiniStack endpoint (`http://localhost:4566`) |
| `SQS_MAX_RECEIVE_COUNT` | 5 | receives before dead-lettering (mirrors RedrivePolicy) |
| `PENDING_REFERENCE_MAX_ATTEMPTS` / `_TTL_MS` | 10 / 3600000 | pending-reference expiry |
| `SHUTDOWN_GRACE_MS` | 20000 | time for in-flight messages on SIGTERM |
| `*_ENABLED` | true | toggles for the consumer, outbox publisher and pending worker |

## Known limitations

- Authentication is not implemented (extension point + Keycloak design in ARCHITECTURE.md §12).
- Fixed money scale of 2 (multi-currency model, single scale).
- `WALLET_NOT_FOUND` submissions are not persisted (no wallet to reference).
- The outbox publisher holds its transaction during the SQS call (small batches; lease is the next step).
- Numbers in `docs/load-test.md` come from a laptop with an emulator.

## Repository layout

```
src/modules/{wallet,wagering}/{domain,application,infrastructure,http,messaging}
src/shared/{domain,application,infrastructure}
migrations/            explicit SQL, reversible
test/{unit,integration,concurrency,load,support}
infra/                 postgres roles, SQS queue creation
scripts/               demo, send-message, inspect-dlq, check-emulator
openspec/              specs and changes (spec-driven development)
```

AI usage: the work followed spec-driven development with OpenSpec (`openspec/`) and a harness of
deterministic sensors (strict typecheck, lint rules for money and layers, architecture test, real
integration and concurrency suites); every change was reviewed against the specs.
