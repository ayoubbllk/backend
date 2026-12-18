import { type DynamicModule, type INestApplicationContext, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { InventoryModule } from '@erp/modules/inventory';
import { NotificationModule } from '@erp/modules/notification';
import { loadConfig, PlatformModule, WorkerConfigSchema } from '@erp/modules/platform';
import { ReportingModule } from '@erp/modules/reporting';
import { SalesModule } from '@erp/modules/sales';

/**
 * Contexte réduit du worker pour les tests d'intégration : pool du rôle app_worker (seul
 * autorisé sur core.consumed_events), consommateurs et jobs planifiés appelés directement,
 * sans files BullMQ.
 */
@Module({})
class WorkerTestContext {
  static forRoot(imports: DynamicModule['imports']): DynamicModule {
    const config = loadConfig(WorkerConfigSchema);
    return {
      module: WorkerTestContext,
      imports: [
        PlatformModule.forRoot({
          database: { applicationName: 'worker-test', ops: { url: config.DATABASE_URL_WORKER, max: 2 } },
          redis: { cacheUrl: config.REDIS_CACHE_URL },
          cipher: { keys: new Map([[config.DATA_ENCRYPTION_KEY_VERSION, Buffer.from(config.DATA_ENCRYPTION_KEY, 'base64')]]), currentVersion: config.DATA_ENCRYPTION_KEY_VERSION },
        }),
        ...(imports ?? []),
      ],
    };
  }
}

export function createNotificationWorkerContext(): Promise<INestApplicationContext> {
  return NestFactory.createApplicationContext(WorkerTestContext.forRoot([NotificationModule]), { logger: false });
}

/** Agrégats de reporting : projection des ventes, photo du stock, performance des tournées. */
export function createReportingWorkerContext(): Promise<INestApplicationContext> {
  return NestFactory.createApplicationContext(WorkerTestContext.forRoot([InventoryModule, SalesModule, ReportingModule]), { logger: false });
}
