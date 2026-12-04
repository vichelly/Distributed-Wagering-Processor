## Context

Repositório greenfield: só existem o guia de preparação (`Guia de Preparação — Distributed Wagering Processor.md`) e `openspec/`. O enunciado oficial é o README de `junglegaming/backend-challenge`. Motivação e escopo: ver `proposal.md`. Requisitos observáveis: ver `specs/*/spec.md`.

Restrições que moldam o desenho (do enunciado):
- Stack fixa: Bun 1.x, TypeScript estrito, NestJS, PostgreSQL, SQS via LocalStack/MiniStack, Docker Compose, migrations reversíveis; ORM MikroORM (preferencial) ou TypeORM.
- 9 restrições invioláveis (sem `number` para dinheiro, sem idempotência em memória, sem confiar só no FIFO, nada publicado antes do commit, ledger append-only, sem lock global, sem read→calculate→update sem controle, multi-instância, invariantes no schema).
- `localstack/localstack` exige conta desde 03/2026 → emulador sem conta (MiniStack) por padrão.

## Goals / Non-Goals

**Goals:**
- O banco é a fonte final das invariantes; código, broker e cache são otimizações.
- Um único caminho de escrita (`ProcessWagerTransaction`) para HTTP, SQS e worker; uma única transação SQL por operação.
- Domínio rico e puro (sem `@nestjs/*`, `@mikro-orm/*`, `@aws-sdk/*`), com invariantes encapsuladas e testável sem I/O.
- Harness determinístico (`bun run verify`, lint de fronteiras, teste de arquitetura) que impeça regressões nas invariantes.
- Cada `Scenario` das specs mapeado para um teste automatizado.

**Non-Goals:**
- Autenticação real (só ponto de extensão; desenho com Keycloak documentado).
- Ledger de partidas dobradas, multi-moeda com escalas diferentes de 2, reversão parcial.
- Deploy em nuvem, OpenTelemetry/dashboard (opcionais).
- Microsserviços: monolito modular, um deploy.

## Decisions

### D1. Arquitetura: monolito modular, hexagonal + DDD tático
```
src/
  main.ts, app.module.ts
  shared/
    domain/            Money, IntegrationEvent, DomainError, Clock, IdGenerator (portas), Result
    application/       UnitOfWork (porta), EventPublisher (porta)
    infrastructure/    mikro-orm config, UnitOfWork impl, outbox (repo + publisher worker),
                       inbox repo, sqs client, logger (pino + AsyncLocalStorage),
                       metrics (prom-client), health (terminus), http (problem-details filter,
                       correlation middleware), auth (NoopAuthGuard, ProviderIdentityPort)
  modules/
    wallet/
      domain/          Wallet (AR), WalletLedgerEntry, LedgerDirection, erros, portas de repositório
      application/     OpenWallet, GetWallet, GetLedgerPage, ReconcileWallet
      infrastructure/  entidades MikroORM, mappers, repositórios
      http/            WalletsController, DTOs
    wagering/
      domain/          WagerTransaction, Kind/Status, FailureCode, ReferencePolicy, PayloadHash, eventos
      application/     ProcessWagerTransaction, GetWagerTransaction, ResolvePendingReferences
      infrastructure/  entidades, mappers, repositórios
      http/            WageringController, ProvidersController, DTOs, mapeamento resultado→HTTP
      messaging/       WagerSqsConsumer, PendingReferenceWorker
migrations/            SQL explícito, up/down
test/unit | integration | concurrency | load
infra/sqs/create-queues.sh, scripts/ (demo, send-message, inspect-dlq), docker-compose.yml
```
Regra de dependência: `http|messaging → application → domain`; `infrastructure → application|domain`; `domain` não importa nada externo. Imposta por `no-restricted-imports` (ESLint) e por um teste de arquitetura que varre imports.
*Alternativa*: microsserviços wallet/wagering — rejeitada, adicionaria transações distribuídas sem ganho.

