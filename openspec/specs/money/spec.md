# money Specification

## Purpose

Representar valores monetários de forma exata em todas as camadas (contratos, domínio, persistência e eventos), sem aritmética de ponto flutuante, com escala fixa de 2 casas e proteção contra operações entre moedas diferentes.

## Requirements

### Requirement: Formato de dinheiro nos contratos
Todo valor monetário recebido ou devolvido pela API, pela fila ou nos eventos MUST ser representado como objeto `{ "amount": <string>, "currency": <string> }`, em que `amount` é uma string decimal não negativa com exatamente 2 casas decimais (ex.: `"25.00"`) e `currency` é um código ISO-4217 de 3 letras maiúsculas. Nenhum contrato, coluna, evento ou teste SHALL representar dinheiro como número de ponto flutuante.

#### Scenario: Valor válido aceito
- **WHEN** uma entrada traz `{ "amount": "25.00", "currency": "BRL" }`
- **THEN** o valor é aceito e qualquer resposta derivada o devolve como `"25.00"` e `"BRL"`

#### Scenario: Serialização sempre com 2 casas
- **WHEN** um saldo de vinte e cinco reais é devolvido em qualquer resposta ou evento
- **THEN** ele é serializado como `{ "amount": "25.00", "currency": "BRL" }`, nunca `"25"`, `"25.0"` ou `25`

### Requirement: Rejeição de entradas monetárias inválidas
O sistema MUST rejeitar como payload inválido qualquer `amount` que não seja uma string no formato estrito `^(0|[1-9][0-9]{0,14})\.[0-9]{2}$`, incluindo número JSON, `NaN`, `Infinity`, notação científica, string vazia, espaços, sinal, mais ou menos de 2 casas decimais e zeros à esquerda; e qualquer `currency` fora de `^[A-Z]{3}$`.

#### Scenario: Entradas inválidas
- **WHEN** `amount` é um de `25`, `"NaN"`, `"Infinity"`, `"1e3"`, `""`, `" 10.00"`, `"10"`, `"10.5"`, `"10.001"`, `"-5.00"`, `"+5.00"`, `"01.00"`
- **THEN** a entrada é rejeitada com o código `INVALID_PAYLOAD` e nenhum estado é alterado

#### Scenario: Moeda inválida
- **WHEN** `currency` é `"brl"`, `"BR"` ou `"REAL"`
- **THEN** a entrada é rejeitada com o código `INVALID_PAYLOAD`

### Requirement: Aritmética exata e imutável
Operações de soma, subtração e negação sobre valores monetários MUST ser exatas (sem erro de arredondamento em qualquer magnitude suportada) e MUST produzir um novo valor, sem alterar os operandos. Comparações (igualdade, menor que, zero, positivo, negativo) MUST considerar valor e moeda.

#### Scenario: Soma sem erro de ponto flutuante
- **WHEN** `"0.10"` e `"0.20"` BRL são somados
- **THEN** o resultado é exatamente `"0.30"` BRL

#### Scenario: Valores grandes
- **WHEN** `"999999999999999.99"` BRL é somado a `"0.01"` BRL e depois subtraído de `"0.01"` BRL
- **THEN** o resultado é exatamente `"999999999999999.99"` BRL

#### Scenario: Imutabilidade
- **WHEN** um valor `a` é usado em `a + b`
- **THEN** `a` continua com o valor original

### Requirement: Conflito de moeda
Qualquer operação ou comparação entre valores de moedas diferentes MUST falhar com erro de domínio de moeda divergente; o sistema SHALL tratar esse erro como rejeição de negócio `CURRENCY_MISMATCH` quando ele surgir do payload de uma transação.

#### Scenario: Soma entre moedas diferentes
- **WHEN** `"10.00"` BRL é somado a `"10.00"` USD
- **THEN** a operação falha com erro de moeda divergente e nenhum resultado é produzido

### Requirement: Persistência exata
Valores monetários MUST ser persistidos em colunas decimais exatas com escala 2 e moeda em coluna própria, e MUST ser reconstruídos a partir do banco sem passar por representação de ponto flutuante.

#### Scenario: Ida e volta ao banco
- **WHEN** o valor `"123456789012.34"` BRL é gravado e lido de volta
- **THEN** o valor lido é exatamente `"123456789012.34"` BRL
