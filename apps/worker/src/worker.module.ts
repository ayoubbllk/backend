import { type DynamicModule, Module } from '@nestjs/common';
import { ServiceRequestDeadlines } from '@erp/modules/artisan';
import { InventoryModule } from '@erp/modules/inventory';
import { NotificationModule } from '@erp/modules/notification';
import { PlatformModule, type WorkerConfig } from '@erp/modules/platform';
import { ReportingModule } from '@erp/modules/reporting';
import { SalesModule } from '@erp/modules/sales';
import { Redis } from 'ioredis';
import { Maintenance } from './maintenance';
import { OutboxRelay } from './outbox-relay';
import { createQueues, QueueProcessors } from './queues';
import { QUEUE_CONNECTION, QUEUE_REGISTRY, WORKER_OPTIONS } from './tokens';

@Module({})
export class WorkerModule {
  static forRoot(config: WorkerConfig): DynamicModule {
    // Instance Redis des files : sans éviction, persistée. maxRetriesPerRequest: null est exigé par BullMQ.
    const connection = new Redis(config.REDIS_QUEUE_URL, { maxRetriesPerRequest: null, enableReadyCheck: true });
    const dataKey = Buffer.from(config.DATA_ENCRYPTION_KEY, 'base64');
    return {
      module: WorkerModule,
      imports: [
        PlatformModule.forRoot({
          database: { applicationName: 'worker', ops: { url: config.DATABASE_URL_WORKER, max: config.DB_POOL_WORKER_MAX } },
          redis: { cacheUrl: config.REDIS_CACHE_URL },
          cipher: { keys: new Map([[config.DATA_ENCRYPTION_KEY_VERSION, dataKey]]), currentVersion: config.DATA_ENCRYPTION_KEY_VERSION },
        }),
        InventoryModule,
        SalesModule,
        ReportingModule,
        NotificationModule,
      ],
      providers: [
        { provide: QUEUE_CONNECTION, useValue: connection },
        { provide: QUEUE_REGISTRY, useFactory: () => createQueues(connection) },
        {
          provide: WORKER_OPTIONS,
          useValue: { outboxBatchSize: config.OUTBOX_BATCH_SIZE, outboxPollMs: config.OUTBOX_POLL_MS, listenUrl: config.DATABASE_URL_WORKER },
        },
        Maintenance,
        ServiceRequestDeadlines,
        OutboxRelay,
        QueueProcessors,
      ],
    };
  }
}
