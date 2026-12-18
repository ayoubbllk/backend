import { Injectable, Logger } from '@nestjs/common';
import { AppError, type RequestContext } from '@erp/kernel';
import type { DB } from '@erp/db';
import { sql, type Transaction } from 'kysely';
import { Database } from '../infrastructure/database';
import { canonicalJson, sha256Hex } from '../infrastructure/hashing';
import { isRetryableDbError, translateDbError } from '../infrastructure/pg-errors';
import { OutboxWriter } from './outbox';

/** Transaction applicative : le seul moyen d'écrire en base. */
export interface TxContext {
  readonly db: Transaction<DB>;
  readonly ctx: RequestContext;
  readonly outbox: OutboxWriter;
}

export interface IdempotencyOptions {
  /** Clé fournie par le client (en-tête Idempotency-Key, identifiant d'opération). */
  readonly key: string;
  /** Use case : une même clé ne peut pas servir à deux opérations différentes. */
  readonly scope: string;
  /** Requête complète : même clé et corps différent ⇒ IDEMPOTENCY_KEY_REUSED. */
  readonly request: unknown;
}

export interface UnitOfWorkOptions {
  readonly idempotency?: IdempotencyOptions;
  readonly isolation?: 'read committed' | 'serializable';
  /** Nouvel essai sur interblocage / sérialisation. Par défaut : seulement si idempotent. */
  readonly retry?: boolean;
  readonly statementTimeoutMs?: number;
  readonly lockTimeoutMs?: number;
  /** Justification enregistrée par les triggers d'audit (app.reason). */
  readonly reason?: string;
  /** hr : pool du rôle hr_user (schéma hr) ; read : lectures lourdes (réplique quand elle existe). */
  readonly pool?: 'hr' | 'read';
}

const MAX_ATTEMPTS = 3;
const IDEMPOTENCY_TTL_HOURS = 24;

function branchScope(ctx: RequestContext): string {
  return ctx.branchIds === '*' ? '*' : ctx.branchIds.join(',');
}

function actorKey(ctx: RequestContext): string {
  if (ctx.actor.kind === 'system') return `system:${ctx.actor.job}`;
  return ctx.actor.deviceId ? `device:${ctx.actor.deviceId}` : `user:${ctx.actor.userId}`;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Une écriture métier = un use case = une transaction courte.
 *
 * Garanties : clé d'idempotence vérifiée et enregistrée dans la transaction même
 * (une requête concurrente avec la même clé attend le COMMIT, puis rejoue la
 * réponse stockée) ; contexte RLS et délais positionnés en SET LOCAL (compatible
 * PgBouncer en mode transaction) ; événements outbox écrits avant le COMMIT ;
 * nouvel essai automatique sur interblocage ou conflit de sérialisation ; erreurs
 * PostgreSQL traduites en erreurs métier.
 */
@Injectable()
export class UnitOfWork {
  private readonly logger = new Logger(UnitOfWork.name);

  constructor(private readonly database: Database) {}

  async run<T>(ctx: RequestContext, options: UnitOfWorkOptions, work: (tx: TxContext) => Promise<T>): Promise<T> {
    const retry = options.retry ?? options.idempotency !== undefined;
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.attempt(ctx, options, work);
      } catch (error) {
        if (retry && attempt < MAX_ATTEMPTS && isRetryableDbError(error)) {
          const delay = Math.round(25 * attempt + Math.random() * 75 * attempt);
          this.logger.warn(`Transaction rejouée (essai ${attempt + 1}/${MAX_ATTEMPTS}) après ${(error as { code?: string }).code}`);
          await sleep(delay);
          continue;
        }
        throw translateDbError(error);
      }
    }
  }

  private async attempt<T>(ctx: RequestContext, options: UnitOfWorkOptions, work: (tx: TxContext) => Promise<T>): Promise<T> {
    const db = options.pool === 'hr' ? this.hrDb() : options.pool === 'read' ? this.database.read : this.database.forSurface(ctx.surface);
    const statementTimeout = options.statementTimeoutMs ?? (ctx.surface === 'worker' ? 60_000 : 5_000);
    const lockTimeout = options.lockTimeoutMs ?? 2_000;

    return db
      .transaction()
      .setIsolationLevel(options.isolation ?? 'read committed')
      .execute(async (trx) => {
        await sql`
          SELECT set_config('app.company_id', ${ctx.companyId ?? ''}, true),
                 set_config('app.branch_ids', ${branchScope(ctx)}, true),
                 set_config('app.user_id', ${ctx.actor.kind === 'user' ? ctx.actor.userId : ''}, true),
                 set_config('app.request_id', ${ctx.requestId}, true),
                 set_config('app.reason', ${options.reason ?? ''}, true),
                 set_config('statement_timeout', ${String(statementTimeout)}, true),
                 set_config('lock_timeout', ${String(lockTimeout)}, true)`.execute(trx);

        const tx: TxContext = { db: trx, ctx, outbox: new OutboxWriter(ctx) };

        if (!options.idempotency) {
          const result = await work(tx);
          await tx.outbox.flush(trx);
          return result;
        }

        const { key, scope, request } = options.idempotency;
        const storageKey = `${scope}:${actorKey(ctx)}:${key}`;
        const requestHash = sha256Hex(canonicalJson(request));

        // Une transaction concurrente portant la même clé fait attendre cet INSERT
        // jusqu'à son COMMIT (index unique) : jamais deux exécutions de la même opération.
        const claimed = await trx
          .insertInto('core.idempotency_keys')
          .values({
            key: storageKey,
            scope,
            user_id: ctx.actor.kind === 'user' ? ctx.actor.userId : null,
            request_hash: requestHash,
            expires_at: sql<Date>`now() + make_interval(hours => ${IDEMPOTENCY_TTL_HOURS})`,
          })
          .onConflict((oc) => oc.column('key').doNothing())
          .returning('key')
          .executeTakeFirst();

        if (!claimed) {
          const stored = await trx
            .selectFrom('core.idempotency_keys')
            .select(['request_hash', 'response_body'])
            .where('key', '=', storageKey)
            .executeTakeFirstOrThrow();
          if (stored.request_hash !== requestHash) {
            throw new AppError('IDEMPOTENCY_KEY_REUSED', undefined, { scope });
          }
          return stored.response_body as T;
        }

        const result = await work(tx);
        await tx.outbox.flush(trx);
        await trx
          .updateTable('core.idempotency_keys')
          .set({ response_status: 200, response_body: JSON.stringify(result ?? null) })
          .where('key', '=', storageKey)
          .execute();
        return result;
      });
  }

  /** Lecture dans le périmètre RLS de l'appelant (même contexte qu'une écriture, sans outbox). */
  async read<T>(ctx: RequestContext, work: (db: Transaction<DB>) => Promise<T>, options: Pick<UnitOfWorkOptions, 'pool' | 'reason' | 'statementTimeoutMs'> = {}): Promise<T> {
    return this.run(ctx, options, ({ db }) => work(db));
  }

  private hrDb() {
    const db = this.database.hr;
    if (!db) throw new AppError('CONFIG_MISSING', 'Module RH non configuré : DATABASE_URL_HR (rôle hr_user) absente');
    return db;
  }
}
