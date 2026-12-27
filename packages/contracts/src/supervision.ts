import { z } from 'zod';
import { IsoDate, IsoDateTime, MoneyString, Uuid } from './common';
import { RouteDetail, RouteSummary, ValidateReconciliationBody } from './distribution';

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
  wilayaCode: z.number().int().nullable().optional().describe('Wilaya de l’agence (carte centrée dessus sans camion)'),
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

export const NextStop = z.object({
  stopId: Uuid,
  seq: z.number().int(),
  customerName: z.string().nullable(),
  address: z.string().nullable(),
  location: z.object({ lat: z.number(), lng: z.number() }).nullable().describe('Point GPS de l’adresse (null : adresse pas placée sur la carte)'),
});
export type NextStop = z.infer<typeof NextStop>;

export const StopPoint = z.object({
  stopId: Uuid,
  seq: z.number().int(),
  status: z.enum(['PENDING', 'ARRIVED', 'DONE', 'SKIPPED', 'FAILED']),
  customerName: z.string().nullable(),
  location: z.object({ lat: z.number(), lng: z.number() }),
});
export type StopPoint = z.infer<typeof StopPoint>;

export const FollowedRouteDetail = RouteDetail.extend({
  nextStop: NextStop.nullable().optional().describe('Prochain client à visiter (arrêt en cours ou premier à faire) ; null : plus rien à faire'),
  stopPoints: z.array(StopPoint).optional().describe('Arrêts placés sur la carte (adresse avec point GPS), dans l’ordre'),
});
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

/** Temps d'arrivée par la route du camion au prochain client. */
export const RouteEta = z.object({
  stopId: Uuid,
  traffic: z.boolean().describe('true : temps avec la circulation en direct ; false : temps sans circulation'),
  meters: z.number(),
  seconds: z.number().int(),
  trafficDelaySeconds: z.number().int().nullable().describe('Retard dû aux bouchons (circulation en direct seulement)'),
  points: z.array(z.object({ lat: z.number(), lng: z.number() })),
});
export type RouteEta = z.infer<typeof RouteEta>;
export const RouteEtaResponse = z.object({ eta: RouteEta.nullable().describe('null : pas encore de position GPS, ou prochain client pas placé sur la carte') });
export type RouteEtaResponse = z.infer<typeof RouteEtaResponse>;

// ------------------------------------------------------------------ clôtures (app mobile)

/** TO_VALIDATE : clôtures envoyées à valider ; DONE : validées (7 derniers jours) ; ALL : les deux. */
export const ClosingsQuery = z.strictObject({ status: z.enum(['TO_VALIDATE', 'DONE', 'ALL']).default('ALL') });
export type ClosingsQuery = z.infer<typeof ClosingsQuery>;

/** Une clôture de tournée vue par l'admin ou le chef de magasin. */
export const FollowedClosing = z.object({
  routeId: Uuid,
  number: z.string(),
  plannedDate: IsoDate,
  branchName: z.string(),
  distributorName: z.string(),
  vehiclePlate: z.string(),
  status: z.enum(['SUBMITTED', 'VALIDATED']),
  cashExpected: MoneyString,
  cashDeclared: MoneyString,
  cashDifference: z.string(),
  submittedByName: z.string().nullable(),
  validatedByName: z.string().nullable(),
  doneStops: z.number().int(),
  stopCount: z.number().int(),
  articles: z.number().int().describe('Articles du rapprochement de stock'),
});
export type FollowedClosing = z.infer<typeof FollowedClosing>;
export const FollowedClosings = z.object({ items: z.array(FollowedClosing) });
export type FollowedClosings = z.infer<typeof FollowedClosings>;

/** Valider une clôture depuis le mobile : même règle que l'ERP (autre personne, motif). */
export const ValidateClosingBody = ValidateReconciliationBody;
export type ValidateClosingBody = z.infer<typeof ValidateClosingBody>;

// ------------------------------------------------------------------ tableau de bord (app mobile)

export const DashboardQuery = z.strictObject({ period: z.enum(['DAY', 'WEEK', 'MONTH']).default('DAY') });
export type DashboardQuery = z.infer<typeof DashboardQuery>;

/** Chiffres du tableau de bord de l'admin mobile (périmètre de ses agences). */
export const MobileDashboard = z.object({
  period: z.enum(['DAY', 'WEEK', 'MONTH']),
  from: IsoDate,
  to: IsoDate,
  revenue: MoneyString.describe('Ventes TTC hors commandes en attente ou annulées'),
  revenueByChannel: z.object({ routes: MoneyString, app: MoneyString, counter: MoneyString }),
  routesToday: z.number().int(),
  routesInProgress: z.number().int(),
  stopsDone: z.number().int(),
  stopsTotal: z.number().int(),
  lateStops: z.number().int().describe('Arrêts pas faits dont l’heure prévue est passée'),
  closingsToValidate: z.number().int(),
  closingsGap: z.string().describe('Somme des écarts de caisse des clôtures à valider'),
  appOrders: z.number().int(),
  appOrdersPending: z.number().int(),
  creditOutstanding: MoneyString,
});
export type MobileDashboard = z.infer<typeof MobileDashboard>;
