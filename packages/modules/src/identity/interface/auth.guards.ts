import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AppError, type Audience, type Locale, type RequestContext } from '@erp/kernel';
import type { FastifyRequest } from 'fastify';
import { type ApiSurfaceName, PERMISSION_KEY, PUBLIC_KEY, SURFACE_KEY } from '../../platform';
import { surfaceOf } from '../application/contexts';
import { PermissionResolver } from '../application/permission-resolver';
import { RevocationList } from '../application/revocation-list';
import { IDENTITY_OPTIONS, type IdentityOptions } from '../identity.options';
import { TokenService } from '../infrastructure/tokens';

const TOKEN_AUDIENCE: Partial<Record<ApiSurfaceName, Audience>> = { ERP: 'ERP', POS: 'POS', MOBILE: 'MOBILE', WEB: 'WEB' };

function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return Math.sign(diff);
  }
  return 0;
}

function headerLocale(request: FastifyRequest): Locale | null {
  const header = request.headers['accept-language'];
  const first = typeof header === 'string' ? header.split(',')[0]?.trim().slice(0, 2).toLowerCase() : undefined;
  return first === 'fr' || first === 'ar' || first === 'en' ? first : null;
}

/**
 * Chaîne de contrôle, étapes 1 et 2 : signature, expiration et audience du jeton,
 * session non révoquée, compte actif, puis construction du RequestContext
 * (utilisateur, société, agences autorisées, appareil, langue, trace).
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Agence choisie dans l'en-tête de l'ERP (ajout BigPod) : `x-branch-id` réduit le périmètre RLS
 * à cette seule agence, si elle fait partie des droits du compte. Sinon le périmètre reste entier.
 */
function activeBranch(request: FastifyRequest, audience: Audience, scope: '*' | readonly string[]): '*' | readonly string[] {
  if (audience !== 'ERP') return scope;
  const header = request.headers['x-branch-id'];
  if (typeof header !== 'string' || !UUID_RE.test(header)) return scope;
  const id = header.toLowerCase();
  if (scope === '*' || scope.includes(id)) return [id];
  return scope;
}

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly tokens: TokenService,
    private readonly revocations: RevocationList,
    private readonly permissions: PermissionResolver,
    @Inject(IDENTITY_OPTIONS) private readonly options: IdentityOptions,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(PUBLIC_KEY, targets)) return true;

    const surface = this.reflector.getAllAndOverride<ApiSurfaceName | undefined>(SURFACE_KEY, targets);
    const audience = surface ? TOKEN_AUDIENCE[surface] : undefined;
    if (!audience) {
      // Webhooks et routes système ont leur propre authentification (signature) ou sont publiques.
      throw new AppError('FORBIDDEN');
    }

    const request = context.switchToHttp().getRequest<FastifyRequest>();
    if (audience === 'MOBILE') {
      const appVersion = request.headers['x-app-version'];
      if (typeof appVersion !== 'string' || !/^\d+\.\d+\.\d+$/.test(appVersion) || compareVersions(appVersion, this.options.minMobileAppVersion) < 0) {
        throw new AppError('APP_VERSION_UNSUPPORTED', undefined, { minVersion: this.options.minMobileAppVersion });
      }
    }

    const authorization = request.headers.authorization;
    const token = typeof authorization === 'string' && authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : null;
    if (!token) throw new AppError('UNAUTHENTICATED');

    const claims = await this.tokens.verifyAccess(token, audience);
    if ((await this.revocations.isRevoked(claims.sid)) === true) throw new AppError('SESSION_REVOKED');

    const dbSurface = surfaceOf(audience);
    const state = await this.permissions.accessState(claims.sub, dbSurface);
    if (!state || state.status !== 'ACTIVE') throw new AppError('SESSION_REVOKED');

    const grants = await this.permissions.grants(claims.sub, claims.cid, audience, state.permissionsVersion, dbSurface);
    const ctx: RequestContext = {
      requestId: request.trace.requestId,
      traceId: request.trace.traceId,
      traceparent: request.trace.traceparent,
      actor: { kind: 'user', userId: claims.sub, sessionId: claims.sid, deviceId: claims.did },
      audience,
      surface: dbSurface,
      locale: headerLocale(request) ?? state.locale,
      companyId: claims.cid,
      branchIds: activeBranch(request, audience, grants.rlsBranches()),
      grants,
    };
    request.ctx = ctx;
    return true;
  }
}

/**
 * Étape 3 : la permission déclarée sur la route doit être détenue. Le périmètre
 * exact du document (agence, magasin) est vérifié ensuite par le use case.
 */
@Injectable()
export class PermissionGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const permission = this.reflector.getAllAndOverride<string | readonly string[] | undefined>(PERMISSION_KEY, [context.getHandler(), context.getClass()]);
    if (!permission) return true;
    const anyOf = typeof permission === 'string' ? [permission] : permission;
    const request = context.switchToHttp().getRequest<FastifyRequest>();
    if (!request.ctx) throw new AppError('UNAUTHENTICATED');
    if (!anyOf.some((p) => request.ctx!.grants.hasAnywhere(p))) throw new AppError('FORBIDDEN', undefined, { permission: anyOf.join(' | ') });
    return true;
  }
}
