import { z } from 'zod';
import { IsoDate, IsoDateTime, Uuid } from './common';
import { RouteDetail, RouteSummary } from './distribution';

/**
 * Suivi de la distribution dans l'application mobile : l'admin entreprise suit
 * toute la société, le chef de magasin (SITE_SUPERVISOR) seulement ses sites.
 * Le périmètre vient des affectations de rôle (agence, magasin ou dépôt).
 */

export const SiteKind = z.enum(['STORE', 'WAREHOUSE']);
export type SiteKind = z.infer<typeof SiteKind>;

export const FollowedSite = z.object({
  id: Uuid,
  kind: SiteKind,
  code: z.string(),
  name: z.string(),
  branchId: Uuid,
  branchName: z.string(),
});
export type FollowedSite = z.infer<typeof FollowedSite>;

export const MySites = z.object({
  companyWide: z.boolean().describe('Vrai pour l’admin : toute la société'),
  sites: z.array(FollowedSite),
});
export type MySites = z.infer<typeof MySites>;

export const RoutesQuery = z.strictObject({
  date: IsoDate.optional().describe('Jour des tournées ; défaut : aujourd’hui (Algérie)'),
  siteId: Uuid.optional().describe('Un seul de mes sites ; absent : tous'),
});
export type RoutesQuery = z.infer<typeof RoutesQuery>;

export const LoadedFrom = z.object({ siteId: Uuid, code: z.string(), name: z.string() });

export const FollowedRoute = RouteSummary.extend({
  loadedFrom: z.array(LoadedFrom).describe('Sites où le camion a chargé (vide : pas encore chargé)'),
});
export type FollowedRoute = z.infer<typeof FollowedRoute>;

export const FollowedRoutes = z.object({ date: IsoDate, items: z.array(FollowedRoute) });
export type FollowedRoutes = z.infer<typeof FollowedRoutes>;

export const FollowedRouteDetail = RouteDetail;
export type FollowedRouteDetail = z.infer<typeof FollowedRouteDetail>;

export const SupervisorSite = FollowedSite.extend({ assignmentId: Uuid });
export type SupervisorSite = z.infer<typeof SupervisorSite>;

export const Supervisor = z.object({
  userId: Uuid,
  email: z.string().nullable(),
  phone: z.string().nullable(),
  status: z.string().describe('PENDING tant que l’invitation n’est pas acceptée'),
  sites: z.array(SupervisorSite),
});
export type Supervisor = z.infer<typeof Supervisor>;

export const SupervisorList = z.object({ items: z.array(Supervisor) });
export type SupervisorList = z.infer<typeof SupervisorList>;

export const AddSupervisorSiteBody = z.strictObject({ siteId: Uuid });
export type AddSupervisorSiteBody = z.infer<typeof AddSupervisorSiteBody>;

export const SupervisorSiteParams = z.strictObject({ id: Uuid, assignmentId: Uuid });
export type SupervisorSiteParams = z.infer<typeof SupervisorSiteParams>;

// ------------------------------------------------------------------ suivi GPS en direct (app mobile)

/** Où sont les camions maintenant : une ligne par tournée du jour suivie, avec sa dernière position. */
export const LiveRoute = z.object({
  id: Uuid,
  number: z.string(),
  status: z.string(),
  distributorName: z.string(),
  vehiclePlate: z.string(),
  doneStops: z.number().int(),
  stopCount: z.number().int(),
  lastPosition: RouteDetail.shape.lastPosition,
});
export type LiveRoute = z.infer<typeof LiveRoute>;
export const LiveRoutes = z.object({ date: IsoDate, items: z.array(LiveRoute) });
export type LiveRoutes = z.infer<typeof LiveRoutes>;

/** Trajet d'une tournée : les points GPS dans l'ordre ; `since` pour ne recevoir que les nouveaux. */
export const TrackQuery = z.strictObject({ since: IsoDateTime.optional() });
export type TrackQuery = z.infer<typeof TrackQuery>;
export const TrackPoint = z.object({ lat: z.number(), lng: z.number(), recordedAt: IsoDateTime, speedKmh: z.number().nullable() });
export const RouteTrack = z.object({ routeId: Uuid, points: z.array(TrackPoint) });
export type RouteTrack = z.infer<typeof RouteTrack>;
