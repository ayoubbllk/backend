import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import type { DB } from './generated';

export type * from './generated';

// numeric (1700) et int8 (20) arrivent déjà en chaînes : jamais de flottant pour
// l'argent ni les quantités. `date` (1082) reste une chaîne AAAA-MM-JJ : aucune
// conversion de fuseau ne doit décaler une date métier.
pg.types.setTypeParser(pg.types.builtins.DATE, (value) => value);

export interface PoolOptions {
  readonly connectionString: string;
  /** Connexions maximales de ce processus vers PgBouncer. */
  readonly max: number;
  /** Nom visible dans pg_stat_activity : identifie le pool (ops, shop, worker…). */
  readonly applicationName: string;
  readonly connectionTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly onError?: (error: Error) => void;
}

export function createPool(options: PoolOptions): pg.Pool {
  const pool = new pg.Pool({
    connectionString: options.connectionString,
    max: options.max,
    application_name: options.applicationName,
    connectionTimeoutMillis: options.connectionTimeoutMs ?? 2_000,
    idleTimeoutMillis: options.idleTimeoutMs ?? 30_000,
    keepAlive: true,
  });
  // Une connexion inactive coupée par le serveur ne doit jamais faire tomber le processus.
  pool.on('error', (error) => options.onError?.(error));
  return pool;
}

export function createKysely(pool: pg.Pool): Kysely<DB> {
  return new Kysely<DB>({ dialect: new PostgresDialect({ pool }) });
}

export interface PoolStats {
  readonly total: number;
  readonly idle: number;
  readonly waiting: number;
}

export function poolStats(pool: pg.Pool): PoolStats {
  return { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount };
}

export { pg };
