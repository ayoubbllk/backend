import './interface/http/request';

export { PlatformModule, type PlatformModuleOptions } from './platform.module';
export {
  ApiConfigSchema,
  APP_CONFIG,
  BaseConfigSchema,
  WorkerConfigSchema,
  loadConfig,
  type ApiConfig,
  type BaseConfig,
  type WorkerConfig,
} from './config';
export { UnitOfWork, type TxContext, type UnitOfWorkOptions, type IdempotencyOptions } from './application/unit-of-work';
export { OutboxWriter, actorLabel, type OutboxPayload } from './application/outbox';
export { DocumentNumbering, DOCUMENT_TYPES, type DocumentType } from './application/document-numbering';
export { Settings } from './application/settings';
export {
  ACCOUNT_PROVISIONER,
  ARTISAN_ACCOUNTS,
  type AccountProvisioner,
  type ArtisanAccounts,
  type ShopAccountProfile,
} from './application/account-provisioning';
export { Database, type DatabaseOptions, type PoolConfig } from './infrastructure/database';
export { Cache, type RedisOptions } from './infrastructure/redis';
export { FieldCipher, type FieldCipherOptions } from './infrastructure/field-cipher';
export { LoadMonitor, type Priority, type LoadMonitorOptions } from './infrastructure/load-monitor';
export { canonicalJson, safeEqual, sha256Hex } from './infrastructure/hashing';
export { isRetryableDbError, sqlState, translateDbError } from './infrastructure/pg-errors';
export {
  ApiSurface,
  type ApiSurfaceName,
  Ctx,
  Doc,
  IdempotencyKey,
  IfMatch,
  PERMISSION_KEY,
  PRIORITY_KEY,
  Public,
  PUBLIC_KEY,
  RateLimit,
  type RateLimitRule,
  RequirePermission,
  ROUTE_DOC_KEY,
  RoutePriority,
  type RouteDoc,
  SURFACE_KEY,
  ZBody,
  ZParams,
  ZQuery,
} from './interface/http/decorators';
export { ZodPipe, zodIssues, type FieldIssue } from './interface/http/zod-pipe';
export { ProblemDetailsFilter, preferredLocale } from './interface/http/problem.filter';
export { PriorityGuard, RateLimitGuard } from './interface/http/guards';
export type { TraceInfo } from './interface/http/request';
export { assertAllowed, assertAllowedInBranch, notFound } from './application/authorization';
export { encodeCursor, decodeCursor } from './application/cursor';
export { likePattern } from './application/search';
