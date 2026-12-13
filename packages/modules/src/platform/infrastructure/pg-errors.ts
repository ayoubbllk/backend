import { AppError } from '@erp/kernel';
import { pg } from '@erp/db';

/** Interblocage et conflit de sérialisation : la transaction peut être rejouée à l'identique. */
export const RETRYABLE_SQLSTATES: ReadonlySet<string> = new Set(['40P01', '40001']);

export function sqlState(error: unknown): string | undefined {
  return error instanceof pg.DatabaseError ? error.code : undefined;
}

export function isRetryableDbError(error: unknown): boolean {
  const code = sqlState(error);
  return code !== undefined && RETRYABLE_SQLSTATES.has(code);
}

function parseDetail(detail: string | undefined): Record<string, string> {
  const meta: Record<string, string> = {};
  for (const part of detail?.split(/\s+/) ?? []) {
    const [key, value] = part.split('=');
    if (key && value && value !== '<NULL>') meta[key] = value;
  }
  return meta;
}

/**
 * Traduit une erreur PostgreSQL en erreur métier (codes EBxxx de la base, contraintes).
 * Le message SQL n'est jamais exposé au client : seuls le code et des métadonnées
 * non personnelles (nom de contrainte) le sont. Les erreurs qui révèlent un bug
 * (EB002, NOT NULL, droits) restent des erreurs internes.
 */
export function translateDbError(error: unknown): unknown {
  if (!(error instanceof pg.DatabaseError)) return error;
  const constraint = error.constraint ? { constraint: error.constraint } : undefined;
  switch (error.code) {
    case 'EB001': {
      const meta = parseDetail(error.detail);
      return error.message.startsWith('SOLDE_INSUFFISANT')
        ? new AppError('CASH_INSUFFICIENT', undefined, undefined, { cause: error })
        : new AppError('STOCK_INSUFFICIENT', undefined, {
            ...(meta.location ? { locationId: meta.location } : {}),
            ...(meta.variant ? { variantId: meta.variant } : {}),
            ...(meta.qty ? { requested: meta.qty } : {}),
          }, { cause: error });
    }
    case 'EB003':
      return new AppError('INVALID_REFERENCE', undefined, undefined, { cause: error });
    case 'EB004':
      return new AppError('INVALID_TRANSITION', undefined, undefined, { cause: error });
    case 'EB005':
      return new AppError('RESERVATION_INVALID', undefined, undefined, { cause: error });
    case 'EB006':
      return new AppError('DOCUMENT_FROZEN', undefined, undefined, { cause: error });
    case 'EB007':
      return new AppError('PAYMENT_OVER_ALLOCATED', undefined, undefined, { cause: error });
    case '42501':
      // Politique RLS (WITH CHECK) ou contrôle de société d'une fonction SECURITY DEFINER.
      // Un « permission denied » sur un objet est un bug de droits : erreur interne.
      return /row-level security|SOCIETE_HORS_PERIMETRE/.test(error.message)
        ? new AppError('FORBIDDEN', undefined, undefined, { cause: error })
        : error;
    case '23505':
      return new AppError('CONFLICT', undefined, constraint, { cause: error });
    case '23503':
      return new AppError('INVALID_REFERENCE', undefined, constraint, { cause: error });
    case '23514':
    case '23P01':
      return new AppError('BUSINESS_RULE_VIOLATED', undefined, constraint, { cause: error });
    case '22023':
      return new AppError('BUSINESS_RULE_VIOLATED', undefined, undefined, { cause: error });
    case '55P03':
      return new AppError('LOCK_TIMEOUT', undefined, undefined, { cause: error });
    case '57014':
      return new AppError('SERVICE_UNAVAILABLE', undefined, undefined, { cause: error });
    case '40P01':
    case '40001':
      return new AppError('LOCK_TIMEOUT', undefined, undefined, { cause: error });
    default:
      return error;
  }
}
