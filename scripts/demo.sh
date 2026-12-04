#!/usr/bin/env bash
# Mandatory scenario of the challenge against a running stack:
# wallet with 100.00 BRL, two concurrent BETs of 80.00, reconciliation.
#
#   BASE_URL=http://localhost:3000 ./scripts/demo.sh
set -euo pipefail

BASE_URL="${BASE_URL:-http://localhost:3000}"
PLAYER_ID="$(uuidgen | tr 'A-Z' 'a-z')"

echo "== POST /wallets (100.00 BRL)"
WALLET=$(curl -fsS -X POST "$BASE_URL/wallets" -H 'content-type: application/json' \
  -d "{\"playerId\":\"$PLAYER_ID\",\"initialBalance\":{\"amount\":\"100.00\",\"currency\":\"BRL\"}}")
echo "$WALLET"
WALLET_ID=$(echo "$WALLET" | sed -E 's/.*"id":"([^"]+)".*/\1/')

bet() {
  local id="$1"
  curl -sS -o - -w ' -> HTTP %{http_code}\n' -X POST "$BASE_URL/wagering/transactions" \
    -H 'content-type: application/json' -H "Idempotency-Key: provider-a:$id" \
    -d "{\"providerId\":\"provider-a\",\"externalTransactionId\":\"$id\",\"playerId\":\"$PLAYER_ID\",\"walletId\":\"$WALLET_ID\",\"roundId\":\"round-1\",\"gameId\":\"fortune-chimp\",\"kind\":\"BET\",\"money\":{\"amount\":\"80.00\",\"currency\":\"BRL\"}}"
}

echo
echo "== two concurrent BETs of 80.00"
bet "bet-a-$PLAYER_ID" &
bet "bet-b-$PLAYER_ID" &
wait

echo
echo "== retry of the first BET (idempotent replay)"
bet "bet-a-$PLAYER_ID"

echo
echo "== GET /wallets/$WALLET_ID"
curl -fsS "$BASE_URL/wallets/$WALLET_ID"; echo

echo
echo "== GET /wallets/$WALLET_ID/ledger"
curl -fsS "$BASE_URL/wallets/$WALLET_ID/ledger"; echo

echo
echo "== POST /wallets/$WALLET_ID/reconciliation"
curl -fsS -X POST "$BASE_URL/wallets/$WALLET_ID/reconciliation"; echo
