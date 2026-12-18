import { z } from 'zod';
import { IsoDate, IsoDateTime, MoneyString, Uuid } from './common';

/**
 * Lot M — pilotage : tableau de bord par profil, rapports de ventes (canal, agence, magasin,
 * catégorie, produit, vendeur, jour), stock (valorisation, rotation, articles dormants),
 * performance des tournées, exports CSV.
 */

const Period = {
  from: IsoDate,
  to: IsoDate,
  branchId: Uuid.optional(),
};
const checkPeriod = (b: { from: string; to: string }) => b.to >= b.from && Date.parse(b.to) - Date.parse(b.from) <= 366 * 86_400_000;
const periodMessage = { message: 'Période invalide : fin après le début, 366 jours au plus', path: ['to'] };

export const SalesGroupBy = z.enum(['day', 'channel', 'branch', 'store', 'category', 'product', 'seller']);
export const SalesReportQuery = z
  .strictObject({ ...Period, groupBy: SalesGroupBy.default('channel'), channel: z.enum(['POS', 'WEB', 'MOBILE', 'DISTRIBUTION', 'BACKOFFICE']).optional(), limit: z.coerce.number().int().min(1).max(500).default(50) })
  .refine(checkPeriod, periodMessage);
export type SalesReportQuery = z.infer<typeof SalesReportQuery>;

export const SalesRow = z.object({
  key: z.string(),
  label: z.string(),
  detail: z.string().nullable(),
  qty: z.string(),
  revenue: MoneyString,
  cost: MoneyString,
  margin: z.string(),
  marginRate: z.string().nullable().describe('Marge / CA HT, en %'),
  share: z.string().describe('Part du CA de la période, en %'),
});
export const SalesReport = z.object({
  from: IsoDate,
  to: IsoDate,
  groupBy: SalesGroupBy,
  source: z.enum(['summary', 'orders']).describe('summary : agrégats du worker ; orders : commandes (vendeur)'),
  totals: z.object({ qty: z.string(), revenue: MoneyString, cost: MoneyString, margin: z.string(), marginRate: z.string().nullable() }),
  previous: z.object({ from: IsoDate, to: IsoDate, revenue: MoneyString, margin: z.string(), change: z.string().nullable().describe('Évolution du CA, en %') }),
  rows: z.array(SalesRow),
  refreshedAt: IsoDateTime.nullable().describe('Dernière mise à jour des agrégats'),
});
export type SalesReport = z.infer<typeof SalesReport>;

export const StockGroupBy = z.enum(['location', 'category', 'product']);
export const StockValuationQuery = z.strictObject({
  date: IsoDate.optional().describe('Par défaut : stock actuel ; sinon photo du jour (worker)'),
  groupBy: StockGroupBy.default('location'),
  locationId: Uuid.optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
export type StockValuationQuery = z.infer<typeof StockValuationQuery>;
export const StockValuation = z.object({
  date: IsoDate.nullable(),
  source: z.enum(['live', 'snapshot']),
  groupBy: StockGroupBy,
  totals: z.object({ qty: z.string(), value: MoneyString, lines: z.number().int() }),
  rows: z.array(z.object({ key: z.string(), label: z.string(), detail: z.string().nullable(), qty: z.string(), value: MoneyString, share: z.string() })),
});
export type StockValuation = z.infer<typeof StockValuation>;

export const RotationQuery = z
  .strictObject({ from: IsoDate, to: IsoDate, locationId: Uuid.optional(), view: z.enum(['all', 'dormant', 'cover']).default('all'), limit: z.coerce.number().int().min(1).max(500).default(100) })
  .refine(checkPeriod, periodMessage);
export type RotationQuery = z.infer<typeof RotationQuery>;
export const RotationRow = z.object({
  variantId: Uuid,
  sku: z.string(),
  name: z.string(),
  soldQty: z.string(),
  costOfSales: MoneyString,
  onHand: z.string(),
  stockValue: MoneyString,
  averageStockValue: MoneyString,
  rotation: z.string().nullable().describe('Coût des ventes / valeur moyenne du stock, sur la période'),
  daysOfCover: z.string().nullable().describe('Stock actuel / ventes quotidiennes moyennes'),
});
export const RotationReport = z.object({
  from: IsoDate,
  to: IsoDate,
  days: z.number().int(),
  snapshots: z.number().int().describe('Photos de stock disponibles sur la période'),
  totals: z.object({ costOfSales: MoneyString, stockValue: MoneyString, rotation: z.string().nullable(), dormantValue: MoneyString, dormantItems: z.number().int() }),
  rows: z.array(RotationRow),
});
export type RotationReport = z.infer<typeof RotationReport>;

export const RouteReportQuery = z.strictObject({ ...Period }).refine(checkPeriod, periodMessage);
export type RouteReportQuery = z.infer<typeof RouteReportQuery>;
export const RouteReport = z.object({
  from: IsoDate,
  to: IsoDate,
  totals: z.object({ routes: z.number().int(), stopsPlanned: z.number().int(), stopsDone: z.number().int(), completion: z.string().nullable(), sales: MoneyString, collected: MoneyString, cashDifference: z.string() }),
  distributors: z.array(
    z.object({
      distributorId: Uuid,
      name: z.string(),
      routes: z.number().int(),
      stopsPlanned: z.number().int(),
      stopsDone: z.number().int(),
      completion: z.string().nullable(),
      sales: MoneyString,
      collected: MoneyString,
      cashDifference: z.string(),
    }),
  ),
  routes: z.array(
    z.object({
      routeId: Uuid,
      number: z.string(),
      day: IsoDate,
      distributor: z.string(),
      stopsPlanned: z.number().int(),
      stopsDone: z.number().int(),
      sales: MoneyString,
      collected: MoneyString,
      cashDifference: z.string(),
    }),
  ),
  refreshedAt: IsoDateTime.nullable(),
});
export type RouteReport = z.infer<typeof RouteReport>;


/** Tableau de bord par profil : seuls les blocs que les droits de l'utilisateur ouvrent. */
export const Home = z.object({
  greeting: z.string(),
  kpis: z.array(z.object({ key: z.string(), label: z.string(), value: z.string(), unit: z.enum(['DA', 'count']), hint: z.string().nullable(), link: z.string().nullable() })),
  tasks: z.array(z.object({ key: z.string(), label: z.string(), count: z.number().int(), link: z.string(), tone: z.enum(['action', 'warning', 'danger']) })),
  salesTrend: z.array(z.object({ day: IsoDate, revenue: MoneyString })).nullable(),
});
export type Home = z.infer<typeof Home>;
