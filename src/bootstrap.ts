import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app.module';
import type { AppConfig } from './shared/infrastructure/config/app-config';
import { correlationMiddleware } from './shared/infrastructure/http/correlation.middleware';
import type { Database } from './shared/infrastructure/persistence/database';

/** Builds the Nest application (used by main.ts and by tests that boot a real instance). */
export async function createApp(config: AppConfig, overrides: { database?: Database } = {}): Promise<NestExpressApplication> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule.register(config, overrides), {
    bufferLogs: true,
    bodyParser: false,
  });
  app.useLogger(app.get(Logger));
  // Correlation id must exist before any other middleware logs anything.
  app.use(correlationMiddleware);
  app.useBodyParser('json', { limit: '64kb' });
  app.set('trust proxy', false);
  app.disable('x-powered-by');
  app.enableShutdownHooks(['SIGTERM', 'SIGINT']);

  const openApi = new DocumentBuilder()
    .setTitle('Distributed Wagering Processor')
    .setDescription('Money is always a decimal string with 2 places, e.g. { "amount": "25.00", "currency": "BRL" }.')
    .setVersion('1.0')
    .build();
  SwaggerModule.setup('docs', app, () => SwaggerModule.createDocument(app, openApi));
  return app;
}