### D2. Money: `bigint` em centavos
`Money` guarda `minor: bigint` + `currency`. `from()` valida com `^(0|[1-9]\d{0,14})\.\d{2}$` (exigir 2 casas é a leitura mais segura de "escala fixa de 2") e `^[A-Z]{3}$`. `toJSON()` sempre formata com 2 casas. O domínio permite negativo como resultado de `subtract`/`negate`; "saldo ≥ 0" é invariante da `Wallet`. Persistência: `NUMERIC(19,2)` + `CHAR(3)`; o driver `pg` devolve NUMERIC como string — mantido, e um `MoneyAmountType` custom do MikroORM converte string↔bigint (nunca `parseFloat`).
*Alternativa*: `decimal.js` — dependência e configuração de rounding sem necessidade, pois não há multiplicação/divisão. Multi-escala (JPY, BHD) exigiria mapa `currency → scale`; documentado como limitação.

### D3. Persistência: MikroORM para pool e migrations; SQL explícito com bind no servidor
*(Revisado na implementação.)* Entidades de domínio puras com construtor privado e `create`/`rehydrate`; repositórios mapeiam linhas → domínio explicitamente via `rehydrate`. O MikroORM gerencia o ciclo de vida do pool e as migrations versionadas/reversíveis (`migrationsList` explícita). As consultas usam o pool `pg` que o MikroORM gerencia, com **bind de parâmetros no servidor** (`$1…`), por meio de um `Database` + `PgUnitOfWork` (`BEGIN ISOLATION LEVEL …`, `SET LOCAL lock_timeout`, `COMMIT/ROLLBACK`); o client da transação corrente viaja num `AsyncLocalStorage`, e os repositórios entram na unidade de trabalho implicitamente.
*Por que não `em.transactional()` + `em.execute()`*: no MikroORM 7 o `execute()` interpola os parâmetros no SQL do lado do cliente; para um sistema financeiro preferimos bind real. Todo caminho de escrita precisa de SQL preciso (`ON CONFLICT`, `FOR NO KEY UPDATE`, `SKIP LOCKED`, keyset, constraint trigger diferida) que um Identity Map esconderia.
*Alternativas*: entidades MikroORM + mappers (Identity Map por request com `fork()`); `EntitySchema` hidratando campos privados; TypeORM.

### D4. Concorrência: lock pessimista por wallet
Dentro de `READ COMMITTED`: `SET LOCAL lock_timeout = '2s'`, `SELECT … FROM wallets WHERE id = $1 FOR NO KEY UPDATE`, aplicação da regra no domínio e `UPDATE wallets SET balance, version, updated_at WHERE id = $1 AND version = $old` (deve afetar 1 linha — cinto de segurança). `CHECK (balance >= 0)` é a última defesa. Cada transação trava uma única wallet → sem ciclos de deadlock; ainda assim `40P01`, `55P03`, `40001` e erros de conexão são classificados como transitórios.
*`FOR NO KEY UPDATE` e não `FOR UPDATE` (descoberto pela suíte de concorrência)*: o `INSERT` da transação verifica a FK da wallet com `FOR KEY SHARE`; com `FOR UPDATE`, duas operações concorrentes na mesma wallet seguravam `KEY SHARE` e esperavam o `FOR UPDATE` uma da outra (deadlock `40P01`). `FOR NO KEY UPDATE` conflita consigo mesmo (as mudanças de saldo continuam serializadas), mas não com checagens de FK; a chave da wallet nunca muda.
*Alternativas*: otimista com retry (tempestade de retries em hot wallet); update atômico condicionado (lógica de negócio migraria para SQL e complica reversões); `SERIALIZABLE` (retry em todo caminho). Pool: 10 conexões por instância × 3 = 30 (< 100 default), documentado.

### D5. Ordem dentro da transação (use case `ProcessWagerTransaction`)
1. `BEGIN`; `SET LOCAL lock_timeout`.
2. (SQS) `INSERT INTO inbox_messages … ON CONFLICT DO NOTHING`; sem inserção → duplicata: rollback e ack.
3. `INSERT INTO wager_transactions (status PENDING) … ON CONFLICT DO NOTHING RETURNING id`. Sem inserção → ler a existente por `idempotency_key`: hash igual → replay (resultado gravado); hash diferente → `IDEMPOTENCY_KEY_PAYLOAD_MISMATCH`; não achou pela chave mas existe `(provider, external_id)` → `DUPLICATE_EXTERNAL_TRANSACTION`. Duas requisições idênticas simultâneas: a 2ª bloqueia no índice único até o commit da 1ª e então cai no replay.
4. `SELECT wallet FOR NO KEY UPDATE`. A existência da wallet é checada antes do passo 3 (wallets nunca são apagadas, então não há corrida): inexistente → `WALLET_NOT_FOUND`, sem persistir a transação (a FK não teria para onde apontar).
5. Validações de player/moeda e de referência (`ReferencePolicy`, ordem da spec); resolução da referência acontece **depois** do lock da wallet, eliminando a corrida BET×REFUND.
6. `wallet.debit/credit` devolve o `WalletLedgerEntry` (impossível mudar saldo sem lançamento).
7. `UPDATE` da wallet, `INSERT` do ledger, `UPDATE` da transação (status final, `balance_after`, `reference_transaction_id`, `processed_at`), `INSERT` dos eventos na outbox, `UPDATE inbox SET processed_at`.
8. `COMMIT`; só então resposta HTTP / ack SQS.

