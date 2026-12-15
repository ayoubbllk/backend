import { AppError, type RequestContext, requireUserId } from '@erp/kernel';
import type { DB } from '@erp/db';
import { sql, type Transaction } from 'kysely';
import { notFound } from '../../platform';

export type Db = Transaction<DB>;

/** Fuseau des tournées : « aujourd'hui » est la date en Algérie, pas en UTC. */
export const TODAY = sql<string>`(now() AT TIME ZONE 'Africa/Algiers')::date`;

export interface Distributor {
  readonly id: string;
  readonly walletAccountId: string;
  readonly maxCreditPerSale: string;
}

export interface ActiveRoute {
  readonly id: string;
  readonly number: string;
  readonly branchId: string;
  /** Série des numéros (commandes, paiements, retours) des tournées de l'agence. */
  readonly series: string;
  readonly vehicleLocationId: string;
  readonly startedAt: Date;
}

/** Profil distributeur ACTIF du compte connecté (fonction V028 : l'API ne lit pas les données RH) ; sinon 403. */
export async function distributorOf(db: Db, ctx: RequestContext): Promise<Distributor> {
  const userId = requireUserId(ctx);
  const { rows } = await sql<{ id: string | null }>`SELECT distribution.distributor_of_user(${userId}) AS id`.execute(db);
  const id = rows[0]?.id;
  if (!id) throw new AppError('FORBIDDEN', 'Ce compte n’est pas un distributeur actif');
  const d = await db
    .selectFrom('distribution.distributors')
    .select(['id', 'wallet_account_id', 'max_credit_per_sale'])
    .where('id', '=', id)
    .executeTakeFirstOrThrow();
  return { id: d.id, walletAccountId: d.wallet_account_id, maxCreditPerSale: d.max_credit_per_sale };
}

/**
 * Tournée EN COURS du distributeur (vente, retour, dépense) ; verrouillée sur
 * demande. Une seule tournée par jour et par distributeur (index unique).
 */
export async function routeInProgress(db: Db, distributorId: string, routeId?: string): Promise<ActiveRoute> {
  let q = db
    .selectFrom('distribution.routes as r')
    .innerJoin('distribution.vehicles as v', 'v.id', 'r.vehicle_id')
    .innerJoin('core.branches as b', 'b.id', 'r.branch_id')
    .select(['r.id', 'r.number', 'r.branch_id', 'r.status', 'r.started_at', 'v.stock_location_id', 'b.code as branch_code'])
    .where('r.distributor_id', '=', distributorId);
  q = routeId ? q.where('r.id', '=', routeId) : q.where('r.status', '=', 'IN_PROGRESS').orderBy('r.planned_date', 'desc');
  const r = await q.executeTakeFirst();
  if (!r) throw routeId ? notFound('route') : new AppError('INVALID_TRANSITION', 'Aucune tournée en cours');
  if (r.status !== 'IN_PROGRESS' || !r.started_at) {
    throw new AppError('INVALID_TRANSITION', 'Tournée non démarrée', { status: r.status });
  }
  return {
    id: r.id,
    number: r.number,
    branchId: r.branch_id,
    series: `TRN-${r.branch_code}`,
    vehicleLocationId: r.stock_location_id,
    startedAt: r.started_at,
  };
}

/** Arrêt appartenant à la tournée ; sinon 404. */
export async function stopOfRoute(db: Db, routeId: string, stopId: string) {
  const stop = await db
    .selectFrom('distribution.route_stops')
    .select(['id', 'customer_id', 'status'])
    .where('id', '=', stopId)
    .where('route_id', '=', routeId)
    .executeTakeFirst();
  if (!stop) throw notFound('route_stop');
  return stop;
}

/** Date de l'action (téléphone) en Algérie, pour les dates métier (dépense…). */
export function algiersDate(at: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Algiers', year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
}

/** Libellé produit : langue de l'application, sinon français, sinon le code. */
export const productName = sql<string>`coalesce(t.name, tf.name, p.code)`;
