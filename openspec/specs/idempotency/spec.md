# idempotency Specification

## Purpose

Garantir que a repetição de uma operação, por qualquer canal e em qualquer instância, produza exatamente um efeito e devolva o resultado original, e que a reutilização de uma chave com outro conteúdo seja detectada como conflito — com o estado guardado no banco, nunca em memória.

## Requirements

### Requirement: Idempotency key obrigatória e persistente
Toda submissão HTTP MUST trazer o header `Idempotency-Key` (string não vazia, sem espaços nas bordas, até 255 caracteres); ausente ou inválido MUST responder 400 `INVALID_PAYLOAD`. Mensagens da fila MUST trazer `data.idempotencyKey` com as mesmas regras. O valor recomendado é `"{providerId}:{externalTransactionId}"`, mas qualquer valor válido é aceito. A chave MUST ser única no schema do banco e é compartilhada entre HTTP e fila. Nenhum cache ou estado em memória SHALL ser usado como garantia de idempotência.

#### Scenario: Header ausente
- **WHEN** `POST /wagering/transactions` chega sem `Idempotency-Key`
- **THEN** a resposta é 400 `INVALID_PAYLOAD` e nada é persistido

#### Scenario: Reinício entre envios
- **WHEN** uma operação é processada, todas as instâncias são reiniciadas e a mesma operação é reenviada
- **THEN** ela é reconhecida como replay

### Requirement: Payload hash canônico
O sistema MUST calcular `payloadHash` como SHA-256 em hexadecimal minúsculo do JSON canônico (chaves ordenadas recursivamente, sem espaços, UTF-8, campos ausentes omitidos) dos campos de negócio `providerId`, `externalTransactionId`, `playerId`, `walletId`, `roundId`, `gameId`, `kind`, `money.amount`, `money.currency` e `referenceExternalTransactionId`. A idempotency key, o `messageId`, `occurredAt`, ids de correlação e demais metadados de transporte MUST NOT entrar no hash. O algoritmo MUST estar documentado.

#### Scenario: Ordem de campos irrelevante
- **WHEN** o mesmo payload é enviado com as chaves JSON em outra ordem
- **THEN** o `payloadHash` é idêntico

#### Scenario: Metadados não afetam o hash
- **WHEN** a mesma operação chega pela fila com outro `messageId` e outro `occurredAt`
- **THEN** o `payloadHash` é idêntico ao da operação original

#### Scenario: Campo de negócio diferente
- **WHEN** apenas `money.amount` muda de `"25.00"` para `"26.00"`
- **THEN** o `payloadHash` é diferente

### Requirement: Replay com resultado original
Uma submissão cuja chave já existe com o mesmo `payloadHash` MUST devolver o resultado original — mesmo `transactionId`, status, `failureCode` e saldo observado no processamento original (não o saldo atual) — com `idempotentReplay: true`, sem qualquer novo efeito em saldo, ledger ou eventos. O status HTTP MUST ser o da classe original (200 para processada, 422 para rejeitada, 202 para pendente).

#### Scenario: Replay após outras movimentações
- **WHEN** uma `BET` processada deixou saldo `"975.00"`, outra `BET` levou o saldo a `"900.00"`, e a primeira `BET` é reenviada
- **THEN** a resposta é 200 com `balance` `"975.00"`, `idempotentReplay: true`, e o saldo continua `"900.00"`

#### Scenario: Replay de rejeição
- **WHEN** uma `BET` rejeitada por `INSUFFICIENT_FUNDS` é reenviada depois de a wallet receber crédito suficiente
- **THEN** a resposta continua 422 `INSUFFICIENT_FUNDS` com `idempotentReplay: true` e nenhum débito ocorre

#### Scenario: Replay de pendente
- **WHEN** uma reversão ainda `PENDING_REFERENCE` é reenviada
- **THEN** a resposta é 202 com o estado atual e `idempotentReplay: true`

### Requirement: Conflito de payload
Uma submissão cuja chave já existe com `payloadHash` diferente MUST responder 409 `IDEMPOTENCY_KEY_PAYLOAD_MISMATCH` e MUST NOT alterar nada; não é replay.

#### Scenario: Mesma chave, valor diferente
- **WHEN** a chave `provider-a:tx-1` foi usada para uma `BET` de `"25.00"` e chega com uma `BET` de `"30.00"`
- **THEN** a resposta é 409 `IDEMPOTENCY_KEY_PAYLOAD_MISMATCH` e o saldo não muda

### Requirement: Idempotência sob concorrência
Submissões idênticas simultâneas, em quaisquer instâncias e canais, MUST resultar em exatamente uma transação e no máximo um lançamento; todas as demais MUST receber o replay do resultado.

#### Scenario: Mesma BET 50 vezes em paralelo
- **WHEN** a mesma `BET` (mesma chave e payload) é enviada 50 vezes em paralelo
- **THEN** existe exatamente 1 transação e 1 lançamento `DEBIT`, 1 resposta com `idempotentReplay: false` e 49 com `idempotentReplay: true`
- **AND** o saldo da wallet é igual ao saldo reconstruído pelo ledger
