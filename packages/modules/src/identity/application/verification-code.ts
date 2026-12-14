import { randomInt } from 'node:crypto';
import { safeEqual, sha256Hex } from '../../platform';

/** Validité d'un code envoyé par e-mail. */
export const CODE_TTL_SECONDS = 10 * 60;
/** Essais par code ; au-delà, il faut en demander un nouveau. */
export const CODE_MAX_ATTEMPTS = 5;

/** Code à 6 chiffres tiré par le générateur cryptographique (zéros initiaux compris). */
export function generateCode(): string {
  return randomInt(0, 1_000_000).toString().padStart(6, '0');
}

/** Empreinte stockée : l'identifiant de la ligne sert de sel, le code n'est jamais gardé. */
export function codeHash(codeId: string, code: string): string {
  return sha256Hex(`${codeId}:${code}`);
}

export interface StoredCode {
  readonly id: string;
  readonly codeHash: string;
  readonly expiresAt: Date;
  readonly attempts: number;
  readonly maxAttempts: number;
}

export type CodeCheck = 'OK' | 'INVALID' | 'EXPIRED';

/**
 * Vérifie un code saisi. Un code expiré ou à court d'essais répond EXPIRED (le
 * client doit en redemander un) ; un code faux répond INVALID et consomme un essai.
 */
export function checkCode(stored: StoredCode, submitted: string, now: Date): CodeCheck {
  if (stored.expiresAt.getTime() <= now.getTime()) return 'EXPIRED';
  if (stored.attempts >= stored.maxAttempts) return 'EXPIRED';
  return safeEqual(codeHash(stored.id, submitted), stored.codeHash) ? 'OK' : 'INVALID';
}
