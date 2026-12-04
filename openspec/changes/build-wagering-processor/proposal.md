## Why

A Jungle Gaming pede um **Distributed Wagering Processor**: um serviço financeiro que processa operações de aposta (BET, WIN, LOSS, REFUND, ROLLBACK) vindas de múltiplos provedores, por HTTP e por SQS, com entrega *at-least-once*. O que se avalia é **correção financeira sob falha e concorrência**: o saldo nunca pode divergir do ledger, nem ficar negativo, nem ter débito/crédito duplicado — mesmo com mensagens duplicadas, fora de ordem, processos morrendo e 3+ instâncias disputando a mesma wallet. O repositório é greenfield (só o guia de preparação e `openspec/`), então esta mudança define o sistema inteiro.

## What Changes

- Novo serviço **NestJS + Bun + TypeScript estrito**, monolito modular (`wallet`, `wagering`, `shared`) com **arquitetura hexagonal + DDD tático**: domínio puro (sem Nest/ORM), portas na aplicação, adaptadores na infraestrutura.
- **`Money`** como Value Object exato (`bigint` em centavos, string decimal com 2 casas nos contratos, `NUMERIC(19,2)` no banco). Nenhum `number` para dinheiro em qualquer camada.
- **Wallet + ledger imutável**: abertura com transação interna `OPENING`, consulta, ledger paginado por cursor opaco, imutabilidade garantida por classe, trigger e privilégios do role.
- **Use case único `ProcessWagerTransaction`** reutilizado por HTTP, consumer SQS e worker de pendências; regras de BET/WIN/LOSS/REFUND/ROLLBACK, taxonomia de `failureCode`, mapeamento HTTP consistente (400/409/422/202/503).
- **Concorrência**: lock pessimista por linha (`SELECT … FOR UPDATE`) por wallet em `READ COMMITTED`, `version` como verificação extra e `CHECK (balance >= 0)` como última defesa. Nenhum lock global.
- **Idempotência persistente**: `UNIQUE (idempotency_key)` + `payload_hash` (SHA-256 de JSON canônico) com replay do resultado original e 409 em payload divergente.
- **Referências fora de ordem**: status `PENDING_REFERENCE` + worker com `SKIP LOCKED`, backoff exponencial e expiração (`REFERENCE_NOT_FOUND`).
- **SQS FIFO**: consumer com inbox persistente, ack só após commit, classificação negócio/transitório/permanente, DLQ via RedrivePolicy, graceful shutdown em SIGTERM.
- **Transactional Outbox**: eventos de integração gravados na mesma transação; publisher concorrente com `FOR UPDATE SKIP LOCKED`, retry com backoff e `eventId` como chave de deduplicação.
- **Reconciliação** saldo × ledger, sem correção automática.
- **Observabilidade**: logs JSON (pino) com contexto propagado, métricas Prometheus, `/health/live` e `/health/ready`.
- **Schema PostgreSQL com invariantes no banco** (restrição 9): UNIQUEs, CHECKs, índice único parcial de reversão, trigger de imutabilidade, constraint trigger diferida saldo = último `balance_after`. Migrations versionadas e reversíveis.
- **Harness e entrega**: Docker Compose (Postgres + emulador SQS trocável), `bun run verify`, lint de fronteiras de camada e de proibição de `number` monetário, testes de unidade/integração/concorrência com Postgres e SQS reais, README e ARCHITECTURE.md, `AGENTS.md`.
- Autenticação **não** implementada (não vale pontos): `AuthGuard` no-op + `ProviderIdentityPort` como ponto de extensão, desenho com Keycloak documentado.

## Capabilities

### New Capabilities
- `money`: Value Object monetário exato — parsing estrito, escala fixa de 2 casas, operações imutáveis, conflito de moeda, serialização.
- `wallet`: abertura de wallet (com `OPENING`), unicidade por player+moeda, invariantes de saldo/versão, consulta de wallet e ledger paginado, imutabilidade do ledger.
- `wager-processing`: submissão e consulta de transações de aposta, regras por kind, reversões, failure codes, concorrência por wallet e mapeamento HTTP.
- `idempotency`: idempotency key obrigatória e persistente, `payloadHash` canônico, replay com resultado original, conflito de payload.
- `pending-reference-resolution`: persistência de `PENDING_REFERENCE` e worker de reprocessamento com backoff e expiração.
- `sqs-ingestion`: consumo de `wager-transactions.fifo` com inbox, ack pós-commit, classificação de erros, DLQ e shutdown gracioso.
- `transactional-outbox`: eventos de integração versionados, gravação atômica na outbox e publicação concorrente segura.
- `reconciliation`: verificação saldo materializado × ledger com sinalização de divergência.
- `observability`: logs estruturados, métricas e health checks de liveness/readiness.

### Modified Capabilities
(nenhuma — não há specs existentes em `openspec/specs/`)

## Impact

- **Código**: todo o projeto é novo — `src/modules/{wallet,wagering}`, `src/shared`, `migrations/`, `test/{unit,integration,concurrency,load}`, `infra/sqs/`, `scripts/`.
- **APIs**: `POST /wallets`, `GET /wallets/:id`, `GET /wallets/:id/ledger`, `POST /wagering/transactions`, `GET /wagering/transactions/:id`, `GET /providers/:providerId/wagering/transactions/:externalId`, `POST /wallets/:id/reconciliation`, `GET /health/live`, `GET /health/ready`, `GET /metrics`, `GET /docs`.
- **Filas**: `wager-transactions.fifo`, `wager-transactions-dlq.fifo` (entrada) e `wallet-events.fifo` (saída da outbox).
- **Dependências**: `@nestjs/*`, `@mikro-orm/core` + `@mikro-orm/postgresql` + `@mikro-orm/migrations`, `@aws-sdk/client-sqs`, `nestjs-pino`/`pino`, `prom-client`, `@nestjs/terminus`, `@nestjs/swagger`, `class-validator` (sem conversão implícita), `testcontainers`, `fast-check` (opcional).
- **Infra local**: Docker Compose com `postgres:16`, emulador SQS MiniStack (imagem com tag fixa; a aplicação só conhece `SQS_ENDPOINT`), init de filas e app com 3 réplicas.
- **Pré-requisito de ambiente**: o `node` do Homebrew nesta máquina está quebrado (`libsimdjson.33.dylib` ausente); não afeta o projeto (que roda em Bun), mas afeta o CLI do OpenSpec — corrigir com `brew reinstall node` ou `brew upgrade node`.
