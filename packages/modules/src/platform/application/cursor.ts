import { AppError } from '@erp/kernel';

/**
 * Curseur opaque de pagination : position (clé de tri, id) encodée en base64url.
 * Un curseur altéré est une erreur de validation, jamais une requête SQL arbitraire.
 */
export function encodeCursor(position: readonly string[]): string {
  return Buffer.from(JSON.stringify(position), 'utf8').toString('base64url');
}

export function decodeCursor(cursor: string | undefined, arity: number): string[] | null {
  if (!cursor) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (Array.isArray(parsed) && parsed.length === arity && parsed.every((p) => typeof p === 'string' && p.length <= 200)) {
      return parsed as string[];
    }
  } catch {
    // curseur illisible : traité ci-dessous
  }
  throw new AppError('VALIDATION_FAILED', 'Curseur de pagination invalide', {
    errors: [{ path: 'query.cursor', message: 'Curseur invalide', code: 'invalid' }],
  });
}
