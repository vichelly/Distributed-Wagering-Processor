# wager-processing Specification

## Purpose

Processar operações de aposta (BET, WIN, LOSS, REFUND, ROLLBACK) enviadas por provedores de jogos, aplicando as regras de negócio de forma atômica e serializada por wallet, com resultados e códigos de falha estáveis e idênticos seja qual for o canal de entrada (HTTP, fila ou reprocessamento).

## Requirements

### Requirement: Contrato de submissão
`POST /wagering/transactions` MUST aceitar `{ providerId, externalTransactionId, playerId, walletId, roundId, gameId, kind, money, referenceExternalTransactionId? }` com header `Idempotency-Key` obrigatório. `kind` MUST ser um de `BET`, `WIN`, `LOSS`, `REFUND`, `ROLLBACK`; `OPENING` é interno e MUST ser rejeitado como payload inválido em qualquer canal. `referenceExternalTransactionId` MUST estar presente para `REFUND` e `ROLLBACK`, MAY estar presente para `WIN` e MUST estar ausente para `BET` e `LOSS`. Campos de texto MUST ser não vazios, sem espaços nas bordas e com no máximo 255 caracteres; `playerId` e `walletId` MUST ser UUIDs. Campos desconhecidos MUST ser rejeitados. Violações MUST responder 400 `INVALID_PAYLOAD` com detalhes por campo e MUST NOT persistir nada.

#### Scenario: Kind OPENING submetido externamente
- **WHEN** uma submissão chega com `kind` `OPENING`
- **THEN** a resposta é 400 `INVALID_PAYLOAD` e nenhuma transação é persistida

#### Scenario: REFUND sem referência
- **WHEN** um `REFUND` chega sem `referenceExternalTransactionId`
- **THEN** a resposta é 400 `INVALID_PAYLOAD`

#### Scenario: Valor numérico
- **WHEN** `money.amount` chega como número JSON `25`
- **THEN** a resposta é 400 `INVALID_PAYLOAD`

### Requirement: Resposta de processamento
O resultado de uma submissão MUST ser `{ transactionId, status, balance, failureCode?, idempotentReplay }`, em que `balance` é o saldo da wallet observado no momento do processamento (após a aplicação, ou o saldo vigente quando nada foi aplicado). O mapeamento de status HTTP MUST ser consistente em todos os endpoints:

| Situação | HTTP |
|---|---|
| Processada (primeira vez) | 201 |
| Replay de transação processada | 200 |
| Rejeitada por regra de negócio (inclusive replay) | 422 com `failureCode` |
| Aceita com referência pendente (inclusive replay) | 202 com header `Location` |
| Payload ou header inválido | 400 `INVALID_PAYLOAD` |
| Conflito de idempotência | 409 |
| Recurso consultado inexistente | 404 |
| Falha transitória de infraestrutura | 503 `INFRA_UNAVAILABLE` com header `Retry-After` |

Corpos de erro (400, 404, 409, 503 e 422 `WALLET_NOT_FOUND`) MUST seguir Problem Details (RFC 9457) com `type`, `title`, `status`, `detail`, `code` e `correlationId`. A rejeição por regra de negócio (422) MUST devolver o mesmo formato de resultado das demais respostas de submissão, com `status: REJECTED` e `failureCode`, pois a transação existe e é consultável.

#### Scenario: Banco indisponível
- **WHEN** o PostgreSQL está indisponível ou o lock da wallet não é obtido dentro do prazo
- **THEN** a resposta é 503 `INFRA_UNAVAILABLE` com `Retry-After` e nenhum efeito parcial fica persistido