Resultado como tipo discriminado, não exceção: `{ outcome: 'PROCESSED'|'REJECTED'|'PENDING_REFERENCE'|'IDEMPOTENCY_CONFLICT'|'DUPLICATE_EXTERNAL'|'WALLET_NOT_FOUND'|'DUPLICATE_MESSAGE', transaction?, balance, replay }`. Exceções ficam para infraestrutura (transitórias) e erros de programação (`InvalidTransactionStateError`). Rejeições de negócio que só são detectadas por constraint (ex.: `uq_tx_single_reversal` sob corrida) são capturadas por SQLSTATE `23505` + nome da constraint e traduzidas.

### D6. Schema e invariantes no banco
Tabelas `wallets`, `wager_transactions`, `wallet_ledger_entries`, `inbox_messages`, `outbox_messages` conforme a seção 6 do guia, com estes ajustes:
- `ck_tx_reference`: `kind IN ('REFUND','ROLLBACK')` ⇒ referência não nula; `kind IN ('OPENING','BET','LOSS')` ⇒ referência nula; `WIN` livre.
- `uq_tx_single_reversal`: `UNIQUE (reference_transaction_id) WHERE status = 'PROCESSED' AND kind IN ('REFUND','ROLLBACK')` — uma reversão no total por referência (D8).
- `ck_tx_failure_code`: `status IN ('REJECTED','FAILED') = (failure_code IS NOT NULL)`.
- `wallet_ledger_entries`: `seq bigint GENERATED ALWAYS AS IDENTITY` (cursor), `UNIQUE (transaction_id, wallet_id)`, `UNIQUE (wallet_id, wallet_version)`, `ck_ledger_arithmetic`, CHECKs de não-negatividade; trigger `BEFORE UPDATE OR DELETE` e `BEFORE TRUNCATE` que lança exceção.
- Constraint trigger `DEFERRABLE INITIALLY DEFERRED` em `wallets` e `wallet_ledger_entries` verificando no commit `wallets.balance = balance_after` e `wallets.version = wallet_version` do último lançamento (wallets sem lançamento: saldo 0 e versão 1).
- Índices parciais: `ix_tx_pending_reference (next_attempt_at) WHERE status = 'PENDING_REFERENCE'`, `ix_tx_reference_lookup (provider_id, reference_external_transaction_id) WHERE status = 'PENDING_REFERENCE'`, `ix_outbox_due (next_attempt_at) WHERE published_at IS NULL`, `ix_ledger_wallet_seq (wallet_id, seq DESC)`.
- Dois roles: `wagering_owner` (migrations) e `wagering_app` (runtime) com `REVOKE UPDATE, DELETE, TRUNCATE ON wallet_ledger_entries`. Imutabilidade em três camadas: classe sem setters, trigger, privilégio.
- Migrations MikroORM com `up()`/`down()` em SQL explícito; teste `up → down → up`.

### D7. Wallet e versão
`Wallet.open()` com saldo > 0 retorna wallet + transação `OPENING` (`PROCESSED`, idempotency key interna `opening:{walletId}`, provider `internal`) + lançamento `CREDIT` com `wallet_version = 1`. Decisão: `version = 1` já inclui o crédito de abertura (o README mostra `version: 1` com saldo 1000.00). Abertura com saldo zero: `version = 1`, sem `OPENING`. Duplicidade via `23505` em `uq_wallet_player_currency` → 409.

