import { Controller, type DynamicModule, Get, Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, DiscoveryModule, DiscoveryService, MetadataScanner, Reflector } from '@nestjs/core';
import { ArtisanModule } from '@erp/modules/artisan';
import { AuditModule } from '@erp/modules/audit';
import { CatalogModule } from '@erp/modules/catalog';
import { DistributionModule } from '@erp/modules/distribution';
import { EcommerceModule } from '@erp/modules/ecommerce';
import { FinanceModule } from '@erp/modules/finance';
import { AuthGuard, IdentityModule, PermissionGuard } from '@erp/modules/identity';
import { InventoryModule } from '@erp/modules/inventory';
import {
  type ApiConfig,
  APP_CONFIG,
  ApiSurface,
  PlatformModule,
  PriorityGuard,
  ProblemDetailsFilter,
  Public,
  RateLimitGuard,
  RoutePriority,
} from '@erp/modules/platform';
import { OrganizationModule } from '@erp/modules/organization';
import { PosModule } from '@erp/modules/pos';
import { PricingModule } from '@erp/modules/pricing';
import { PurchasingModule } from '@erp/modules/purchasing';
import { HrModule } from '@erp/modules/hr';
import { CrmModule } from '@erp/modules/crm';
import { NotificationModule } from '@erp/modules/notification';
import { ReportingModule } from '@erp/modules/reporting';
import { SalesModule } from '@erp/modules/sales';
import { HealthController } from './health.controller';
import { buildOpenApi } from './openapi';

export const API_VERSION = '1.0.0';

@ApiSurface('SYSTEM')
@Controller()
class OpenApiController {
  private document: Record<string, unknown> | null = null;

  constructor(
    private readonly discovery: DiscoveryService,
    private readonly scanner: MetadataScanner,
    private readonly reflector: Reflector,
  ) {}

  @Public()
  @Get('openapi.json')
  @RoutePriority('P4')
  spec(): Record<string, unknown> {
    this.document ??= buildOpenApi(this.discovery, this.scanner, this.reflector, API_VERSION);
    return this.document;
  }
}

@Module({})
export class AppModule {
  static forRoot(config: ApiConfig): DynamicModule {
    const dataKey = Buffer.from(config.DATA_ENCRYPTION_KEY, 'base64');
    return {
      module: AppModule,
      imports: [
        DiscoveryModule,
        PlatformModule.forRoot({
          database: {
            applicationName: 'api',
            ops: { url: config.DATABASE_URL_OPS, max: config.DB_POOL_OPS_MAX },
            shop: { url: config.DATABASE_URL_SHOP ?? config.DATABASE_URL_OPS, max: config.DB_POOL_SHOP_MAX },
            read: { url: config.DATABASE_URL_READ ?? config.DATABASE_URL_OPS, max: config.DB_POOL_READ_MAX },
            ...(config.DATABASE_URL_HR ? { hr: { url: config.DATABASE_URL_HR, max: config.DB_POOL_HR_MAX } } : {}),
          },
          redis: { cacheUrl: config.REDIS_CACHE_URL },
          cipher: { keys: new Map([[config.DATA_ENCRYPTION_KEY_VERSION, dataKey]]), currentVersion: config.DATA_ENCRYPTION_KEY_VERSION },
          load: { eventLoopDelayThresholdMs: config.SHED_EVENT_LOOP_DELAY_MS, poolWaitingThreshold: config.DB_POOL_OPS_MAX },
        }),
        IdentityModule.forRoot(
          {
            jwt: {
              privateKeyPem: config.JWT_PRIVATE_KEY,
              publicKeyPem: config.JWT_PUBLIC_KEY,
              keyId: config.JWT_KEY_ID,
              issuer: config.JWT_ISSUER,
              accessTtlSeconds: config.ACCESS_TOKEN_TTL_SECONDS,
            },
            refreshTtlSeconds: {
              ERP: config.REFRESH_TTL_ERP_HOURS * 3600,
              POS: config.REFRESH_TTL_DEVICE_DAYS * 86400,
              MOBILE: config.REFRESH_TTL_DEVICE_DAYS * 86400,
              WEB: config.REFRESH_TTL_WEB_DAYS * 86400,
            },
            argon2: { memoryKib: config.ARGON2_MEMORY_KIB, iterations: config.ARGON2_ITERATIONS, parallelism: config.ARGON2_PARALLELISM },
            cookieSecure: config.COOKIE_SECURE,
            minMobileAppVersion: config.MIN_MOBILE_APP_VERSION,
            logVerificationCodes: config.NODE_ENV !== 'production',
            smtp:
              config.SMTP_HOST && config.SMTP_USER && config.SMTP_PASSWORD
                ? {
                    host: config.SMTP_HOST,
                    port: config.SMTP_PORT,
                    user: config.SMTP_USER,
                    password: config.SMTP_PASSWORD,
                    from: config.MAIL_FROM ?? `BigPad <${config.SMTP_USER}>`,
                  }
                : undefined,
          },
          { controllers: true },
        ),
        OrganizationModule,
        AuditModule,
        CatalogModule,
        PricingModule,
        InventoryModule,
        PurchasingModule,
        DistributionModule,
        HrModule,
        ArtisanModule,
        NotificationModule,
        CrmModule,
        ReportingModule,
        FinanceModule,
        SalesModule,
        PosModule,
        EcommerceModule.forRoot({ shopCompanyId: config.SHOP_COMPANY_ID ?? null }),
      ],
      controllers: [HealthController, ...(config.NODE_ENV === 'production' ? [] : [OpenApiController])],
      providers: [
        { provide: APP_CONFIG, useValue: config },
        // Ordre de la chaîne de contrôle : délestage → jeton → permission → débit.
        { provide: APP_GUARD, useClass: PriorityGuard },
        { provide: APP_GUARD, useExisting: AuthGuard },
        { provide: APP_GUARD, useExisting: PermissionGuard },
        { provide: APP_GUARD, useClass: RateLimitGuard },
        { provide: APP_FILTER, useClass: ProblemDetailsFilter },
      ],
    };
  }
}

export { OpenApiController };
