import { Body, createParamDecorator, type ExecutionContext, Param, Query, SetMetadata } from '@nestjs/common';
import { AppError, isUuidV7, type RequestContext } from '@erp/kernel';
import type { FastifyRequest } from 'fastify';
import type { z } from 'zod';
import type { Priority } from '../../infrastructure/load-monitor';
import { ZodPipe } from './zod-pipe';

/** Surface d'API : audience de jeton acceptée et pool de connexions utilisé. */
export type ApiSurfaceName = 'ERP' | 'POS' | 'MOBILE' | 'WEB' | 'WEBHOOK' | 'SYSTEM';

export const SURFACE_KEY = 'erp:surface';
export const PUBLIC_KEY = 'erp:public';
export const PERMISSION_KEY = 'erp:permission';
export const PRIORITY_KEY = 'erp:priority';
export const RATE_LIMIT_KEY = 'erp:rate-limit';
export const ROUTE_DOC_KEY = 'erp:route-doc';

export const ApiSurface = (surface: ApiSurfaceName) => SetMetadata(SURFACE_KEY, surface);

/** Route accessible sans jeton (connexion, catalogue public, sondes). */
export const Public = () => SetMetadata(PUBLIC_KEY, true);

/**
 * Permission exigée par la route. Le guard vérifie que l'utilisateur la détient ;
 * le use case vérifie ensuite le périmètre exact du document (agence, magasin).
 * Une liste signifie « l'une de ces permissions » (ex. lecture RH ou validation des congés).
 */
export const RequirePermission = (permission: string | readonly string[]) => SetMetadata(PERMISSION_KEY, permission);

/** Priorité de délestage : P0 jamais délesté, P4 en premier. */
export const RoutePriority = (priority: Priority) => SetMetadata(PRIORITY_KEY, priority);

export interface RateLimitRule {
  readonly points: number;
  readonly windowSeconds: number;
  readonly by: 'ip' | 'user';
}
export const RateLimit = (rule: RateLimitRule) => SetMetadata(RATE_LIMIT_KEY, rule);

/** Documentation OpenAPI d'une route, alimentée par les mêmes schémas Zod que la validation. */
export interface RouteDoc {
  summary?: string;
  body?: z.ZodType;
  query?: z.ZodType;
  params?: z.ZodType;
  response?: z.ZodType;
  status?: number;
  idempotent?: boolean;
  ifMatch?: boolean;
}

function mergeRouteDoc(target: object, key: string | symbol | undefined, patch: Partial<RouteDoc>): void {
  if (key === undefined) return;
  const handler = (target as Record<string | symbol, unknown>)[key] as object;
  const current = (Reflect.getMetadata(ROUTE_DOC_KEY, handler) as RouteDoc | undefined) ?? {};
  Reflect.defineMetadata(ROUTE_DOC_KEY, { ...current, ...patch }, handler);
}

export function Doc(doc: Pick<RouteDoc, 'summary' | 'response' | 'status'>): MethodDecorator {
  return (target, key) => mergeRouteDoc(target, key, doc);
}

/** Corps validé par un schéma Zod strict (champs inconnus refusés). */
export function ZBody(schema: z.ZodType): ParameterDecorator {
  return (target, key, index) => {
    Body(new ZodPipe(schema, 'body'))(target, key, index);
    mergeRouteDoc(target, key, { body: schema });
  };
}

export function ZQuery(schema: z.ZodType): ParameterDecorator {
  return (target, key, index) => {
    Query(new ZodPipe(schema, 'query'))(target, key, index);
    mergeRouteDoc(target, key, { query: schema });
  };
}

export function ZParams(schema: z.ZodType): ParameterDecorator {
  return (target, key, index) => {
    Param(new ZodPipe(schema, 'params'))(target, key, index);
    mergeRouteDoc(target, key, { params: schema });
  };
}

/** Contexte de la requête authentifiée (construit par le guard d'authentification). */
export const Ctx = createParamDecorator((_data: unknown, context: ExecutionContext): RequestContext => {
  const request = context.switchToHttp().getRequest<FastifyRequest>();
  if (!request.ctx) throw new AppError('UNAUTHENTICATED');
  return request.ctx;
});

const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{16,128}$/;

const IdempotencyHeader = createParamDecorator((options: { uuidV7: boolean }, context: ExecutionContext): string => {
  const value = context.switchToHttp().getRequest<FastifyRequest>().headers['idempotency-key'];
  if (typeof value !== 'string' || !IDEMPOTENCY_KEY.test(value) || (options.uuidV7 && !isUuidV7(value))) {
    throw new AppError('VALIDATION_FAILED', 'En-tête Idempotency-Key absent ou invalide', {
      errors: [
        {
          path: 'headers.idempotency-key',
          message: options.uuidV7 ? 'UUIDv7 attendu' : '16 à 128 caractères [A-Za-z0-9_-]',
          code: 'invalid',
        },
      ],
    });
  }
  return value;
});

/** En-tête Idempotency-Key, obligatoire sur tout POST qui touche au stock ou à l'argent. */
export function IdempotencyKey(options: { uuidV7?: boolean } = {}): ParameterDecorator {
  return (target, key, index) => {
    mergeRouteDoc(target, key, { idempotent: true });
    IdempotencyHeader({ uuidV7: options.uuidV7 ?? false })(target, key, index);
  };
}

const IfMatchHeader = createParamDecorator((_data: unknown, context: ExecutionContext): number => {
  const value = context.switchToHttp().getRequest<FastifyRequest>().headers['if-match'];
  const match = typeof value === 'string' ? /^(?:W\/)?"(\d+)"$/.exec(value.trim()) : null;
  if (!match?.[1]) throw new AppError('PRECONDITION_FAILED');
  return Number(match[1]);
});

/** Version attendue (ETag) : `If-Match` obligatoire sur toute modification d'une fiche éditable. */
export function IfMatch(): ParameterDecorator {
  return (target, key, index) => {
    mergeRouteDoc(target, key, { ifMatch: true });
    IfMatchHeader()(target, key, index);
  };
}
