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

/**
 * Ressource rattachée à une agence entière (coffre, compte bancaire) : autorisée si
 * l'utilisateur détient la permission sur l'agence ou sur l'un de ses magasins ou
 * entrepôts. Une ressource de société (agence nulle) exige un droit société.
 */
export function assertAllowedInBranch(ctx: RequestContext, permission: string, branchId: string | null): void {
  const branches = ctx.grants.branchesFor(permission);
  if (branches === '*') return;
  if (branchId === null || !branches.includes(branchId)) throw new AppError('NOT_FOUND');
}