### Requirement: Regras por kind
Uma transação aceita MUST ter os seguintes efeitos, todos na mesma transação SQL:
- `BET`: debita o valor da wallet e gera 1 lançamento `DEBIT`; se o saldo for insuficiente, MUST ser `REJECTED` com `INSUFFICIENT_FUNDS`.
- `WIN`: credita o valor e gera 1 lançamento `CREDIT`.
- `LOSS`: MUST ser `PROCESSED` sem alterar saldo, versão ou ledger.
- `REFUND`: credita o valor da `BET` referenciada e gera 1 lançamento `CREDIT`.
- `ROLLBACK`: aplica o inverso da direção da referência (ROLLBACK de `BET` credita; de `WIN` ou `REFUND` debita) e gera 1 lançamento na direção invertida.

Transações `REJECTED` MUST NOT alterar saldo nem gerar lançamento, mas MUST permanecer persistidas e consultáveis com seu `failureCode`.

#### Scenario: BET com saldo suficiente
- **WHEN** uma `BET` de `"25.00"` chega para uma wallet com `"1000.00"`
- **THEN** a resposta é 201 `PROCESSED` com `balance` `"975.00"` e existe 1 lançamento `DEBIT` de `"25.00"`

#### Scenario: BET com saldo insuficiente
- **WHEN** uma `BET` de `"150.00"` chega para uma wallet com `"100.00"`
- **THEN** a resposta é 422 `REJECTED` com `INSUFFICIENT_FUNDS`, `balance` `"100.00"`, e nenhum lançamento é criado

#### Scenario: LOSS
- **WHEN** uma `LOSS` chega para uma wallet com `"975.00"` e versão 2
- **THEN** a resposta é 201 `PROCESSED` com `balance` `"975.00"`, a versão continua 2 e nenhum lançamento é criado

#### Scenario: ROLLBACK de WIN
- **WHEN** um `ROLLBACK` referencia um `WIN` `PROCESSED` de `"50.00"` e a wallet tem `"200.00"`
- **THEN** a wallet é debitada para `"150.00"` com 1 lançamento `DEBIT`

### Requirement: Validação de wallet e moeda
O sistema MUST verificar que a wallet existe, pertence ao `playerId` informado e tem a mesma moeda de `money`. Wallet inexistente MUST responder 422 `WALLET_NOT_FOUND` sem persistir transação (não há wallet à qual associá-la). Jogador divergente MUST resultar em `REJECTED` `WALLET_PLAYER_MISMATCH` e moeda divergente em `REJECTED` `CURRENCY_MISMATCH`, ambos persistidos.

#### Scenario: Moeda divergente
- **WHEN** uma `BET` em USD chega para uma wallet BRL
- **THEN** a resposta é 422 `REJECTED` `CURRENCY_MISMATCH` e o saldo não muda

#### Scenario: Wallet de outro jogador
- **WHEN** o `playerId` do payload difere do dono da wallet
- **THEN** a resposta é 422 `REJECTED` `WALLET_PLAYER_MISMATCH`

### Requirement: Validação de referência
Quando há `referenceExternalTransactionId`, a referência MUST ser resolvida por `(providerId, referenceExternalTransactionId)` e validada nesta ordem, parando na primeira falha:
1. não existe → `PENDING_REFERENCE` (ver capacidade `pending-reference-resolution`); se a referência existe mas está `PENDING` ou `PENDING_REFERENCE`, a transação também fica `PENDING_REFERENCE`;
2. referência `REJECTED` ou `FAILED` → `REJECTED` `REFERENCE_NOT_PROCESSED`;
3. player, wallet, moeda ou rodada diferentes → `REJECTED` `REFERENCE_MISMATCH`;
4. kind não permitido (`REFUND` só referencia `BET`; `ROLLBACK` referencia `BET`, `WIN` ou `REFUND`; `WIN` só referencia `BET`) → `REJECTED` `REFERENCE_KIND_NOT_REVERSIBLE`;
5. para `REFUND`/`ROLLBACK`, valor diferente do da referência → `REJECTED` `REVERSAL_AMOUNT_MISMATCH` (reversão parcial fora de escopo);
6. referência já revertida → `REJECTED` `REFERENCE_ALREADY_REVERSED`;
7. reversão que deixaria saldo negativo → `REJECTED` `REVERSAL_INSUFFICIENT_FUNDS`, código distinto de `INSUFFICIENT_FUNDS`.