### D8. Interpretações de regras (documentadas no ARCHITECTURE.md)
- Uma referência é revertida **no máximo uma vez no total** (REFUND ou ROLLBACK) — mais restritivo que "uma vez por tipo", porque REFUND + ROLLBACK da mesma BET creditaria duas vezes. ROLLBACK de REFUND é permitido (reverte o reembolso); ROLLBACK de ROLLBACK, de LOSS ou de OPENING não.
- `WIN` pode referenciar uma `BET` (validação completa se vier; ausente → aceito); referência inexistente → `PENDING_REFERENCE`.
- Referência em `PENDING`/`PENDING_REFERENCE` → a dependente fica pendente; referência `REJECTED`/`FAILED` → `REFERENCE_NOT_PROCESSED`.
- `WALLET_NOT_FOUND` não é persistido (FK) → 422, sem registro de idempotência; um reenvio reavalia.
- Pendências: 10 tentativas ou 1 h (o que vier primeiro), backoff `min(2^n s, 5 min)`; justificativa: provedores reenviam a original em segundos/minutos e uma reversão pendente por mais de 1 h precisa de intervenção humana.

### D9. Failure codes e HTTP
Taxonomia estável em `FailureCode` (enum de domínio) e códigos de erro HTTP:

| Código | Classe | Provedor deve |
|---|---|---|
| `INSUFFICIENT_FUNDS` | negócio (422) | desistir |
| `REVERSAL_INSUFFICIENT_FUNDS` | negócio (422) | escalar para operação |
| `CURRENCY_MISMATCH`, `WALLET_NOT_FOUND`, `WALLET_PLAYER_MISMATCH` | negócio (422) | corrigir payload |
| `REFERENCE_MISMATCH`, `REFERENCE_KIND_NOT_REVERSIBLE`, `REVERSAL_AMOUNT_MISMATCH` | negócio (422) | corrigir payload |
| `REFERENCE_ALREADY_REVERSED`, `REFERENCE_NOT_PROCESSED` | negócio (422) | desistir |
| `REFERENCE_NOT_FOUND` | negócio após expiração (422) | reenviar original e depois a reversão |
| `IDEMPOTENCY_KEY_PAYLOAD_MISMATCH`, `DUPLICATE_EXTERNAL_TRANSACTION`, `WALLET_ALREADY_EXISTS` | conflito (409) | usar nova chave / não reenviar |
| `INVALID_PAYLOAD` | validação (400) | corrigir payload |
| `INFRA_UNAVAILABLE` | transitório (503 + `Retry-After`) | reenviar com backoff |

201 processada / 200 replay / 202 pendente. Corpo de erro RFC 9457 via `ExceptionFilter` global (400, 404, 409, 503 e 422 `WALLET_NOT_FOUND`). A rejeição de negócio 422 devolve o mesmo formato de resultado das demais (`transactionId`, `status: REJECTED`, `balance`, `failureCode`, `idempotentReplay`), porque a transação existe e é consultável — o campo `status` mantém o mesmo significado em todas as respostas. *Alternativa*: 200 com `status: REJECTED` — rejeitada para que a classe seja legível pelo status sem parse do corpo.

### D10. Validação de entrada
*(Revisado na implementação.)* Um único schema **zod** estrito (`.strict()`: campos desconhecidos rejeitados; sem conversão implícita) valida o corpo HTTP e o `data` das mensagens SQS, garantindo que os dois canais validem exatamente igual; erros viram `InvalidPayloadError` com uma violação por campo. Preferido a `class-validator` porque o mesmo contrato precisa rodar fora do pipeline HTTP do Nest. OpenAPI (`@nestjs/swagger`) em `/docs` documenta `amount` como `string`.

### D11. Payload hash
`canonicalJson` (chaves ordenadas recursivamente, `undefined` omitido, sem espaços) dos 10 campos de negócio → `sha256` hex via `Bun.CryptoHasher` atrás de uma porta `Hasher` (domínio não depende de Bun). Nada é normalizado silenciosamente: espaços são rejeitados na validação.

