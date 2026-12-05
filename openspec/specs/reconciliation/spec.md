# reconciliation Specification

## Purpose

Permitir verificar, sob demanda, que o saldo materializado de uma wallet é igual ao saldo reconstruído pelo seu ledger, sinalizando divergências sem nunca corrigi-las silenciosamente.

## Requirements

### Requirement: Reconciliação de wallet
`POST /wallets/:walletId/reconciliation` MUST responder 200 com `{ walletId, storedBalance, calculatedBalance, difference, consistent, checkedEntries }`, em que `calculatedBalance` é a soma dos créditos menos a soma dos débitos do ledger da wallet, `difference = storedBalance - calculatedBalance`, `checkedEntries` é o número de lançamentos considerados e `consistent` é verdadeiro somente se `difference` for zero e o `balanceAfter` do lançamento mais recente for igual ao saldo armazenado. Saldo e ledger MUST ser lidos em um mesmo snapshot consistente. Wallet inexistente MUST responder 404.

#### Scenario: Wallet consistente
- **WHEN** a reconciliação é pedida para uma wallet com saldo `"975.00"` e ledger de 42 lançamentos somando `"975.00"`
- **THEN** a resposta tem `consistent: true`, `difference` `"0.00"` e `checkedEntries` 42

#### Scenario: Reconciliação durante movimentações
- **WHEN** a reconciliação é pedida enquanto outras transações alteram a wallet
- **THEN** o resultado reflete um único momento consistente e informa `consistent: true`

### Requirement: Divergência sinalizada e nunca corrigida
Quando houver divergência, o sistema MUST registrar log de nível erro com `walletId`, incrementar a métrica de divergências, devolver `consistent: false` com a diferença, e MUST NOT alterar saldo nem ledger.

#### Scenario: Divergência detectada
- **WHEN** o saldo armazenado difere do saldo reconstruído
- **THEN** a resposta tem `consistent: false` com a diferença, o log de erro e a métrica são registrados, e nada é alterado