Uma transação MUST ser revertida no máximo uma vez no total, por `REFUND` ou `ROLLBACK` (interpretação mais restritiva que "uma vez por tipo", documentada, para impedir REFUND + ROLLBACK da mesma BET creditarem duas vezes). Essa unicidade MUST ser garantida no schema do banco, inclusive sob concorrência.

#### Scenario: REFUND de BET processada
- **WHEN** um `REFUND` de `"25.00"` referencia uma `BET` `PROCESSED` de `"25.00"` do mesmo provider, player, wallet, moeda e rodada
- **THEN** a resposta é 201 `PROCESSED`, a wallet é creditada em `"25.00"` e a transação registra a referência interna

#### Scenario: REFUND de WIN
- **WHEN** um `REFUND` referencia um `WIN`
- **THEN** a resposta é 422 `REJECTED` `REFERENCE_KIND_NOT_REVERSIBLE`

#### Scenario: Reversão de rodada diferente
- **WHEN** um `ROLLBACK` referencia uma `BET` de outra rodada
- **THEN** a resposta é 422 `REJECTED` `REFERENCE_MISMATCH`

#### Scenario: Valor de reversão diferente
- **WHEN** um `REFUND` de `"10.00"` referencia uma `BET` de `"25.00"`
- **THEN** a resposta é 422 `REJECTED` `REVERSAL_AMOUNT_MISMATCH`

#### Scenario: Segunda reversão
- **WHEN** uma `BET` já tem `REFUND` `PROCESSED` e chega um `ROLLBACK` (ou outro `REFUND` com outro id externo) para ela
- **THEN** a resposta é 422 `REJECTED` `REFERENCE_ALREADY_REVERSED` e o saldo não muda

#### Scenario: Reversões concorrentes
- **WHEN** dois `REFUND` diferentes da mesma `BET` são processados simultaneamente em instâncias distintas
- **THEN** exatamente um fica `PROCESSED` e o outro `REJECTED` `REFERENCE_ALREADY_REVERSED`, com um único crédito

#### Scenario: ROLLBACK de WIN já gasto
- **WHEN** um `ROLLBACK` de um `WIN` de `"50.00"` chega e a wallet tem `"20.00"`
- **THEN** a resposta é 422 `REJECTED` `REVERSAL_INSUFFICIENT_FUNDS`, o saldo continua `"20.00"` e a rejeição fica consultável

#### Scenario: Referência rejeitada
- **WHEN** um `REFUND` referencia uma `BET` `REJECTED`
- **THEN** a resposta é 422 `REJECTED` `REFERENCE_NOT_PROCESSED`

### Requirement: Ciclo de vida da transação
Toda transação MUST nascer `PENDING` e transitar apenas por: `PENDING → PROCESSED | REJECTED | PENDING_REFERENCE | FAILED` e `PENDING_REFERENCE → PROCESSED | REJECTED | FAILED`. `PROCESSED`, `REJECTED` e `FAILED` MUST ser terminais. `REJECTED` e `FAILED` MUST ter `failureCode`; os demais status MUST NOT ter — garantido por constraint do banco.

#### Scenario: Transação terminal
- **WHEN** uma transação `PROCESSED` é reapresentada por qualquer canal
- **THEN** seu status, saldo observado e lançamento permanecem inalterados

### Requirement: Unicidade da operação do provedor
O par `(providerId, externalTransactionId)` MUST ser único no schema do banco. Uma submissão com par já existente sob outra idempotency key MUST responder 409 `DUPLICATE_EXTERNAL_TRANSACTION` sem alterar nada.