### D12. SQS consumer
Long polling (`WaitTimeSeconds=20`, `MaxNumberOfMessages=10`), processamento concorrente por mensagem com limite, `MessageGroupId = walletId`. Classificação: negócio → `DeleteMessage`; transitório → `ChangeMessageVisibility(min(2^receiveCount s, 300 s))`; permanente → `SendMessage` explícito à DLQ + `DeleteMessage` (determinístico, independe do emulador honrar redrive); transitório que atinge `maxReceiveCount = 5` também é enviado à DLQ explicitamente pelo consumidor, espelhando a RedrivePolicy da fila (o MiniStack honra a política — ver `docs/emulator-notes.md` —, mas o resultado não depende disso). `ApproximateReceiveCount` vai para log e métrica. SIGTERM: `enableShutdownHooks`, readiness → 503, abort do long poll, aguarda em voo até `SHUTDOWN_GRACE_MS` (20 s), `ChangeMessageVisibility(0)` nas restantes, fecha o pool por último; `stop_grace_period: 30s` no compose. Fail point de teste `FAIL_POINT=after_commit_before_ack` (só ativo com `NODE_ENV=test`).

### D13. Outbox publisher e worker de pendências
Ambos são loops com intervalo curto e configurável em todas as instâncias, usando `FOR UPDATE SKIP LOCKED` em lotes pequenos (50). Publisher: seleciona vencidos ordenados por `occurred_at`, publica em `wallet-events.fifo` (`MessageGroupId = aggregateId`, `MessageDeduplicationId = eventId`), marca `published_at` na mesma transação; falha → `scheduleRetry` (`min(base·2^attempts, teto) + jitter`). Trade-off aceito: transação aberta durante o `SendMessageBatch` (lote pequeno, timeout curto); alternativa "lease" (`locked_until`) documentada. Worker de pendências: seleciona ids vencidos com `SKIP LOCKED`, e para cada um chama `ProcessWagerTransaction` em modo "retomar pendente" (que reaplica a partir do passo 4 sob lock da wallet). Ao processar uma transação referenciável, o use case faz `UPDATE … SET next_attempt_at = now()` nas pendências que a referenciam.

### D14. Eventos de integração
`IntegrationEvent<T>` abstrata com `eventType`/`version` declarados nas subclasses (`WagerTransactionProcessed`, `WagerTransactionRejected`, `WalletBalanceChanged`, `WagerTransactionPendingReference`), `toJSON()` com `MoneyProps`. `OutboxMessage.enqueue(event)` guarda `event.toJSON()` com `id = eventId`. `correlationId` do contexto; `causationId` = `messageId` ou id da requisição. `aggregateId` = **walletId** em todos os eventos (a wallet é a fronteira de consistência; o consumidor recebe os eventos de uma wallet em ordem). Ordem dentro de uma transação: `WagerTransactionProcessed` e depois `WalletBalanceChanged`.

### D15. Observabilidade
`nestjs-pino` com `redact` (authorization, cookies) e contexto via `AsyncLocalStorage` (correlationId, messageId, transactionId, walletId, providerId). `prom-client`: `wager_transactions_total{kind,status,failure_code,source}`, `idempotent_replays_total{source}`, `inbox_duplicates_total`, `idempotency_conflicts_total`, `sqs_retries_total{reason}`, `sqs_dlq_messages_total{reason}`, `lock_conflicts_total{sqlstate}`, `outbox_pending`, `outbox_lag_seconds`, `wager_processing_duration_seconds{kind,source}`, `reconciliation_mismatch_total` (via `@prometheus-io/client`, sucessor oficial do `prom-client`). Health em controller próprio (sem `@nestjs/terminus`, que não agregava nada aqui): `/health/live` estático; `/health/ready` com `SELECT 1` + `GetQueueAttributes` com timeout de 1 s e flag de shutdown. O serviço sobe mesmo com o PostgreSQL fora (conecta no primeiro uso) e fica não-pronto até ele voltar.

### D16. Reconciliação
Transação `REPEATABLE READ READ ONLY`: lê saldo e soma do ledger (`SUM(CASE direction …)`, `COUNT(*)`, último `balance_after`) no mesmo snapshot. Nunca corrige.

### D17. Ambiente local e emulador
`docker-compose.yml`: `postgres:16` (com init de roles), `sqs` com a imagem `ministackorg/ministack` (tag fixa), `sqs-init` one-shot (`amazon/aws-cli`) criando DLQ, fila principal com RedrivePolicy e `wallet-events.fifo`, e `app` com `deploy.replicas: 3`. A aplicação só conhece `SQS_ENDPOINT`. Decisão: MiniStack é o emulador único — está na stack obrigatória ("LocalStack ou MiniStack"), não exige conta (a imagem `localstack/localstack` passou a exigir `LOCALSTACK_AUTH_TOKEN`), e outros emuladores (ex.: Floci) não foram aceitos. No primeiro dia, validar que o MiniStack honra RedrivePolicy, `ChangeMessageVisibility` e `ApproximateReceiveCount`; o que faltar é compensado na aplicação (DLQ explícita, contagem de recebimentos) e documentado.

