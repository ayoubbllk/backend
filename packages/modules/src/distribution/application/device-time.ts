/**
 * Heures envoyées par le téléphone du distributeur. Une action faite hors ligne
 * arrive plus tard : on garde l'heure de l'appareil, mais pas une heure absurde
 * (horloge déréglée) qui fausserait le suivi.
 */

const MAX_FUTURE_MS = 5 * 60_000;
const MAX_PAST_MS = 48 * 3600_000;
/** Marge autour de la tournée pour les positions GPS (démarrage et fin). */
const ROUTE_MARGIN_MS = 5 * 60_000;

/** Heure de l'appareil si plausible (48 h avant à 5 min après maintenant), sinon l'heure du serveur. */
export function deviceTime(occurredAt: string, now: Date): Date {
  const at = new Date(occurredAt);
  const delta = at.getTime() - now.getTime();
  return delta > MAX_FUTURE_MS || delta < -MAX_PAST_MS ? now : at;
}

/**
 * Vrai si un point GPS appartient à la tournée : enregistré entre son démarrage et
 * sa fin (ou maintenant si elle est en cours), et jamais dans le futur.
 */
export function pointInRoute(recordedAt: Date, startedAt: Date, endedAt: Date | null, now: Date): boolean {
  const t = recordedAt.getTime();
  const end = Math.min((endedAt ?? now).getTime(), now.getTime()) + ROUTE_MARGIN_MS;
  return t >= startedAt.getTime() - ROUTE_MARGIN_MS && t <= end;
}
