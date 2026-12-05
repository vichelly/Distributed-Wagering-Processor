# wallet Specification

## Purpose

Gerenciar wallets de jogadores e seu ledger auditável: abertura com crédito inicial, unicidade por jogador e moeda, saldo nunca negativo, versão monotônica e lançamentos imutáveis que explicam cada centavo do saldo.

## Requirements

### Requirement: Abertura de wallet
`POST /wallets` com `{ playerId, initialBalance }` MUST criar uma wallet com saldo igual a `initialBalance` e `version` igual a 1, respondendo 201 com `{ id, playerId, balance, version }`. `playerId` MUST ser um UUID e `initialBalance` MUST seguir o formato monetário (zero é permitido). Quando `initialBalance` for maior que zero, a mesma transação SQL MUST registrar uma transação interna `OPENING` com status `PROCESSED` e um único lançamento `CREDIT` no ledger com `balanceBefore = 0.00` e `balanceAfter = initialBalance`.

#### Scenario: Abertura com saldo inicial
- **WHEN** `POST /wallets` recebe `playerId` válido e `initialBalance` `"1000.00"` BRL
- **THEN** a resposta é 201 com `balance` `"1000.00"` BRL e `version` 1
- **AND** existe exatamente uma transação `OPENING` `PROCESSED` e um lançamento `CREDIT` de `"1000.00"` para a wallet

#### Scenario: Abertura com saldo zero
- **WHEN** `POST /wallets` recebe `initialBalance` `"0.00"` BRL
- **THEN** a resposta é 201 com `balance` `"0.00"`, `version` 1, nenhuma transação `OPENING` e nenhum lançamento

#### Scenario: Falha atômica na abertura
- **WHEN** qualquer escrita da abertura (wallet, transação OPENING, lançamento ou outbox) falha
- **THEN** nenhuma das escritas fica persistida

### Requirement: Uma wallet por jogador e moeda
O sistema MUST garantir, no schema do banco, no máximo uma wallet por par `(playerId, currency)`. Uma tentativa de criar a segunda MUST responder 409 com código `WALLET_ALREADY_EXISTS`, inclusive quando duas criações chegam simultaneamente em instâncias diferentes.

#### Scenario: Criação duplicada
- **WHEN** já existe wallet BRL para o jogador e chega outro `POST /wallets` para o mesmo jogador em BRL
- **THEN** a resposta é 409 `WALLET_ALREADY_EXISTS` e nada é alterado

#### Scenario: Criações simultâneas
- **WHEN** duas requisições de criação para o mesmo jogador e moeda chegam ao mesmo tempo
- **THEN** exatamente uma responde 201 e a outra 409 `WALLET_ALREADY_EXISTS`

#### Scenario: Moedas diferentes
- **WHEN** o jogador já tem wallet BRL e pede uma wallet USD
- **THEN** a wallet USD é criada com 201

### Requirement: Invariantes de saldo e versão
O saldo de uma wallet MUST nunca ser negativo, garantido também por constraint do banco. Toda alteração de saldo MUST gerar exatamente um lançamento no ledger na mesma transação SQL, e todo lançamento MUST corresponder a uma alteração de saldo. `version` MUST incrementar em exatamente 1 a cada alteração de saldo e MUST NOT mudar quando o saldo não muda. A moeda de qualquer movimentação MUST ser igual à moeda da wallet.

#### Scenario: Saldo negativo recusado pelo banco
- **WHEN** qualquer escrita tenta gravar saldo negativo em uma wallet, mesmo contornando a aplicação
- **THEN** o banco recusa a escrita por violação de constraint

#### Scenario: Versão acompanha o ledger
- **WHEN** uma wallet aberta com saldo passa por N movimentações que alteram saldo
- **THEN** `version` é `1 + N` e os lançamentos da wallet têm versões consecutivas sem buracos nem repetições

### Requirement: Ledger imutável e aritmeticamente consistente
Cada lançamento MUST registrar wallet, transação, direção (`DEBIT`/`CREDIT`), valor positivo, moeda, `balanceBefore`, `balanceAfter`, versão da wallet e data, e MUST satisfazer `balanceAfter = balanceBefore ± amount` — verificado na criação e por constraint do banco. Lançamentos MUST NOT ser alterados nem removidos: o banco MUST recusar `UPDATE`, `DELETE` e `TRUNCATE` na tabela do ledger, e o role da aplicação MUST NOT ter esses privilégios. Cada transação MUST produzir no máximo um lançamento por wallet. Ao final de cada transação SQL, o saldo da wallet MUST ser igual ao `balanceAfter` do seu lançamento mais recente.

#### Scenario: Tentativa de alterar o ledger
- **WHEN** um `UPDATE` ou `DELETE` é executado sobre um lançamento existente
- **THEN** o banco recusa a operação e o lançamento permanece inalterado

#### Scenario: Aritmética inválida
- **WHEN** um lançamento com `balanceBefore` `"100.00"`, `DEBIT` de `"30.00"` e `balanceAfter` `"80.00"` é gravado
- **THEN** a gravação é recusada

#### Scenario: Saldo divergente do último lançamento
- **WHEN** uma transação SQL tenta confirmar um saldo de wallet diferente do `balanceAfter` do lançamento mais recente
- **THEN** o commit é recusado

### Requirement: Consulta de wallet
`GET /wallets/:walletId` MUST responder 200 com `{ id, playerId, balance, version, createdAt, updatedAt }` ou 404 se a wallet não existir. `walletId` mal formado MUST responder 400.

#### Scenario: Wallet existente
- **WHEN** `GET /wallets/:walletId` é chamado para uma wallet existente
- **THEN** a resposta é 200 com saldo e versão atuais

#### Scenario: Wallet inexistente
- **WHEN** `GET /wallets/:walletId` é chamado com UUID que não existe
- **THEN** a resposta é 404

### Requirement: Ledger paginado com cursor estável
`GET /wallets/:walletId/ledger?cursor=&limit=` MUST devolver os lançamentos da wallet do mais recente para o mais antigo, com `limit` padrão 50 e máximo 200, e um `nextCursor` opaco (ou `null` ao fim). A paginação MUST ser estável sob inserções concorrentes: nenhum lançamento é repetido nem pulado entre páginas. Cursor inválido ou `limit` fora da faixa MUST responder 400; wallet inexistente MUST responder 404.

#### Scenario: Paginação completa
- **WHEN** uma wallet tem 120 lançamentos e o cliente pagina com `limit=50`
- **THEN** recebe páginas de 50, 50 e 20 lançamentos, nesta ordem, com `nextCursor` `null` na última

#### Scenario: Inserções durante a paginação
- **WHEN** novos lançamentos são criados entre a leitura da primeira e da segunda página
- **THEN** a segunda página continua exatamente de onde a primeira parou, sem repetir nem pular lançamentos antigos

#### Scenario: Cursor adulterado
- **WHEN** o cursor não é decodificável
- **THEN** a resposta é 400 `INVALID_PAYLOAD`