#### Scenario: Mesmo id externo com outra chave
- **WHEN** `provider-a:tx-1` já existe e chega uma submissão com `externalTransactionId` `tx-1` e `Idempotency-Key` `outra-chave`
- **THEN** a resposta é 409 `DUPLICATE_EXTERNAL_TRANSACTION`

### Requirement: Concorrência por wallet
Alterações de saldo MUST ser serializadas por wallet em todas as instâncias, de modo que nenhuma regra seja avaliada sobre saldo desatualizado e nenhuma atualização se perca. Wallets diferentes MUST ser processadas em paralelo, sem lock global. A correção MUST valer com três ou mais instâncias e com HTTP e fila concorrendo pela mesma wallet, sem depender da ordenação ou deduplicação do broker.

#### Scenario: Duas BETs de 80.00 com saldo 100.00
- **WHEN** duas `BET` de `"80.00"` BRL com ids diferentes são processadas simultaneamente para uma wallet com `"100.00"` BRL
- **THEN** exatamente uma fica `PROCESSED` e a outra `REJECTED` `INSUFFICIENT_FUNDS`
- **AND** o saldo final é `"20.00"` BRL com exatamente um lançamento `DEBIT`
- **AND** nenhum retry posterior de qualquer das duas duplica o débito

#### Scenario: Múltiplas instâncias
- **WHEN** os cenários de concorrência são disparados distribuindo as requisições entre 3 instâncias da aplicação
- **THEN** os resultados são os mesmos de uma instância e o saldo final é igual ao saldo reconstruído pelo ledger

#### Scenario: Wallets distintas em paralelo
- **WHEN** operações em wallets diferentes são disparadas simultaneamente
- **THEN** todas são processadas e o tempo total é menor que a soma dos tempos sequenciais

### Requirement: Atomicidade
O registro da transação, a alteração de saldo e versão, o lançamento no ledger, o registro de inbox (entrada por fila) e os eventos de integração MUST ser confirmados juntos em uma única transação SQL, ou nenhum deles.

#### Scenario: Falha após o lançamento
- **WHEN** uma falha ocorre depois de gravar o lançamento e antes do commit
- **THEN** nenhuma das escritas fica persistida e a submissão pode ser repetida com sucesso

### Requirement: Mesmo processamento em todos os canais
HTTP, consumidor da fila e worker de pendências MUST executar exatamente as mesmas regras, validações, idempotência e controle de concorrência, diferindo apenas na tradução do resultado (status HTTP vs ack/retry/DLQ).

#### Scenario: Operação enviada por HTTP e depois pela fila
- **WHEN** uma operação é processada via HTTP e a mesma operação (mesma idempotency key e payload) chega depois pela fila
- **THEN** a mensagem é tratada como replay, sem novo efeito, e é confirmada na fila

### Requirement: Consulta de transações
`GET /wagering/transactions/:transactionId` e `GET /providers/:providerId/wagering/transactions/:externalTransactionId` MUST devolver a transação com `transactionId`, `providerId`, `externalTransactionId`, `walletId`, `playerId`, `roundId`, `gameId`, `kind`, `money`, `status`, `failureCode`, `referenceExternalTransactionId`, `balanceAfter`, `createdAt` e `processedAt`, ou 404 se não existir.

#### Scenario: Consulta por id externo
- **WHEN** `GET /providers/provider-a/wagering/transactions/tx-1` é chamado para uma transação existente
- **THEN** a resposta é 200 com o estado atual da transação

### Requirement: Ponto de extensão de identidade do provedor
A entrada HTTP MUST passar por um ponto de extensão de autenticação que, nesta entrega, aceita todas as requisições; a porta de identidade do provedor MUST existir para que uma implementação futura compare o provedor autenticado com o `providerId` do payload. Endpoints de health e métricas MUST permanecer abertos.

#### Scenario: Sem autenticação configurada
- **WHEN** uma submissão chega sem credenciais
- **THEN** ela é processada normalmente
