import { type Audience, Grants, type Locale, type RequestContext, type Surface } from '@erp/kernel';
import type { TraceInfo } from '../../platform';

export function surfaceOf(audience: Audience): Surface {
  return audience === 'WEB' ? 'shop' : 'ops';
}

/** Contexte d'une requête non encore authentifiée (connexion, renouvellement). */
export function anonymousContext(trace: TraceInfo, audience: Audience, locale: Locale = 'fr'): RequestContext {
  return {
    requestId: trace.requestId,
    traceId: trace.traceId,
    traceparent: trace.traceparent,
    actor: { kind: 'system', job: 'auth' },
    audience,
    surface: surfaceOf(audience),
    locale,
    companyId: null,
    branchIds: [],
    grants: Grants.none(),
  };
}

/**
 * Contexte des parcours publics de la boutique (inscription, mot de passe oublié) :
 * transaction dans la société de la boutique, la RLS s'applique aux rôles, fiches
 * client et sessions.
 */
export function shopContext(trace: TraceInfo, companyId: string, locale: Locale, job: string): RequestContext {
  return { ...anonymousContext(trace, 'WEB', locale), actor: { kind: 'system', job }, companyId, branchIds: '*' };
}

/** Contexte d'un utilisateur identifié mais dont les droits ne sont pas encore chargés. */
export function identifiedContext(
  trace: TraceInfo,
  audience: Audience,
  user: { userId: string; sessionId: string; deviceId: string | null; companyId: string | null; locale: Locale },
): RequestContext {
  return {
    ...anonymousContext(trace, audience, user.locale),
    actor: { kind: 'user', userId: user.userId, sessionId: user.sessionId, deviceId: user.deviceId },
    companyId: user.companyId,
  };
}
