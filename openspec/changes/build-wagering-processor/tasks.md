## 1. Bootstrap e harness

- [x] 1.1 `git init`, `.gitignore`, `package.json` (Bun 1.x) com scripts `dev`, `start`, `migrate:up`, `migrate:down`, `test`, `test:integration`, `test:concurrency`, `test:load`, `lint`, `typecheck`, `verify`; verificar com `bun install` sem erros
- [x] 1.2 `tsconfig.json` estrito (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitOverride`, `experimentalDecorators`, `emitDecoratorMetadata`); verificar com `bun run typecheck`
- [x] 1.3 Esqueleto NestJS (`main.ts`, `AppModule`, módulos `wallet`, `wagering`, `shared`) com um provider injetado por construtor; verificar que `bun run dev` sobe e a injeção funciona no Bun (fallback `@Inject(TOKEN)` se não funcionar)
- [x] 1.4 Config tipada e validada (`DATABASE_URL`, `SQS_ENDPOINT`, filas, pool, timeouts, limites de pendência, `SHUTDOWN_GRACE_MS`) + `.env.example`; verificar que o app falha ao subir com env inválida
- [x] 1.5 `docker-compose.yml` (postgres:16 com init de roles `wagering_owner`/`wagering_app`, MiniStack com tag fixa, `sqs-init`, `app` com 3 réplicas e `stop_grace_period: 30s`) e `infra/sqs/create-queues.sh` (DLQ, `wager-transactions.fifo` com RedrivePolicy `maxReceiveCount=5`, `wallet-events.fifo`); verificar com `docker compose up -d` e `aws sqs list-queues`
- [x] 1.6 Validar no MiniStack RedrivePolicy, `ChangeMessageVisibility`, `ApproximateReceiveCount` e deduplicação FIFO com um script manual; registrar o resultado e as compensações necessárias na aplicação em `docs/emulator-notes.md`
- [x] 1.7 ESLint (ou Biome+regras) com `no-restricted-syntax`/`no-restricted-globals` proibindo `parseFloat`, `Number(`, `toFixed`, `Math.round` fora de `shared/domain/money` e `no-restricted-imports` impedindo `domain/` de importar `@nestjs/*`, `@mikro-orm/*`, `@aws-sdk/*`, `bun`; verificar com um arquivo de exemplo que o lint falha
- [x] 1.8 Teste de arquitetura (`test/unit/architecture.test.ts`) que varre imports de `**/domain/**` e falha com framework; verificar com `bun test`
- [x] 1.9 `AGENTS.md` (comandos, mapa de pastas, 9 restrições invioláveis, regras de camada, definição de pronto), `CLAUDE.md` com `@AGENTS.md`, `docs/conventions.md` (nomes, erros, failure codes, logs); verificar presença e links
- [x] 1.10 `bun run verify` = typecheck + lint + unit + integração; lefthook pre-commit com typecheck + lint; verificar rodando `bun run verify` verde no esqueleto

## 2. Kernel compartilhado (domínio)

- [x] 2.1 Escrever primeiro os testes de `Money` cobrindo todos os cenários da spec `money` (formato, inválidos, aritmética exata, valores grandes, imutabilidade, conflito de moeda, `toJSON`) e ver falharem
- [x] 2.2 Implementar `Money` (`bigint` em centavos, construtor privado, `from`, `zero`, `fromMinor`, `add`, `subtract`, `negate`, comparações, `toJSON`, `toString`) e `CurrencyMismatchError`/`InvalidMoneyError`; verificar testes de 2.1 verdes
- [x] 2.3 Teste de propriedade com `fast-check` (`a.add(b).subtract(b).equals(a)`, comutatividade, serialização ida e volta); verificar verde
- [x] 2.4 Portas `Clock`, `IdGenerator` (UUID v7), `Hasher`, `UnitOfWork`, `EventPublisher`; implementações de teste (`FixedClock`, `SequentialIdGenerator`); verificar com teste unitário de ordenação do UUID v7
- [x] 2.5 `IntegrationEvent<T>` abstrata com `toJSON()` e `DomainError` base; verificar teste que garante `occurredAt` ISO-8601 e `data` sem instâncias de `Money`
- [x] 2.6 `canonicalJson` + `PayloadHash` (função pura sobre os 10 campos de negócio); verificar testes da spec `idempotency` (ordem irrelevante, metadados fora, campo diferente muda o hash) e um vetor fixo documentado

## 3. Schema e migrations

- [x] 3.1 Configurar MikroORM (Postgres, migrator com SQL explícito e lista explícita de migrations, `pg` retornando NUMERIC como string, pool configurável) e o mapeamento NUMERIC string ↔ `Money` nos repositórios (D3 revisado); verificar com teste de ida e volta `"123456789012.34"`
- [x] 3.2 Migration de roles/grants e tabela `wallets` com `CHECK (balance >= 0)`, `CHECK (version >= 1)`, `CHECK` de moeda e `uq_wallet_player_currency`; verificar `up`/`down`
- [x] 3.3 Migration `wager_transactions` com `uq_tx_idempotency`, `uq_tx_provider_external`, `ck_tx_reference` (D6), `ck_tx_failure_code`, CHECKs de kind/status/amount, `uq_tx_single_reversal`, `ix_tx_pending_reference`, `ix_tx_reference_lookup`; verificar `up`/`down`
- [x] 3.4 Migration `wallet_ledger_entries` com `seq` identity, `uq_ledger_tx_wallet`, `uq_ledger_wallet_version`, `ck_ledger_arithmetic`, CHECKs de não-negatividade, triggers de imutabilidade (UPDATE/DELETE/TRUNCATE), `REVOKE` para `wagering_app` e índice `(wallet_id, seq DESC)`; verificar `up`/`down`
- [x] 3.5 Migration da constraint trigger `DEFERRABLE INITIALLY DEFERRED` saldo/versão da wallet = último lançamento; verificar `up`/`down`
- [x] 3.6 Migration `inbox_messages` (PK `(consumer_name, message_id)`) e `outbox_messages` com `ix_outbox_due`; verificar `up`/`down`
- [x] 3.7 Infra de teste de integração (Testcontainers Postgres + emulador SQS; fallback compose de teste com banco por arquivo) e helper `assertLedgerConsistent(walletId)`; verificar com um teste de fumaça
- [x] 3.8 Testes de integração das constraints com SQL direto: saldo negativo (`23514`), wallet duplicada (`23505`), UPDATE/DELETE/TRUNCATE no ledger falham, aritmética inválida falha, versão duplicada falha, segunda reversão PROCESSED falha, `failure_code` inconsistente falha, saldo divergente do último lançamento falha no commit, role da app sem privilégio de UPDATE no ledger; e `up → down → up` em banco limpo

## 4. Wallet e ledger

- [x] 4.1 Testes unitários de `Wallet` e `WalletLedgerEntry` (abertura com/sem saldo, `debit`/`credit` retornando lançamento, saldo insuficiente, moeda divergente, versão só muda com saldo, aritmética validada no `create`, `rehydrate` sem revalidação); ver falharem
- [x] 4.2 Implementar `Wallet` (AR, construtor privado, `open`, `rehydrate`, `debit`, `credit`) e `WalletLedgerEntry` (readonly, `create`, `rehydrate`, `isBalanced`); verificar 4.1 verde
- [x] 4.3 Repositórios com mapeamento explícito via `rehydrate` (`WalletRepository.findByIdForUpdate/insert/update` com checagem de versão, `LedgerRepository.append/page` keyset por `seq`) e `PgUnitOfWork` sobre o pool do MikroORM com bind no servidor + `AsyncLocalStorage` (D3 revisado); verificar com testes de integração de ida e volta
- [x] 4.4 Use case `OpenWallet` (wallet + `OPENING` + `CREDIT` + eventos na outbox, tudo atômico; `23505` → `WALLET_ALREADY_EXISTS`) e `POST /wallets` com DTO estrito; verificar cenários da spec `wallet` (com saldo, saldo zero, duplicada, simultâneas, moedas diferentes, falha atômica)
- [x] 4.5 `GET /wallets/:walletId` e `GET /wallets/:walletId/ledger` com cursor opaco `base64url({seq})`, `limit` 1–200 (padrão 50); verificar cenários de paginação completa, inserções durante paginação, cursor adulterado e 404
- [x] 4.6 `ExceptionFilter` global RFC 9457 (`type`, `title`, `status`, `detail`, `code`, `correlationId`) e validação por schema zod estrito, sem conversão implícita (D10 revisado); verificar que `amount` numérico retorna 400 `INVALID_PAYLOAD` com detalhes por campo

## 5. Processamento de apostas (BET/WIN/LOSS) com idempotência e lock

- [x] 5.1 Testes unitários de `WagerTransaction` (nasce PENDING, transições válidas, terminais lançam `InvalidTransactionStateError`, `requiresReference`, `affectsBalance`, `ledgerDirectionFor`, `matchesPayload`); ver falharem e implementar até verde
- [x] 5.2 `FailureCode` (taxonomia de D9) e tipo de resultado discriminado do use case; mapeamento resultado → HTTP (201/200/422/202/400/409/503) verificado ponta a ponta nos testes de integração HTTP
- [x] 5.3 Repositório `WagerTransactionRepository` (`insertIfAbsent` com `ON CONFLICT DO NOTHING RETURNING`, `findByIdempotencyKey`, `findByProviderExternalId`, `update`) e `OutboxRepository.enqueue`; verificar com teste de integração
- [x] 5.4 `ProcessWagerTransaction` para BET/WIN/LOSS seguindo a ordem de D5 (lock_timeout, insert idempotente, `FOR NO KEY UPDATE`, validação de wallet/player/moeda, domínio, update com versão, ledger, transação final com `balance_after`, outbox); verificar com testes de integração dos cenários de regras por kind, validação de wallet e moeda e atomicidade (repositório de outbox que lança → nada persistido)
- [x] 5.5 Eventos `WagerTransactionProcessed`, `WagerTransactionRejected`, `WalletBalanceChanged` gravados na outbox; verificar cenários da spec `transactional-outbox` (LOSS sem `WalletBalanceChanged`, BET com `DEBIT`, replay sem eventos, rollback sem eventos)
- [x] 5.6 Idempotência completa (replay com saldo original e status HTTP da classe original, `IDEMPOTENCY_KEY_PAYLOAD_MISMATCH`, `DUPLICATE_EXTERNAL_TRANSACTION`, header obrigatório); verificar cenários da spec `idempotency`
- [x] 5.7 Tradução de erros de infraestrutura (`40P01`, `55P03`, `40001`, conexão) para `INFRA_UNAVAILABLE` 503 + `Retry-After`; verificar com teste que segura o lock da wallet além do `lock_timeout`
- [x] 5.8 `WageringController` (`POST /wagering/transactions`, `GET /wagering/transactions/:id`) e `ProvidersController` (`GET /providers/:providerId/wagering/transactions/:externalId`), `NoopAuthGuard` + `ProviderIdentityPort`; verificar cenários de contrato de submissão e consulta via HTTP real
- [x] 5.9 Teste de concorrência 1: mesma BET 50× em paralelo via HTTP → 1 transação, 1 lançamento, 49 replays, ledger consistente
- [x] 5.10 Teste de concorrência 2: duas BETs de 80.00 com saldo 100.00 → 1 PROCESSED, 1 REJECTED `INSUFFICIENT_FUNDS`, saldo 20.00, 1 `DEBIT`, retries não duplicam
- [x] 5.11 Teste de concorrência 3: wallets distintas em paralelo → todas processadas, tempo total < soma sequencial

## 6. Reversões e referências pendentes

- [x] 6.1 Testes unitários de `ReferencePolicy` na ordem da spec (not found/pendente, not processed, mismatch, kind não reversível, valor divergente, já revertida, saldo insuficiente na reversão) e direção do ROLLBACK; implementar até verde
- [x] 6.2 Integrar REFUND/ROLLBACK/WIN-com-referência ao use case (resolução após o lock da wallet, `reference_transaction_id`, `23505` em `uq_tx_single_reversal` → `REFERENCE_ALREADY_REVERSED`); verificar todos os cenários de validação de referência da spec `wager-processing`, inclusive reversões concorrentes
- [x] 6.3 Status `PENDING_REFERENCE` (backoff inicial, `WagerTransactionPendingReference` na outbox, 202 + `Location`, replay 202); verificar cenário "REFUND antes da BET"
- [x] 6.4 `PendingReferenceWorker` (loop com `FOR UPDATE SKIP LOCKED` sobre `ix_tx_pending_reference`, retoma pelo mesmo use case, `attempts`/`next_attempt_at` com `min(2^n s, 5 min)`, expiração 10 tentativas ou 1 h → `REJECTED` `REFERENCE_NOT_FOUND` + evento) e "acordar" pendências ao processar a referência; verificar cenários da spec `pending-reference-resolution` com backoff e limites configurados curtos no teste
- [x] 6.5 Teste de concorrência 7: REFUND/ROLLBACK entregue antes da referência → PENDING_REFERENCE → BET chega → worker → PROCESSED, com 3 workers simultâneos e ledger consistente

## 7. Outbox publisher

- [x] 7.1 Testes unitários de `OutboxMessage` (`enqueue`, `isDue`, `markPublished`, `scheduleRetry` com teto e jitter determinístico); implementar até verde
- [x] 7.2 `SqsEventPublisher` (adaptador de `EventPublisher`, `SendMessageBatch` em `wallet-events.fifo`, `MessageGroupId = aggregateId`, `MessageDeduplicationId = eventId`) e `OutboxPublisherWorker` com `FOR UPDATE SKIP LOCKED`, lote 50, `ORDER BY occurred_at`; verificar com teste de integração contra o emulador
- [x] 7.3 Teste de concorrência 6: dois publishers sobre a mesma outbox com centenas de eventos → todos publicados ≥ 1×, nenhum perdido, outbox vazia
- [x] 7.4 Teste de crash do publisher (processo morre após commit financeiro, antes de publicar) e de broker indisponível (evento reagendado e publicado depois); verificar `eventId` estável em republicação

## 8. Consumidor SQS

- [x] 8.1 Validador de contrato da mensagem reutilizando as regras do DTO HTTP; testes unitários de mensagens inválidas, `type` desconhecido e `kind` `OPENING`
- [x] 8.2 `InboxRepository.tryReceive` (`ON CONFLICT DO NOTHING`) e integração da inbox no use case (passo 2 de D5); verificar testes de redelivery e de mesma operação com `messageId`s diferentes
- [x] 8.3 `WagerSqsConsumer` (long polling, concorrência limitada, ack pós-commit, classificação negócio/transitório/permanente, `ChangeMessageVisibility` com backoff, DLQ explícita para permanentes, métricas de retry/DLQ com `ApproximateReceiveCount`); verificar cenários da spec `sqs-ingestion` (rejeição de negócio, banco indisponível, falha transitória persistente → DLQ, kind OPENING → DLQ)
- [x] 8.4 Graceful shutdown (readiness 503, abort do poll, espera com prazo, `ChangeMessageVisibility(0)` nas pendentes, pool fechado por último); verificar com teste que envia `SIGTERM` com mensagens em voo
- [x] 8.5 Fail point `FAIL_POINT=after_commit_before_ack` (só em teste) e teste de concorrência 5: worker morto após commit e antes do ack → redelivery vira duplicata na inbox, 1 efeito
- [x] 8.6 Teste HTTP × fila concorrendo pela mesma wallet e operação enviada por HTTP e depois pela fila → replay e ack

## 9. Reconciliação e observabilidade

- [x] 9.1 `ReconcileWallet` (`REPEATABLE READ READ ONLY`, soma, contagem e último `balance_after`) e `POST /wallets/:walletId/reconciliation`; verificar cenários da spec `reconciliation`, incluindo divergência simulada (desabilitando a constraint trigger no teste) com log de erro e métrica
- [x] 9.2 Logger `nestjs-pino` com `redact`, middleware de `X-Correlation-Id` e contexto em `AsyncLocalStorage` (correlationId, messageId, transactionId, walletId, providerId) propagado para `correlationId`/`causationId` dos eventos; verificar cenários de correlação ponta a ponta e redação do `Authorization`
- [x] 9.3 Métricas `@prometheus-io/client` (sucessor do `prom-client`) de D15 em `/metrics` (incluindo gauges `outbox_pending` e `outbox_lag_seconds` atualizados periodicamente) sem labels de alta cardinalidade; verificar cenário de contagem por status
- [x] 9.4 `/health/live` e `/health/ready` (controller próprio, `SELECT 1` + `GetQueueAttributes` com timeout, flag de shutdown; serviço sobe com o banco fora); verificar cenários de banco fora e encerramento
- [x] 9.5 OpenAPI em `/docs` via `@nestjs/swagger` com `amount` como `string`; verificar que nenhum schema monetário é `number`

## 10. Cenários de sistema (multi-instância, restart)

- [x] 10.1 Helper que sobe N processos da aplicação com `Bun.spawn` (portas diferentes, mesmo banco e filas) e distribui requisições; teste de concorrência 4: cenários 1 e 2 repetidos em 3 instâncias, ledger consistente
- [x] 10.2 Teste de concorrência 8: reinício do serviço com pendências e outbox não publicada → após restart tudo drena e a reconciliação retorna `consistent: true` para todas as wallets
- [x] 10.3 Rodar `bun run test:concurrency` 5× seguidas sem falhas para detectar flakiness

## 11. Entrega

- [x] 11.1 `Dockerfile` (Bun) e `docker compose up --scale app=3` funcionando com migrations aplicadas; verificar com o script de demo contra as 3 réplicas
- [x] 11.2 `Makefile` (`up`, `down`, `migrate`, `test`, `test-concurrency`, `demo`), `scripts/demo.sh` (ou `requests.http`) reproduzindo 100 → 2×80 + reconciliação, `scripts/send-message.ts` e `scripts/inspect-dlq.ts`; verificar executando cada um
- [x] 11.3 CI GitHub Actions com Postgres + emulador SQS como services rodando typecheck, lint, unidade, integração e concorrência; verificar pipeline verde e badge no README
- [x] 11.4 `README.md` (pré-requisitos com versões, setup, comandos, variáveis de ambiente, como rodar cada suíte, limitações conhecidas); verificar seguindo-o em um clone limpo
- [x] 11.5 `ARCHITECTURE.md` com decisões e trade-offs (D1–D18: ORM, Money, locking, isolamento, schema/constraints, outbox, inbox, retry/TTL de pendências, failure codes, HTTP, payloadHash, interpretações de regras, autenticação com Keycloak não implementada, escolha do MiniStack e limitações observadas, pool de conexões, o que faria com mais tempo); verificar que cada decisão do `design.md` está coberta
- [x] 11.6 (Diferencial) `bun run test:load` com gerador de carga em Bun (wallets frias + hot wallet + replays) e relatório de ambiente, throughput, p50/p95/p99, erros, `lock_conflicts_total` e outbox lag em `docs/load-test.md`
- [x] 11.7 Publicar no repositório Git criado pelo candidato (remote configurado por ele), com `openspec/` versionado e changes arquivadas; verificar com `git clone` limpo + `docker compose up -d` + `bun install` + `bun run migrate:up` funcionando
- [x] 11.8 Verificação final: `bun run verify` e `bun run test:concurrency` verdes em clone limpo; `openspec validate build-wagering-processor --strict` sem erros
