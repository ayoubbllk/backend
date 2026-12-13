import { AppError, type RequestContext, type ScopeTarget } from '@erp/kernel';

/**
 * Contrôle de périmètre fait par le use case sur le document lui-même (agence,
 * magasin, entrepôt). Hors périmètre ⇒ 404 : on ne révèle pas l'existence.
 */
export function assertAllowed(ctx: RequestContext, permission: string, target: ScopeTarget): void {
  if (!ctx.grants.allows(permission, target)) {
    throw new AppError('NOT_FOUND');
  }
}

export function notFound(entity: string): AppError {
  return new AppError('NOT_FOUND', undefined, { entity });
}
