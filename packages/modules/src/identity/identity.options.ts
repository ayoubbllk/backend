import type { Audience } from '@erp/kernel';

export interface IdentityOptions {
  readonly jwt: {
    readonly privateKeyPem: string;
    readonly publicKeyPem: string;
    readonly keyId: string;
    readonly issuer: string;
    readonly accessTtlSeconds: number;
  };
  /** Durée de vie (glissante) du jeton de renouvellement par audience, en secondes. */
  readonly refreshTtlSeconds: Readonly<Record<Audience, number>>;
  readonly argon2: { readonly memoryKib: number; readonly iterations: number; readonly parallelism: number };
  readonly cookieSecure: boolean;
  readonly minMobileAppVersion: string;
}

export const IDENTITY_OPTIONS = Symbol('IDENTITY_OPTIONS');

/** Rôles pris en compte pour chaque audience de jeton (la caisse est un poste ERP). */
export const ROLE_AUDIENCE: Readonly<Record<Audience, 'ERP' | 'MOBILE' | 'WEB'>> = {
  ERP: 'ERP',
  POS: 'ERP',
  MOBILE: 'MOBILE',
  WEB: 'WEB',
};

/** Le jeton de renouvellement est confié à un cookie HttpOnly pour les navigateurs. */
export function usesRefreshCookie(audience: Audience): boolean {
  return audience === 'ERP' || audience === 'WEB';
}

/** Une application installée (caisse, mobile) s'identifie par un appareil enregistré. */
export function requiresDevice(audience: Audience): boolean {
  return audience === 'POS' || audience === 'MOBILE';
}
