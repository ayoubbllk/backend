import { Grants } from './grants';

/** Audience du jeton : détermine les rôles pris en compte (une audience WEB n'a jamais de droit ERP). */
export type Audience = 'ERP' | 'POS' | 'MOBILE' | 'WEB';

export type Locale = 'fr' | 'ar' | 'en';

/** Pool de connexions utilisé : la boutique ne peut jamais affamer la caisse. */
export type Surface = 'ops' | 'shop' | 'worker';

export type Actor =
  | { readonly kind: 'user'; readonly userId: string; readonly sessionId: string; readonly deviceId: string | null }
  | { readonly kind: 'system'; readonly job: string };

/**
 * Contexte d'une requête ou d'un job, construit une fois à l'entrée et propagé
 * explicitement jusqu'à la transaction (contexte RLS) et aux événements.
 */
export interface RequestContext {
  readonly requestId: string;
  readonly traceId: string;
  readonly traceparent: string | null;
  readonly actor: Actor;
  readonly audience: Audience | 'SYSTEM';
  readonly surface: Surface;
  readonly locale: Locale;
  /** Société active (claim `cid`). NULL uniquement pour les jobs multi-sociétés. */
  readonly companyId: string | null;
  /** Périmètre RLS : '*' (toute la société) ou liste d'agences. */
  readonly branchIds: '*' | readonly string[];
  readonly grants: Grants;
}

export function actorUserId(ctx: RequestContext): string | null {
  return ctx.actor.kind === 'user' ? ctx.actor.userId : null;
}

/** Identifiant utilisateur obligatoire (écritures métier attribuées à une personne). */
export function requireUserId(ctx: RequestContext): string {
  if (ctx.actor.kind !== 'user') {
    throw new Error(`Action réservée à un utilisateur (acteur système : ${ctx.actor.job})`);
  }
  return ctx.actor.userId;
}

export function requireCompanyId(ctx: RequestContext): string {
  if (!ctx.companyId) {
    throw new Error('Contexte sans société active');
  }
  return ctx.companyId;
}

/** Contexte système explicite pour les workers (`actor = system:<job>`), jamais un faux utilisateur. */
export function systemContext(job: string, options: { requestId: string; traceId: string; companyId?: string | null; traceparent?: string | null }): RequestContext {
  return {
    requestId: options.requestId,
    traceId: options.traceId,
    traceparent: options.traceparent ?? null,
    actor: { kind: 'system', job },
    audience: 'SYSTEM',
    surface: 'worker',
    locale: 'fr',
    companyId: options.companyId ?? null,
    branchIds: '*',
    grants: Grants.none(),
  };
}
