# sqs-ingestion Specification

## Purpose

Consumir operações de aposta da fila `wager-transactions.fifo` com entrega at-least-once, produzindo efeito exatamente uma vez no banco, distinguindo erros de negócio, transitórios e permanentes, e encerrando sem perder nem duplicar mensagens.

## Requirements

### Requirement: Contrato da mensagem
O consumidor MUST aceitar mensagens `{ messageId, type: "WagerTransactionRequested", occurredAt, data }` em que `data` tem os mesmos campos e regras da submissão HTTP mais `idempotencyKey`. Mensagens fora desse contrato (JSON inválido, `type` desconhecido, campo inválido, `kind` `OPENING`) MUST ser tratadas como erro permanente.

#### Scenario: Mensagem com kind OPENING
- **WHEN** uma mensagem traz `data.kind` `OPENING`
- **THEN** ela é classificada como erro permanente, nada é aplicado e ela segue para a DLQ

### Requirement: Inbox persistente
O consumidor MUST registrar cada mensagem por `(consumerName, messageId)` com unicidade no banco, na mesma transação SQL do processamento. Uma mensagem já registrada MUST ser confirmada sem reprocessamento. A inbox é adicional à idempotency key: mensagens com `messageId` diferentes e a mesma operação MUST ser tratadas como replay pela idempotência.

#### Scenario: Crash após o commit e antes do ack
- **WHEN** o processo morre depois do commit e antes de confirmar a mensagem, e a mensagem é reentregue
- **THEN** a reentrega é detectada como duplicata, confirmada, e existe um único efeito

#### Scenario: Mesma operação com messageIds diferentes
- **WHEN** duas mensagens com `messageId` diferentes carregam a mesma `idempotencyKey` e payload
- **THEN** há um único efeito e a segunda é confirmada como replay

### Requirement: Ack somente após commit
Uma mensagem MUST ser removida da fila apenas depois que a transação SQL correspondente for confirmada. Se o commit falhar, a mensagem MUST NOT ser confirmada.

#### Scenario: Falha no commit
- **WHEN** o commit falha por indisponibilidade do banco
- **THEN** a mensagem permanece na fila e é reentregue depois

### Requirement: Classificação de erros
O consumidor MUST classificar o resultado de cada mensagem:
- **negócio** (`REJECTED`, `PENDING_REFERENCE`, conflito de idempotência, wallet inexistente): resultado persistido quando aplicável, mensagem confirmada;
- **transitório** (banco indisponível, deadlock, timeout de lock, throttling do broker): mensagem não confirmada, visibilidade estendida com backoff exponencial limitado a 5 minutos;
- **permanente** (contrato inválido ou erro irrecuperável): mensagem não confirmada e encaminhada à DLQ, com log e métrica.

#### Scenario: Rejeição de negócio pela fila
- **WHEN** uma `BET` pela fila é rejeitada por `INSUFFICIENT_FUNDS`
- **THEN** a transação `REJECTED` é persistida, o evento de rejeição é registrado e a mensagem é confirmada

#### Scenario: Banco indisponível
- **WHEN** o banco está fora durante o processamento de uma mensagem
- **THEN** a mensagem não é confirmada, volta a ficar visível após o backoff e é processada com sucesso quando o banco volta

### Requirement: Limite de tentativas e DLQ
Mensagens MUST ir para `wager-transactions-dlq.fifo` depois de 5 recebimentos sem sucesso (por RedrivePolicy da fila) e imediatamente quando o erro for permanente. O número de recebimentos MUST ser registrado em logs e métricas.

#### Scenario: Falha transitória persistente
- **WHEN** uma mensagem falha transitoriamente em 5 recebimentos
- **THEN** ela é movida para a DLQ e a métrica de DLQ é incrementada

### Requirement: Ordem e paralelismo
Mensagens MUST ser consumidas com `MessageGroupId` igual ao `walletId`, permitindo paralelismo entre wallets; a correção MUST NOT depender dessa ordenação nem da deduplicação do broker.

#### Scenario: HTTP e fila concorrendo
- **WHEN** operações da mesma wallet chegam simultaneamente por HTTP e pela fila
- **THEN** as invariantes de saldo e ledger se mantêm

### Requirement: Encerramento gracioso
Ao receber `SIGTERM`, a instância MUST passar a responder não-pronta, parar de buscar novas mensagens, aguardar as mensagens em andamento até um prazo configurável e devolver a visibilidade imediatamente das que não terminarem, e só então encerrar as conexões.

#### Scenario: SIGTERM com mensagens em andamento
- **WHEN** a instância recebe `SIGTERM` enquanto processa mensagens
- **THEN** as que terminam no prazo são confirmadas, as demais voltam a ficar visíveis, e nenhuma é perdida ou aplicada duas vezes
