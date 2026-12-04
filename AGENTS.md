# AGENTS.md — Distributed Wagering Processor

Guide for humans and AI agents working in this repository. Read it before changing code.

## Commands

```bash
make deps                 # Postgres + MiniStack + queues (docker compose)
bun run migrate:up        # apply migrations (MIGRATION_DATABASE_URL or DATABASE_URL)
bun run dev               # run the service locally
bun run verify            # typecheck + lint + unit + integration — run before saying "done"
make test-concurrency     # the 8 mandatory concurrency scenarios
make up / make demo       # full stack with 3 replicas / the 100 → 2×80 scenario
```

Integration and concurrency suites use real PostgreSQL and SQS: either the compose
services (`TEST_POSTGRES_URL`, `TEST_SQS_ENDPOINT`, see the Makefile) or Testcontainers.

## Map

```
src/
  shared/domain/          Money, IntegrationEvent, Inbox/Outbox messages, ports (Clock, IdGenerator, Hasher)
  shared/application/     UnitOfWork port, messaging ports, contract validation, errors
  shared/infrastructure/  config, Postgres (Database, UnitOfWork, repositories), SQS, HTTP, observability, workers
  modules/wallet/         Wallet aggregate + ledger: domain, application (use cases), infrastructure, http
  modules/wagering/       WagerTransaction: domain, ProcessWagerTransaction, infrastructure, http, messaging
migrations/               explicit SQL, up and down; never edit an applied migration
test/unit|integration|concurrency|load
openspec/                 specs (source of truth for behaviour) and changes
```

## Inviolable constraints (from the challenge)

1. Never use `number`, `float` or `double` for money.
2. Never use an in-memory cache as the idempotency guarantee.
3. Never rely only on SQS FIFO for consistency.
4. Never publish events before the financial transaction commits.
5. Never overwrite or delete ledger entries.
6. Never use a global lock shared by all wallets.
7. Never implement balance as read → calculate → update without concurrency control.
8. The solution must be correct with multiple instances.
9. Uniqueness, immutability and non-negativity are enforced in the database schema, not only in code.

## Layer rules

- `domain/` imports nothing from `@nestjs/*`, `@mikro-orm/*`, `pg`, `@aws-sdk/*`, `bun`, `zod`, `pino`, `express`, nor from outer layers.
- `application/` talks to infrastructure only through ports (interfaces + DI tokens).
- Every write goes through a use case inside `UnitOfWork.run` — one SQL transaction.
- HTTP, the SQS consumer and the pending-reference worker all call `ProcessWagerTransaction`.
- Business outcomes are returned as values; exceptions are for infrastructure (transient) and programming errors.
- Money is `Money` (bigint minor units) in the domain, a decimal string in contracts and NUMERIC(19,2) in the database.
- ESLint and `test/unit/architecture.test.ts` enforce the above.

## Definition of done

- `bun run verify` is green and, for concurrency-relevant changes, `make test-concurrency` too.
- Every new behaviour has a scenario in `openspec/` and a test that ends with `assertLedgerConsistent`.
- New schema changes come as a new migration with a working `down()`.
- See `docs/conventions.md` for naming, errors, failure codes and logging.
