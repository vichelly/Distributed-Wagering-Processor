import { createApp } from './bootstrap';
import { loadConfig } from './shared/infrastructure/config/app-config';
import { appLogger } from './shared/infrastructure/observability/logger';

async function main(): Promise<void> {
  const config = loadConfig();
  const app = await createApp(config);
  await app.listen(config.PORT, '0.0.0.0');
  appLogger.info({ port: config.PORT }, 'wagering processor listening');
}

main().catch((error: unknown) => {
  appLogger.fatal({ err: error }, 'failed to start');
  process.exit(1);
});
