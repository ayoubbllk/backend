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
 * Sans Redis, la limite n'est pas appliquée : la disponibilité de la vente passe
 * avant (les limites de Caddy et de l'anti-DDoS restent actives).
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
    const hits = await this.cache.slidingWindowHit(`rl:${route}:${subject}`, rule.windowSeconds);
    if (hits !== null && hits > rule.points) {
      throw new AppError('RATE_LIMITED', undefined, { retryAfterSeconds: rule.windowSeconds });
    }
    return true;
  }
}
