import { Database } from './database';

/**
 * CLI: `bun run migrate:up` / `bun run migrate:down [steps]`.
 * Uses MIGRATION_DATABASE_URL (schema owner) when set, else DATABASE_URL.
 */
async function main(): Promise<void> {
  const [direction, stepsArg] = process.argv.slice(2);
  const url = process.env.MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!url || (direction !== 'up' && direction !== 'down')) {
    console.error('usage: migrate.ts up|down [steps]  (requires MIGRATION_DATABASE_URL or DATABASE_URL)');
    process.exit(2);
  }
  const database = await Database.connect({ url, poolMax: 1, statementTimeoutMs: 0, applicationName: 'migrator' });
  try {
    const migrator = database.getMigrator();
    const applied = [];
    if (direction === 'up') {
      applied.push(...(await migrator.up()));
    } else if (stepsArg === 'all') {
      applied.push(...(await migrator.down({ to: 0 })));
    } else {
      // Each call reverts the most recent executed migration.
      for (let step = 0; step < Number.parseInt(stepsArg ?? '1', 10); step += 1) {
        applied.push(...(await migrator.down()));
      }
    }
    for (const migration of applied) {
      console.log(`${direction === 'up' ? 'applied' : 'reverted'} ${migration.name}`);
    }
    if (applied.length === 0) {
      console.log('nothing to do');
    }
  } finally {
    await database.close();
  }
}

await main();
