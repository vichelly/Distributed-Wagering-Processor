/**
 * Load test: `bun run test:load` against a running stack (default: the 3 compose replicas).
 *
 *   LOAD_TARGETS=http://localhost:3000,http://localhost:3001,http://localhost:3002 \
 *   LOAD_REQUESTS=5000 LOAD_CONCURRENCY=50 LOAD_HOT_RATIO=0.3 bun run test:load
 *
 * Mix: a pool of cold wallets plus one hot wallet that receives LOAD_HOT_RATIO of the
 * BETs (contention on a single row lock). Every 10th request is a retry of an earlier
 * one (idempotent replay). At the end, every wallet is reconciled.
 */
const targets = (process.env.LOAD_TARGETS ?? 'http://localhost:3000,http://localhost:3001,http://localhost:3002').split(',');
const totalRequests = Number.parseInt(process.env.LOAD_REQUESTS ?? '5000', 10);
const concurrency = Number.parseInt(process.env.LOAD_CONCURRENCY ?? '50', 10);
const coldWallets = Number.parseInt(process.env.LOAD_COLD_WALLETS ?? '200', 10);
const hotRatioPercent = Number.parseInt(process.env.LOAD_HOT_PERCENT ?? '30', 10);

interface WalletRef {
  readonly walletId: string;
  readonly playerId: string;
}

const pick = <T>(items: readonly T[], index: number): T => items[index % items.length] as T;

async function post(url: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
}

async function openWallet(index: number, amount: string): Promise<WalletRef> {
  const playerId = Bun.randomUUIDv7();
  const response = await post(`${pick(targets, index)}/wallets`, { playerId, initialBalance: { amount, currency: 'BRL' } });
  const body = (await response.json()) as { id: string };
  return { walletId: body.id, playerId };
}

function percentile(sorted: readonly number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? 0;
}

async function metric(name: string): Promise<string> {
  const lines = await Promise.all(
    targets.map(async (target) => {
      const text = await fetch(`${target}/metrics`).then((r) => r.text());
      return text.split('\n').filter((line) => line.startsWith(name));
    }),
  );
  return lines.flat().join('\n') || '(none)';
}

console.log(`targets=${targets.length} requests=${totalRequests} concurrency=${concurrency} cold=${coldWallets} hot%=${hotRatioPercent}`);
const cold = await Promise.all(Array.from({ length: coldWallets }, (_, i) => openWallet(i, '100000.00')));
const hot = await openWallet(0, '100000.00');

const latencies: number[] = [];
const statuses = new Map<number, number>();
const sent: { body: unknown; key: string }[] = [];
let next = 0;

async function worker(): Promise<void> {
  while (next < totalRequests) {
    const index = next++;
    let body: unknown;
    let key: string;
    const previous = sent.length > 0 && index % 10 === 9 ? sent[index % sent.length] : undefined;
    if (previous) {
      ({ body, key } = previous);
    } else {
      const wallet = index % 100 < hotRatioPercent ? hot : pick(cold, index);
      const externalTransactionId = `load-${index}-${Bun.randomUUIDv7()}`;
      body = {
        providerId: 'load',
        externalTransactionId,
        playerId: wallet.playerId,
        walletId: wallet.walletId,
        roundId: `round-${index}`,
        gameId: 'load-game',
        kind: index % 7 === 0 ? 'WIN' : 'BET',
        money: { amount: '1.00', currency: 'BRL' },
      };
      key = `load:${externalTransactionId}`;
      sent.push({ body, key });
    }
    const started = performance.now();
    const response = await post(`${pick(targets, index)}/wagering/transactions`, body, { 'Idempotency-Key': key });
    await response.arrayBuffer();
    latencies.push(performance.now() - started);
    statuses.set(response.status, (statuses.get(response.status) ?? 0) + 1);
  }
}

const started = performance.now();
await Promise.all(Array.from({ length: concurrency }, () => worker()));
const elapsedSeconds = (performance.now() - started) / 1000;

latencies.sort((a, b) => a - b);
const errors = [...statuses.entries()].filter(([status]) => status >= 500).reduce((sum, [, count]) => sum + count, 0);
console.log(`\nthroughput: ${(totalRequests / elapsedSeconds).toFixed(1)} req/s over ${elapsedSeconds.toFixed(1)} s`);
console.log(`latency ms: p50=${percentile(latencies, 50).toFixed(1)} p95=${percentile(latencies, 95).toFixed(1)} p99=${percentile(latencies, 99).toFixed(1)} max=${(latencies.at(-1) ?? 0).toFixed(1)}`);
console.log(`status codes: ${JSON.stringify(Object.fromEntries(statuses))}`);
console.log(`error rate (5xx): ${((errors / totalRequests) * 100).toFixed(2)}%`);
console.log(`\nlock conflicts:\n${await metric('lock_conflicts_total')}`);

// Let the outbox drain and report lag, then reconcile every wallet.
await Bun.sleep(2000);
console.log(`\noutbox:\n${await metric('outbox_pending')}\n${await metric('outbox_lag_seconds')}`);
let inconsistent = 0;
for (const [i, wallet] of [hot, ...cold].entries()) {
  const report = (await post(`${pick(targets, i)}/wallets/${wallet.walletId}/reconciliation`, {}).then((r) => r.json())) as { consistent: boolean };
  if (!report.consistent) inconsistent += 1;
}
console.log(`\nreconciliation: ${coldWallets + 1 - inconsistent}/${coldWallets + 1} wallets consistent`);
process.exit(inconsistent === 0 ? 0 : 1);
