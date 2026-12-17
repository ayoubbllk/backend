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
  /** Écrit les codes de vérification dans les logs (développement seulement, tant qu'aucun e-mail n'est branché). */
  readonly logVerificationCodes?: boolean;
  /** Serveur d'envoi des e-mails ; absent = codes écrits dans les logs seulement. */
  readonly smtp?: { readonly host: string; readonly port: number; readonly user: string; readonly password: string; readonly from: string };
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

/** Où circule le jeton de renouvellement : cookie HttpOnly (navigateur) ou corps JSON (application installée). */
export type RefreshTransport = 'cookie' | 'body';

/** Plateformes d'application installée autorisées à recevoir le jeton de renouvellement dans le corps sur la boutique. */
export const INSTALLED_APP_PLATFORMS: readonly string[] = ['IOS', 'ANDROID'];

/**
 * Transport à la connexion. La boutique (WEB) sert à la fois le site et
 * l'application mobile Flutter : l'application, qui déclare un appareil iOS ou
 * Android, reçoit le jeton dans le corps (stockage sécurisé du système) ; le
 * navigateur garde le cookie HttpOnly. L'ERP reste toujours en cookie.
 */
export function loginRefreshTransport(audience: Audience, devicePlatform: string | undefined): RefreshTransport {
  if (audience === 'ERP') return 'cookie';
  if (audience === 'WEB') return devicePlatform !== undefined && INSTALLED_APP_PLATFORMS.includes(devicePlatform) ? 'body' : 'cookie';
  return 'body';
}

/**
 * Transport au renouvellement : sur la boutique, un jeton présent dans le corps
 * désigne l'application installée (vérifié ensuite sur l'appareil de la session).
 */
export function refreshTransport(audience: Audience, bodyHasToken: boolean): RefreshTransport {
  if (audience === 'ERP') return 'cookie';
  if (audience === 'WEB') return bodyHasToken ? 'body' : 'cookie';
  return 'body';
}

/** Une application installée (caisse, mobile) s'identifie par un appareil enregistré. */
export function requiresDevice(audience: Audience): boolean {
  return audience === 'POS' || audience === 'MOBILE';
}
