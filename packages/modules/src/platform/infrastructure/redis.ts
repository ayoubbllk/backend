import { Inject, Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { Redis } from 'ioredis';

export interface RedisOptions {
  /** Instance de cache : éviction LRU autorisée, perte de clés sans conséquence. */
  readonly cacheUrl: string;
}

export const REDIS_OPTIONS = Symbol('REDIS_OPTIONS');

/**
 * Cache Redis. PostgreSQL reste la seule source de vérité : chaque accès tolère
 * l'indisponibilité de Redis et retombe sur la base. Redis en panne ne bloque
 * ni une vente ni une synchronisation.
 */
@Injectable()
export class Cache implements OnModuleDestroy {
  private readonly logger = new Logger(Cache.name);
  readonly client: Redis;
  private lastWarning = 0;

  constructor(@Inject(REDIS_OPTIONS) options: RedisOptions) {
    this.client = new Redis(options.cacheUrl, {
      lazyConnect: false,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      commandTimeout: 250,
      connectTimeout: 2_000,
      retryStrategy: (times) => Math.min(times * 200, 5_000),
    });
    this.client.on('error', (error) => this.warn(`Redis cache indisponible : ${error.message}`));
  }

  async get(key: string): Promise<string | null> {
    try {
      return await this.client.get(key);
    } catch (error) {
      this.warn(`Lecture cache ${key} ignorée : ${(error as Error).message}`);
      return null;
    }
  }

  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    try {
      await this.client.set(key, value, 'EX', ttlSeconds);
    } catch (error) {
      this.warn(`Écriture cache ${key} ignorée : ${(error as Error).message}`);
    }
  }

  async del(...keys: string[]): Promise<void> {
    if (keys.length === 0) return;
    try {
      await this.client.del(...keys);
    } catch (error) {
      this.warn(`Suppression cache ignorée : ${(error as Error).message}`);
    }
  }

  async exists(key: string): Promise<boolean | null> {
    try {
      return (await this.client.exists(key)) === 1;
    } catch {
      return null;
    }
  }

  /**
   * Fenêtre glissante (sorted set) : renvoie le nombre de hits dans la fenêtre
   * après ajout de celui-ci, ou null si Redis est indisponible.
   */
  async slidingWindowHit(key: string, windowSeconds: number): Promise<number | null> {
    const now = Date.now();
    try {
      const result = await this.client
        .multi()
        .zremrangebyscore(key, 0, now - windowSeconds * 1000)
        .zadd(key, now, `${now}:${Math.random().toString(36).slice(2)}`)
        .zcard(key)
        .expire(key, windowSeconds)
        .exec();
      const count = result?.[2]?.[1];
      return typeof count === 'number' ? count : null;
    } catch {
      return null;
    }
  }

  async ping(): Promise<boolean> {
    try {
      return (await this.client.ping()) === 'PONG';
    } catch {
      return false;
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.client.disconnect();
  }

  /** Un avertissement par minute au plus : une panne Redis ne doit pas noyer les logs. */
  private warn(message: string): void {
    const now = Date.now();
    if (now - this.lastWarning > 60_000) {
      this.lastWarning = now;
      this.logger.warn(message);
    }
  }
}
