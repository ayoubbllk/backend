/**
 * Erreur métier portant un code stable (registre dans @erp/contracts).
 * Le statut HTTP et le libellé traduit sont résolus à la périphérie, jamais ici :
 * le domaine ne connaît pas HTTP.
 */
export class AppError extends Error {
  constructor(
    readonly code: string,
    readonly detail?: string,
    readonly meta?: Readonly<Record<string, unknown>>,
    options?: { cause?: unknown },
  ) {
    super(detail ? `${code}: ${detail}` : code, options);
    this.name = 'AppError';
  }
}

export function isAppError(error: unknown): error is AppError {
  return error instanceof AppError;
}

/** Garde d'invariant : une condition fausse est un bug, jamais une erreur utilisateur. */
export function invariant(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`Invariant violé : ${message}`);
  }
}
