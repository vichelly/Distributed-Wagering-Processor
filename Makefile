.PHONY: up down deps migrate dev test test-integration test-concurrency verify demo logs check-emulator

# Test suites use the compose services when these are set (faster than Testcontainers).
TEST_ENV = TEST_POSTGRES_URL=postgres://wagering_owner:wagering_owner@localhost:5432/postgres TEST_SQS_ENDPOINT=http://localhost:4566

up:               ## Full stack: Postgres, MiniStack, migrations and 3 application replicas
	docker compose up -d --build

down:             ## Stop everything and drop volumes
	docker compose down -v

deps:             ## Only Postgres + MiniStack + queues (run the app with `make dev`)
	docker compose up -d postgres sqs sqs-init

migrate:
	bun run migrate:up

dev:
	bun run dev

test:             ## Unit tests (no I/O)
	bun run test

test-integration: ## Integration tests against real Postgres and MiniStack
	$(TEST_ENV) bun run test:integration

test-concurrency: ## The 8 mandatory concurrency scenarios (multi-process included)
	$(TEST_ENV) bun run test:concurrency

verify:           ## typecheck + lint + unit + integration
	$(TEST_ENV) bun run verify

demo:             ## 100.00 → 2 × 80.00 concurrently → reconciliation
	./scripts/demo.sh

check-emulator:   ## Verify the SQS behaviours the service relies on
	SQS_ENDPOINT=http://localhost:4566 bun scripts/check-emulator.ts

logs:
	docker compose logs -f app
