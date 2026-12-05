# pending-reference-resolution Specification

## Purpose

Tratar operações dependentes que chegam antes da operação que referenciam: aceitá-las de forma durável, reprocessá-las automaticamente com backoff e encerrá-las de forma explícita e auditável quando a referência nunca chega.

## Requirements

### Requirement: Aceite com referência pendente
Uma transação cuja referência ainda não existe (ou ainda não está em estado terminal) MUST ser persistida como `PENDING_REFERENCE`, sem alterar saldo nem ledger, MUST publicar o evento `WagerTransactionPendingReference` e MUST responder 202 com header `Location` apontando para a consulta da transação. Pela fila, a mensagem MUST ser confirmada (ack), pois o trabalho passa a ser do worker.

#### Scenario: REFUND antes da BET
- **WHEN** um `REFUND` chega referenciando uma `BET` que ainda não existe
- **THEN** a resposta é 202 com status `PENDING_REFERENCE` e o saldo não muda

### Requirement: Reprocessamento agendado com backoff
Um worker agendado, ativo em todas as instâncias, MUST reprocessar transações `PENDING_REFERENCE` vencidas pelo mesmo fluxo de processamento das demais entradas. Cada transação MUST ser reprocessada por no máximo uma instância por vez. Se a referência ainda não existir, MUST incrementar as tentativas e reagendar com backoff exponencial `min(2^tentativas segundos, 5 minutos)`. O processamento de uma operação referenciável MUST antecipar o reprocessamento das pendências que a referenciam.

#### Scenario: BET chega depois do REFUND
- **WHEN** um `REFUND` está `PENDING_REFERENCE` e a `BET` referenciada é processada
- **THEN** o worker reprocessa o `REFUND`, que fica `PROCESSED` com 1 lançamento `CREDIT`
- **AND** o saldo final é igual ao saldo reconstruído pelo ledger

#### Scenario: Vários workers
- **WHEN** três instâncias executam o worker ao mesmo tempo sobre as mesmas pendências
- **THEN** cada pendência é aplicada no máximo uma vez

### Requirement: Expiração de pendências
Uma transação `PENDING_REFERENCE` MUST ser encerrada como `REJECTED` com `REFERENCE_NOT_FOUND`, publicando `WagerTransactionRejected`, quando atingir 10 tentativas ou 1 hora desde a criação, o que ocorrer primeiro. Ambos os limites MUST ser configuráveis.

#### Scenario: Referência nunca chega
- **WHEN** um `ROLLBACK` permanece `PENDING_REFERENCE` além do limite configurado
- **THEN** ele fica `REJECTED` com `REFERENCE_NOT_FOUND`, sem efeito no saldo, e o evento de rejeição é registrado

#### Scenario: Pendências sobrevivem a reinício
- **WHEN** o serviço é reiniciado com transações `PENDING_REFERENCE` e as referências chegam depois
- **THEN** as pendências são resolvidas após o reinício