Entrega: repositório Git (criado pelo candidato) com histórico em commits pequenos (Conventional Commits), incluindo `openspec/` com as specs e changes arquivadas; a banca clona e roda localmente, sem deploy em nuvem.

### D18. Testes e harness
- Unidade (`bun test`, sem I/O): Money, Wallet, WagerTransaction, ReferencePolicy, LedgerEntry, payloadHash, OutboxMessage backoff, mapeamento resultado→HTTP, classificação de erros SQS. Property-based com `fast-check` em Money (diferencial).
- Integração: Postgres e emulador SQS reais via Testcontainers (fallback: compose de teste + `CREATE DATABASE test_<uuid>` por arquivo). Constraints testadas com SQL direto.
- Concorrência: os 8 cenários obrigatórios com paralelismo real (`Promise.all` sobre HTTP real, pool ≥ 10); multi-instância com 3 processos via `Bun.spawn`; crash via fail point; nada de `setTimeout` para esperar — `waitFor(cond, timeout)`. Toda suíte termina com `assertLedgerConsistent(walletId)`.
- `Clock` e `IdGenerator` (UUID v7) injetados para determinismo.
- Harness: `bun run verify` = `tsc --noEmit` + ESLint + unit + integração; ESLint proíbe `parseFloat`, `Number(`, `toFixed`, `Math.round` fora de `Money` e imports de framework em `domain/`; `AGENTS.md` + `CLAUDE.md` (`@AGENTS.md`); `docs/conventions.md`; CI GitHub Actions com Postgres + MiniStack; lefthook com typecheck + lint.
- Carga (diferencial): `k6`/`autocannon` como `bun run test:load`.

## Risks / Trade-offs

- [NestJS DI depende de `emitDecoratorMetadata`, e o suporte do Bun pode ter lacunas] → validar no bootstrap com um módulo de injeção por construtor; fallback: `@Inject(TOKEN)` explícito em todos os construtores.
- [MikroORM + Bun: compatibilidade do driver/CLI de migrations] → validar cedo; fallback: rodar o CLI de migrations com `bunx` e SQL explícito.
- [Testcontainers no Bun pode falhar] → fallback compose de teste com banco por arquivo.
- [MiniStack é recente e pode não honrar RedrivePolicy/visibility fielmente, sem emulador alternativo permitido] → DLQ explícita na aplicação para permanentes, contagem de `ApproximateReceiveCount` na aplicação, e a correção nunca depende do broker (inbox + idempotência no Postgres); documentar comportamento observado.
- [Lock pessimista segura conexão durante a espera em hot wallet] → transações curtas, `lock_timeout = 2s`, pool dimensionado, métrica `lock_conflicts_total`; 503 + `Retry-After` quando estourar.
- [Publisher segura transação durante a chamada ao SQS] → lote pequeno e timeout curto; alternativa lease documentada.
- [Publicação duplicada da outbox] → `eventId` estável e `MessageDeduplicationId = eventId`; consumidor deduplica.
- [`WALLET_NOT_FOUND` não é auditável no banco] → log + métrica; decisão documentada.
- [Constraint trigger diferida custa uma consulta extra por commit] → indexada por `(wallet_id, wallet_version)`; medida no teste de carga.
- [Regra de "uma reversão no total" pode divergir da expectativa da banca] → documentada como interpretação explícita, fácil de afrouxar trocando o índice para `(reference_transaction_id, kind)`.

## Migration Plan

Greenfield, sem dados existentes. Entrega local: `docker compose up -d` → `bun install` → `bun run migrate:up` → `bun run dev` (ou `docker compose up --scale app=3`). Rollback de schema: `bun run migrate:down` (cada migration tem `down` explícito, testado em `up → down → up`). Migrations já aplicadas nunca são editadas; mudanças entram como nova migration.

## Open Questions

- Visibilidade do repositório de entrega (público ou privado com acesso concedido à banca) — não afeta specs nem tarefas.
