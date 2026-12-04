# Load test

`bun run test:load` (script: `test/load/run.ts`) against the compose stack.

## Environment

- MacBook (Apple M4 Pro, 12 cores), Docker via Colima (4 vCPU, 6 GB RAM for the VM).
- `docker compose up -d --build`: PostgreSQL 16.16, MiniStack 1.5.46, **3 application replicas** (Bun 1.4.5),
  pool of 10 connections per replica, `lock_timeout` 2 s. Outbox publisher, pending-reference worker and SQS
  consumer running in every replica.
- Load generator on the host, round-robin over the 3 replicas.

## Methodology

- 201 wallets opened with 100000.00 BRL: 200 cold wallets and 1 hot wallet.
- 5000 `POST /wagering/transactions` of 1.00 BRL with 50 concurrent clients:
  30% to the hot wallet (contention on one row lock), 70% spread across cold wallets;
  1 in 7 is a WIN, the rest BETs; every 10th request repeats an earlier one (idempotent replay).
- After the run: outbox gauges and `lock_conflicts_total` read from `/metrics` of every replica, and every
  wallet reconciled through `POST /wallets/:id/reconciliation`.

## Results (2026-12-03)

| Metric | Value |
|---|---|
| Throughput | ~998 req/s (5000 requests in 5.0 s) |
| Latency p50 / p95 / p99 / max | 31.8 / 171.4 / 316.2 / 732.4 ms |
| Status codes | 4500 × 201, 500 × 200 (replays) |
| 5xx error rate | 0.00% |
| `lock_conflicts_total` | none (no lock timeout, deadlock or serialization failure) |
| Outbox after 2 s | `outbox_pending 0`, `outbox_lag_seconds 0` |
| Reconciliation | 201/201 wallets consistent |

## Reading

- The hot wallet serializes on its row lock (by design): its requests queue in PostgreSQL, which explains
  the p95/p99 tail while p50 stays low. Cold wallets proceed in parallel.
- With 50 concurrent clients the queue on the hot wallet never exceeded `lock_timeout` (2 s). Pushing much
  harder on a single wallet would surface 503 + `Retry-After` (lock timeout) — safe and retryable, counted in
  `lock_conflicts_total{sqlstate="55P03"}`.
- Bottlenecks to expect at higher load: the single hot-row lock, connection pool size (3 × 10), and the
  outbox publisher holding a transaction during the SQS call. See ARCHITECTURE.md, "Scaling".
- This is a laptop + emulator measurement; absolute numbers say little about production, the relative
  behaviour (hot vs cold, no errors, consistency) is what matters.
