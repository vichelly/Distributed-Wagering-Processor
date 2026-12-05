# observability Specification

## Purpose

Dar visibilidade operacional ao processador: logs estruturados correlacionáveis, métricas de negócio e de falha, e health checks que permitem ao orquestrador distinguir processo vivo de processo pronto.

## Requirements

### Requirement: Logs estruturados com contexto
Todos os logs MUST ser JSON de uma linha e, quando aplicável, MUST incluir `correlationId`, `messageId`, `transactionId`, `walletId` e `providerId`. O `correlationId` MUST vir do header `X-Correlation-Id` (ou ser gerado) na entrada HTTP e do `messageId` na fila, MUST ser devolvido no header de resposta e MUST ser propagado como `correlationId` dos eventos gerados. Logs MUST NOT conter credenciais, headers de autenticação nem payloads financeiros completos (apenas ids, kind, status e failureCode).

#### Scenario: Correlação ponta a ponta
- **WHEN** uma submissão HTTP chega com `X-Correlation-Id: abc`
- **THEN** os logs do processamento e os eventos gerados carregam `correlationId` `abc` e a resposta devolve o mesmo header

#### Scenario: Header de autorização
- **WHEN** uma requisição traz header `Authorization`
- **THEN** o valor não aparece em nenhum log

### Requirement: Métricas
`GET /metrics` MUST expor, em formato Prometheus, no mínimo: transações por kind, status, failureCode e canal; replays de idempotência e duplicatas de inbox; conflitos de idempotência; retries e mensagens enviadas à DLQ; conflitos de lock por código de erro; atraso e quantidade pendente da outbox; latência de processamento por kind e canal; e divergências de reconciliação. Identificadores de alta cardinalidade (wallet, transação, jogador) MUST NOT ser usados como labels.

#### Scenario: Contagem por status
- **WHEN** uma `BET` é processada e outra rejeitada por `INSUFFICIENT_FUNDS` via HTTP
- **THEN** `/metrics` mostra os respectivos contadores incrementados com labels de kind, status, failureCode e canal

### Requirement: Health checks
`GET /health/live` MUST responder 200 sempre que o processo estiver de pé, sem depender de serviços externos. `GET /health/ready` MUST responder 200 apenas quando o PostgreSQL e o SQS estiverem alcançáveis dentro de um timeout curto, e 503 caso contrário ou durante o encerramento. Ambos MUST dispensar autenticação.

#### Scenario: Banco fora
- **WHEN** o PostgreSQL está indisponível
- **THEN** `/health/live` responde 200 e `/health/ready` responde 503

#### Scenario: Encerramento
- **WHEN** a instância recebe `SIGTERM`
- **THEN** `/health/ready` passa a responder 503 antes de o consumidor parar
