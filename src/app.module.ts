import { Module, type DynamicModule } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { LoggerModule } from 'nestjs-pino';
import { WageringModule } from './modules/wagering/wagering.module';
import { WalletModule } from './modules/wallet/wallet.module';
import { RepositoriesModule } from './repositories.module';
import type { AppConfig } from './shared/infrastructure/config/app-config';
import { HealthController } from './shared/infrastructure/http/health.controller';
import { ProblemDetailsFilter } from './shared/infrastructure/http/problem-details.filter';
import { InfrastructureModule } from './shared/infrastructure/infrastructure.module';
import { appLogger } from './shared/infrastructure/observability/logger';
import type { Database } from './shared/infrastructure/persistence/database';

@Module({})
export class AppModule {
  static register(config: AppConfig, overrides: { database?: Database } = {}): DynamicModule {
    return {
      module: AppModule,
      imports: [
        LoggerModule.forRoot({
          pinoHttp: {
            logger: appLogger,
            // Request/response lines only carry method, path and status — never bodies.
            serializers: {
              req: (req: { method: string; url: string }) => ({ method: req.method, url: req.url }),
              res: (res: { statusCode: number }) => ({ statusCode: res.statusCode }),
            },
            autoLogging: { ignore: (req) => req.url === '/metrics' || req.url?.startsWith('/health') === true },
            customLogLevel: (_req, res, err) => (err || res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info'),
          },
        }),
        InfrastructureModule.register(config, overrides),
        RepositoriesModule,
        WalletModule,
        WageringModule,
      ],
      controllers: [HealthController],
      providers: [{ provide: APP_FILTER, useClass: ProblemDetailsFilter }],
    };
  }
}
