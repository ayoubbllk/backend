import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AppError } from '@erp/kernel';
import type { FastifyRequest } from 'fastify';
import { Cache } from '../../infrastructure/redis';
import { LoadMonitor, type Priority } from '../../infrastructure/load-monitor';
import { PRIORITY_KEY, RATE_LIMIT_KEY, type RateLimitRule, SURFACE_KEY, type ApiSurfaceName } from './decorators';

/** Délestage : refuse en premier le trafic le moins prioritaire quand le service sature. */
@Injectable()
export class PriorityGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly load: LoadMonitor,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const targets = [context.getHandler(), context.getClass()];
    const priority = this.reflector.getAllAndOverride<Priority | undefined>(PRIORITY_KEY, targets) ?? 'P2';
    const surface = this.reflector.getAllAndOverride<ApiSurfaceName | undefined>(SURFACE_KEY, targets);
    if (this.load.shouldShed(priority, surface === 'WEB' ? 'shop' : 'ops')) {
      throw new AppError('SERVICE_OVERLOADED', undefined, { retryAfterSeconds: priority === 'P1' ? 1 : 5 });
    }
    return true;
  }
}

/**
 * Limite de débit en fenêtre glissante (Redis), par IP ou par utilisateur.
 * Sans Redis, la limite est comptée en mémoire (par serveur) : la vente reste
 * disponible et la connexion garde une limite d’essais.
 */
@Injectable()
export class RateLimitGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly cache: Cache,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const rule = this.reflector.get<RateLimitRule | undefined>(RATE_LIMIT_KEY, context.getHandler());
    if (!rule) return true;
    const request = context.switchToHttp().getRequest<FastifyRequest>();
    const subject = rule.by === 'user' && request.ctx?.actor.kind === 'user' ? `u:${request.ctx.actor.userId}` : `ip:${request.ip}`;
    const route = `${context.getClass().name}.${context.getHandler().name}`;
    const key = `rl:${route}:${subject}`;
    // Redis indisponible : comptage en mémoire de ce serveur, pour que la
    // connexion et les codes gardent une limite d'essais.
    const hits = (await this.cache.slidingWindowHit(key, rule.windowSeconds)) ?? this.localHit(key, rule.windowSeconds);
    if (hits > rule.points) {
      throw new AppError('RATE_LIMITED', undefined, { retryAfterSeconds: rule.windowSeconds });
    }
    return true;
  }

  private readonly local = new Map<string, number[]>();

  /** Fenêtre glissante en mémoire (secours sans Redis), bornée en taille. */
  private localHit(key: string, windowSeconds: number): number {
    const now = Date.now();
    const from = now - windowSeconds * 1000;
    const hits = (this.local.get(key) ?? []).filter((t) => t > from);
    hits.push(now);
    this.local.set(key, hits);
    if (this.local.size > 10_000) {
      for (const [k, v] of this.local) {
        if (!v.some((t) => t > from)) this.local.delete(k);
      }
      if (this.local.size > 10_000) this.local.clear();
    }
    return hits.length;
  }
}
