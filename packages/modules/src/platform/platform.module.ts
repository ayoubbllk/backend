import { type DynamicModule, Global, Module } from '@nestjs/common';
import { DocumentNumbering } from './application/document-numbering';
import { Settings } from './application/settings';
import { UnitOfWork } from './application/unit-of-work';
import { Database, DATABASE_OPTIONS, type DatabaseOptions } from './infrastructure/database';
import { FIELD_CIPHER_OPTIONS, FieldCipher, type FieldCipherOptions } from './infrastructure/field-cipher';
import { LOAD_MONITOR_OPTIONS, LoadMonitor, type LoadMonitorOptions } from './infrastructure/load-monitor';
import { Cache, REDIS_OPTIONS, type RedisOptions } from './infrastructure/redis';

export interface PlatformModuleOptions {
  readonly database: DatabaseOptions;
  readonly redis: RedisOptions;
  readonly cipher: FieldCipherOptions;
  readonly load?: LoadMonitorOptions;
}

/** Noyau partagé : transactions, outbox, idempotence, numérotation, paramètres, cache. */
@Global()
@Module({})
export class PlatformModule {
  static forRoot(options: PlatformModuleOptions): DynamicModule {
    const providers = [
      { provide: DATABASE_OPTIONS, useValue: options.database },
      { provide: REDIS_OPTIONS, useValue: options.redis },
      { provide: FIELD_CIPHER_OPTIONS, useValue: options.cipher },
      {
        provide: LOAD_MONITOR_OPTIONS,
        useValue: options.load ?? { eventLoopDelayThresholdMs: 100, poolWaitingThreshold: options.database.ops.max },
      },
      Database,
      Cache,
      FieldCipher,
      LoadMonitor,
      UnitOfWork,
      DocumentNumbering,
      Settings,
    ];
    return {
      module: PlatformModule,
      providers,
      exports: [Database, Cache, FieldCipher, LoadMonitor, UnitOfWork, DocumentNumbering, Settings],
    };
  }
}
