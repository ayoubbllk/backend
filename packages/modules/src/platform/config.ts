import { z } from 'zod';

const PostgresUrl = z
  .string()
  .regex(/^postgres(ql)?:\/\//, 'URL PostgreSQL attendue (postgres://…)');
const RedisUrl = z.string().regex(/^rediss?:\/\//, 'URL Redis attendue (redis://…)');
const csv = z
  .string()
  .default('')
  .transform((v) => v.split(',').map((s) => s.trim()).filter(Boolean));
const bool = z.enum(['true', 'false']).transform((v) => v === 'true');

/** Variables communes à l'API et au worker. */
export const BaseConfigSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  REDIS_CACHE_URL: RedisUrl,
  REDIS_QUEUE_URL: RedisUrl,
  /** Clé maître AES-256-GCM des colonnes *_enc (base64, 32 octets), hors base. */
  DATA_ENCRYPTION_KEY: z
    .string()
    .refine((v) => Buffer.from(v, 'base64').length === 32, 'DATA_ENCRYPTION_KEY : 32 octets encodés en base64'),
  DATA_ENCRYPTION_KEY_VERSION: z.coerce.number().int().min(1).default(1),
});

export const ApiConfigSchema = BaseConfigSchema.extend({
  HTTP_HOST: z.string().default('0.0.0.0'),
  HTTP_PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  TRUST_PROXY: bool.default(false),
  /** Pool caisse + ERP + mobile + webhooks (rôle api_user). */
  DATABASE_URL_OPS: PostgresUrl,
  DB_POOL_OPS_MAX: z.coerce.number().int().min(1).max(100).default(12),
  /** Pool boutique publique, séparé : une rafale web n'affame jamais la caisse. */
  DATABASE_URL_SHOP: PostgresUrl.optional(),
  DB_POOL_SHOP_MAX: z.coerce.number().int().min(1).max(100).default(4),
  /** Lectures lourdes (rapports, exports) : base principale puis réplique, sans changer le code. */
  DATABASE_URL_READ: PostgresUrl.optional(),
  DB_POOL_READ_MAX: z.coerce.number().int().min(1).max(50).default(2),
  /** Module RH (rôle hr_user, seul autorisé sur le schéma hr). Sans elle, les écrans RH répondent CONFIG_MISSING. */
  DATABASE_URL_HR: PostgresUrl.optional(),
  DB_POOL_HR_MAX: z.coerce.number().int().min(1).max(20).default(3),
  JWT_PRIVATE_KEY: z.string().min(1).describe('Clé privée EC P-256 (PEM, ou PEM encodé en base64)'),
  JWT_PUBLIC_KEY: z.string().min(1),
  JWT_KEY_ID: z.string().min(1).default('k1'),
  JWT_ISSUER: z.string().min(1).default('erp-api'),
  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(900),
  REFRESH_TTL_ERP_HOURS: z.coerce.number().int().min(1).max(72).default(12),
  REFRESH_TTL_DEVICE_DAYS: z.coerce.number().int().min(1).max(90).default(30),
  REFRESH_TTL_WEB_DAYS: z.coerce.number().int().min(1).max(90).default(30),
  ARGON2_MEMORY_KIB: z.coerce.number().int().min(19_456).default(19_456),
  ARGON2_ITERATIONS: z.coerce.number().int().min(2).default(2),
  ARGON2_PARALLELISM: z.coerce.number().int().min(1).default(1),
  COOKIE_SECURE: bool.default(true),
  CORS_ORIGINS_ERP: csv,
  CORS_ORIGINS_SHOP: csv,
  MIN_MOBILE_APP_VERSION: z.string().regex(/^\d+\.\d+\.\d+$/).default('1.0.0'),
  /**
   * Envoi des e-mails (codes d'inscription, mot de passe oublié, invitations).
   * Absent : les codes sont seulement écrits dans les logs (développement).
   * Gmail : smtp.gmail.com, port 465, mot de passe d'application Google.
   */
  SMTP_HOST: z.string().min(1).optional(),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(465),
  SMTP_USER: z.string().min(1).optional(),
  SMTP_PASSWORD: z.string().min(1).optional(),
  /** Expéditeur affiché, ex. « BigPad <noreply@bigpad.dz> » ; par défaut SMTP_USER. */
  MAIL_FROM: z.string().min(3).optional(),
  /** Société exposée par la boutique publique (catalogue des visiteurs). */
  SHOP_COMPANY_ID: z.uuid().optional(),
  /** Délestage : latence de boucle d'événements (p99, ms) au-delà de laquelle P2+ est refusé. */
  SHED_EVENT_LOOP_DELAY_MS: z.coerce.number().int().min(10).default(100),
});

export const WorkerConfigSchema = BaseConfigSchema.extend({
  /** Rôle worker_user (BYPASSRLS) : agrège toutes sociétés confondues. */
  DATABASE_URL_WORKER: PostgresUrl,
  DB_POOL_WORKER_MAX: z.coerce.number().int().min(1).max(50).default(4),
  OUTBOX_BATCH_SIZE: z.coerce.number().int().min(1).max(1000).default(200),
  OUTBOX_POLL_MS: z.coerce.number().int().min(100).default(500),
  HEALTH_PORT: z.coerce.number().int().min(1).max(65535).default(3001),
});

export type BaseConfig = z.infer<typeof BaseConfigSchema>;
export type ApiConfig = z.infer<typeof ApiConfigSchema>;
export type WorkerConfig = z.infer<typeof WorkerConfigSchema>;

/**
 * Lit et valide l'environnement au démarrage : une variable manquante empêche
 * le démarrage au lieu de provoquer une erreur plus tard.
 */
export function loadConfig<S extends z.ZodType>(schema: S, env: NodeJS.ProcessEnv = process.env): z.infer<S> {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  - ${i.path.join('.') || '(racine)'} : ${i.message}`);
    throw new Error(`Configuration invalide :\n${lines.join('\n')}`);
  }
  return parsed.data;
}

export const APP_CONFIG = Symbol('APP_CONFIG');
