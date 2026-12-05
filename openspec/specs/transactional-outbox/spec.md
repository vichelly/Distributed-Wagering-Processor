# transactional-outbox Specification

## Purpose

Publicar eventos de integração sobre transações e saldos somente depois do commit financeiro, sem perder eventos confirmados mesmo que o processo morra, com múltiplos publicadores concorrentes e duplicatas seguras para o consumidor.

## Requirements

### Requirement: Eventos de integração
O sistema MUST emitir os eventos:

| Evento | Quando |
|---|---|
| `WagerTransactionProcessed` | qualquer transação aplicada, inclusive `LOSS` e `OPENING` |
| `WagerTransactionRejected` | transação rejeitada por regra de negócio, inclusive por expiração de referência |
| `WalletBalanceChanged` | somente quando o saldo muda |
| `WagerTransactionPendingReference` | transação aceita aguardando referência |

Cada evento MUST ter o envelope `{ eventId, eventType, aggregateId, correlationId, causationId?, occurredAt (ISO-8601), version, data }`, com `eventType` e `version` fixos por tipo de evento. Valores monetários em `data` MUST ser `{ amount: string, currency }`. `WalletBalanceChanged.data` MUST conter `walletId`, `transactionId`, `direction`, `money`, `balanceBefore`, `balanceAfter` e `walletVersion`.

#### Scenario: LOSS
- **WHEN** uma `LOSS` é processada
- **THEN** é emitido `WagerTransactionProcessed` e nenhum `WalletBalanceChanged`

#### Scenario: BET processada
- **WHEN** uma `BET` é processada
- **THEN** são emitidos `WagerTransactionProcessed` e `WalletBalanceChanged` com `direction` `DEBIT`

#### Scenario: Replay não emite eventos
- **WHEN** uma operação é reenviada e tratada como replay
- **THEN** nenhum novo evento é emitido

### Requirement: Gravação atômica na outbox
Eventos MUST ser gravados na outbox na mesma transação SQL da alteração financeira. Nenhum evento SHALL ser publicado no broker antes do commit dessa transação.

#### Scenario: Rollback da transação financeira
- **WHEN** a transação financeira é revertida
- **THEN** nenhum evento correspondente existe na outbox nem é publicado

### Requirement: Publicação concorrente sem perda
Um publicador ativo em todas as instâncias MUST publicar os eventos pendentes em `wallet-events.fifo` com `MessageGroupId` igual ao `aggregateId` e `MessageDeduplicationId` igual ao `eventId`, preservando a ordem de ocorrência por agregado. Publicadores concorrentes MUST NOT bloquear uns aos outros nem pegar o mesmo lote simultaneamente. Se um publicador morrer com um lote em mãos, outra instância MUST publicá-lo. Falhas de publicação MUST ser reagendadas com backoff exponencial com teto e jitter.

#### Scenario: Processo morre antes de publicar
- **WHEN** o PostgreSQL confirma o commit e o processo morre antes de publicar
- **THEN** outra instância publica o evento e a outbox fica sem pendências

#### Scenario: Dois publicadores
- **WHEN** dois publicadores rodam sobre a mesma outbox com muitos eventos pendentes
- **THEN** cada evento é publicado pelo menos uma vez, nenhum é perdido e a outbox termina sem pendências

#### Scenario: Broker indisponível
- **WHEN** a publicação falha porque o broker está fora
- **THEN** o evento continua pendente, é reagendado e é publicado quando o broker volta

#### Scenario: Ordem por carteira com publicadores concorrentes
- **WHEN** três publicadores com lotes pequenos publicam eventos de muitas carteiras, de modo que os eventos de uma carteira caem em lotes de publicadores diferentes
- **THEN** cada carteira recebe seus eventos em `wallet-events.fifo` exatamente na ordem em que foram confirmados no banco

#### Scenario: Evento anterior aguardando retentativa
- **WHEN** o evento mais antigo pendente de uma carteira está reagendado para o futuro
- **THEN** os eventos seguintes dessa carteira não são publicados antes dele, e as demais carteiras continuam sendo publicadas normalmente

### Requirement: Duplicatas seguras
Como a publicação é at-least-once, o `eventId` MUST ser estável entre republicações do mesmo evento, permitindo ao consumidor deduplicar.

#### Scenario: Republicação
- **WHEN** um evento é publicado, o processo morre antes de marcá-lo como publicado e ele é publicado de novo
- **THEN** as duas publicações têm o mesmo `eventId`
