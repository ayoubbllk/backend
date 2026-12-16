import { Inject, Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import type { Surface } from '@erp/kernel';
import { createKysely, createPool, type DB, pg, poolStats, type PoolStats } from '@erp/db';
import type { Kysely } from 'kysely';

export interface PoolConfig {
  readonly url: string;
  readonly max: number;
}

export interface DatabaseOptions {
  /** Écritures caisse / ERP / mobile — ou rôle worker dans le processus worker. */
  readonly ops: PoolConfig;
  /** Boutique publique (pool séparé). Par défaut : partage la configuration ops avec son propre pool. */
  readonly shop?: PoolConfig;
  /** Lectures lourdes (rapports, exports). */
  readonly read?: PoolConfig;
  /** Module RH : rôle hr_user, seul autorisé sur le schéma hr (cadrage §3). */
  readonly hr?: PoolConfig;
  readonly applicationName: string;
}

type PoolName = 'ops' | 'shop' | 'read' | 'hr';

export const DATABASE_OPTIONS = Symbol('DATABASE_OPTIONS');

/**
 * Accès aux pools PostgreSQL, un par surface. Les pools sont distincts même
 * lorsqu'ils pointent vers la même base : une saturation reste confinée.
 */
@Injectable()
export class Database implements OnModuleDestroy {
  private readonly logger = new Logger(Database.name);
  private readonly pools = new Map<PoolName, pg.Pool>();
  private readonly dbs = new Map<PoolName, Kysely<DB>>();

  constructor(@Inject(DATABASE_OPTIONS) options: DatabaseOptions) {
    const entries: Array<[PoolName, PoolConfig | undefined]> = [
      ['ops', options.ops],
      ['shop', options.shop],
      ['read', options.read],
      ['hr', options.hr],
    ];
    for (const [name, config] of entries) {
      if (!config) continue;
      const pool = createPool({
        connectionString: config.url,
        max: config.max,
        applicationName: `${options.applicationName}:${name}`,
        onError: (error) => this.logger.warn(`Connexion ${name} perdue : ${error.message}`),
      });
      this.pools.set(name, pool);
      this.dbs.set(name, createKysely(pool));
    }
  }

  /** Base d'écriture de la surface. Le worker et l'ERP utilisent le pool ops. */
  forSurface(surface: Surface): Kysely<DB> {
    if (surface === 'shop') return this.dbs.get('shop') ?? this.ops;
    return this.ops;
  }

  get ops(): Kysely<DB> {
    const db = this.dbs.get('ops');
    if (!db) throw new Error('Pool ops non configuré');
    return db;
  }

  /** Pool RH (hr_user) ; absent si DATABASE_URL_HR n'est pas configurée. */
  get hr(): Kysely<DB> | undefined {
    return this.dbs.get('hr');
  }

  /** Handle des lectures lourdes : base principale au départ, réplique ensuite. */
  get read(): Kysely<DB> {
    return this.dbs.get('read') ?? this.ops;
  }

  stats(): Record<string, PoolStats> {
    return Object.fromEntries([...this.pools].map(([name, pool]) => [name, poolStats(pool)]));
  }

  /** Requêtes en attente d'une connexion : signal de saturation pour le délestage. */
  waiting(surface: Surface): number {
    const name = surface === 'shop' && this.pools.has('shop') ? 'shop' : 'ops';
    return this.pools.get(name)?.waitingCount ?? 0;
  }

  async ping(): Promise<void> {
    await Promise.all([...this.pools.values()].map((pool) => pool.query('SELECT 1')));
  }

  async onModuleDestroy(): Promise<void> {
    await Promise.allSettled([...this.dbs.values()].map((db) => db.destroy()));
  }
}
