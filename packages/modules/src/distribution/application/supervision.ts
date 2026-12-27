import { Injectable } from '@nestjs/common';
import type { Supervision as S } from '@erp/contracts';
import { AppError, Decimal, Money, type RequestContext, requireUserId, type ScopeTarget } from '@erp/kernel';
import { sql } from 'kysely';
import { notFound, UnitOfWork } from '../../platform';
import type { Db } from './route-access';
import { RoadEta } from './road-eta';
import { Routes } from './routes';

/** Rôle mobile du chef de magasin (migration V037). */
export const SITE_SUPERVISOR = 'SITE_SUPERVISOR';

/** Périmètre de suivi lu dans les droits `distribution.read` de la session. */
interface FollowScope {
  readonly companyWide: boolean;
  readonly branches: readonly string[];
  readonly stores: readonly string[];
  readonly warehouses: readonly string[];
}

interface SiteRow {
  id: string;
  kind: S.SiteKind;
  code: string;
  name: string;
  branch_id: string;
  branch_name: string;
  wilaya_code: number | null;
}

const site = (r: SiteRow): S.FollowedSite => ({
  id: r.id,
  kind: r.kind,
  code: r.code,
  name: r.name,
  branchId: r.branch_id,
  branchName: r.branch_name,
  wilayaCode: r.wilaya_code,
});

/**
 * Suivi de la distribution depuis le mobile. L'admin entreprise (droit société)
 * voit toutes les tournées ; le chef de magasin voit celles qui ont chargé dans
 * ses sites. L'admin donne, change ou retire les sites des chefs.
 */
@Injectable()
export class Supervision {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly routes: Routes,
    private readonly road: RoadEta,
  ) {}

  // ------------------------------------------------------------------ suivi

  mySites(ctx: RequestContext): Promise<S.MySites> {
    const scope = followScope(ctx);
    return this.uow.read(ctx, async (db) => ({ companyWide: scope.companyWide, sites: (await this.sitesIn(db, scope)).map(site) }));
  }

  followedRoutes(ctx: RequestContext, query: S.RoutesQuery): Promise<S.FollowedRoutes> {
    const scope = followScope(ctx);
    return this.uow.read(ctx, async (db) => {
      const date = query.date ?? (await sql<{ d: string }>`SELECT (now() AT TIME ZONE 'Africa/Algiers')::date::text AS d`.execute(db)).rows[0]!.d;
      const sites = await this.sitesIn(db, scope);
      const chosen = query.siteId ? sites.filter((s) => s.id === query.siteId) : sites;
      if (query.siteId && !chosen.length) throw notFound('site');
      const stores = chosen.filter((s) => s.kind === 'STORE').map((s) => s.id);
      const warehouses = chosen.filter((s) => s.kind === 'WAREHOUSE').map((s) => s.id);
      // Sans filtre de site, l'admin voit aussi les tournées pas encore chargées.
      const wholeCompany = scope.companyWide && !query.siteId;
      const wholeBranches = query.siteId ? [] : scope.branches;
      const rows = await sql<{ id: string }>`
        SELECT r.id FROM distribution.routes r
        WHERE r.planned_date = ${date}::date
          AND (${wholeCompany}
               OR r.branch_id = ANY(${wholeBranches}::uuid[])
               OR EXISTS (SELECT 1 FROM distribution.loads l
                          JOIN inventory.stock_transfers t ON t.id = l.transfer_id
                          JOIN inventory.stock_locations sl ON sl.id = t.from_location_id
                          WHERE l.route_id = r.id AND l.type = 'LOAD' AND l.status <> 'CANCELLED'
                            AND (sl.store_id = ANY(${stores}::uuid[]) OR sl.warehouse_id = ANY(${warehouses}::uuid[]))))
        ORDER BY r.number`.execute(db);
      const ids = rows.rows.map((r) => r.id);
      if (!ids.length) return { date, items: [] };
      const loaded = await this.loadedFrom(db, ids);
      // Accès déjà vérifié (agence suivie ou chargement depuis un site du chef) : le détail
      // est lu en entier, même si la caisse du livreur est rattachée à une autre agence.
      const details = await this.withRouteAccess(db, () => Promise.all(ids.map((id) => this.routes.detail({ db }, id))));
      const items = details.map((d) => ({ ...pickSummary(d), loadedFrom: loaded.get(d.id) ?? [] }));
      return { date, items };
    });
  }

  followedRoute(ctx: RequestContext, id: string): Promise<S.FollowedRouteDetail> {
    const scope = followScope(ctx);
    return this.uow.read(ctx, async (db) => {
      const sites = scope.companyWide ? [] : await this.sitesIn(db, scope);
      const loaded = scope.companyWide ? [] : ((await this.loadedFrom(db, [id])).get(id) ?? []);
      const fromMySite = loaded.some((l) => sites.some((s) => s.id === l.siteId));
      const read = () => this.routes.detail({ db }, id);
      // Chargée depuis un site du chef : lue en entier (caisse du livreur d'une autre agence comprise).
      const detail = fromMySite ? await this.withRouteAccess(db, read) : await read();
      if (!scope.companyWide && !fromMySite && !scope.branches.includes(detail.branchId)) throw notFound('route');
      return { ...detail, nextStop: await this.nextStop(db, id), stopPoints: await this.stopPoints(db, id) };
    });
  }

  /**
   * Lecture d'une tournée dont l'accès est déjà vérifié : le périmètre d'agences de la
   * transaction est élargi le temps du seul détail (que des lectures), puis remis tel quel.
   */
  private async withRouteAccess<T>(db: Db, work: () => Promise<T>): Promise<T> {
    const before = (await sql<{ v: string | null }>`SELECT current_setting('app.branch_ids', true) AS v`.execute(db)).rows[0]?.v ?? '';
    await sql`SELECT set_config('app.branch_ids', '*', true)`.execute(db);
    try {
      return await work();
    } finally {
      await sql`SELECT set_config('app.branch_ids', ${before}, true)`.execute(db);
    }
  }

  /** Tous les arrêts dont l'adresse est placée sur la carte (adresse de l'arrêt, sinon celle du client). */
  private async stopPoints(db: Db, routeId: string): Promise<S.StopPoint[]> {
    const rows = await sql<{ id: string; seq: number; status: S.StopPoint['status']; customer_name: string | null; lat: number; lng: number }>`
      SELECT s.id, s.seq, s.status, c.display_name AS customer_name, ST_Y(a.geo::geometry) AS lat, ST_X(a.geo::geometry) AS lng
      FROM distribution.route_stops s
      LEFT JOIN sales.customers c ON c.id = s.customer_id
      JOIN sales.customer_addresses a
        ON a.id = s.address_id OR (s.address_id IS NULL AND a.customer_id = s.customer_id AND a.is_default)
      WHERE s.route_id = ${routeId}::uuid AND a.geo IS NOT NULL
      ORDER BY s.seq`.execute(db);
    return rows.rows.map((r) => ({ stopId: r.id, seq: r.seq, status: r.status, customerName: r.customer_name, location: { lat: Number(r.lat), lng: Number(r.lng) } }));
  }

  /** Prochain client : l'arrêt en cours, sinon le premier à faire ; adresse de l'arrêt, sinon celle du client. */
  private async nextStop(db: Db, routeId: string): Promise<S.NextStop | null> {
    const row = (
      await sql<{ id: string; seq: number; customer_name: string | null; address: string | null; lat: number | null; lng: number | null }>`
        SELECT s.id, s.seq, c.display_name AS customer_name,
               CASE WHEN a.id IS NULL THEN NULL ELSE concat_ws(', ', a.address_line, a.commune) END AS address,
               ST_Y(a.geo::geometry) AS lat, ST_X(a.geo::geometry) AS lng
        FROM distribution.route_stops s
        LEFT JOIN sales.customers c ON c.id = s.customer_id
        LEFT JOIN sales.customer_addresses a
          ON a.id = s.address_id OR (s.address_id IS NULL AND a.customer_id = s.customer_id AND a.is_default)
        WHERE s.route_id = ${routeId}::uuid AND s.status IN ('ARRIVED', 'PENDING')
        ORDER BY (s.status = 'ARRIVED') DESC, s.seq LIMIT 1`.execute(db)
    ).rows[0];
    if (!row) return null;
    return {
      stopId: row.id,
      seq: row.seq,
      customerName: row.customer_name,
      address: row.address,
      location: row.lat === null || row.lng === null ? null : { lat: Number(row.lat), lng: Number(row.lng) },
    };
  }

  // ------------------------------------------------------------------ GPS en direct

  /** Les tournées du jour suivies (même périmètre que `followedRoutes`) avec leur dernière position. */
  async liveRoutes(ctx: RequestContext): Promise<S.LiveRoutes> {
    const { date, items } = await this.followedRoutes(ctx, {});
    const live = items.filter((r) => r.status === 'IN_PROGRESS' || r.status === 'SUBMITTED' || r.status === 'LOADED');
    const details = await Promise.all(live.map((r) => this.followedRoute(ctx, r.id)));
    return {
      date,
      items: details.map((d) => ({
        id: d.id,
        number: d.number,
        status: d.status,
        distributorName: d.distributorName,
        vehiclePlate: d.vehiclePlate,
        doneStops: d.doneStops,
        stopCount: d.stopCount,
        lastPosition: d.lastPosition,
      })),
    };
  }

  /** Temps d'arrivée par la route, de la dernière position du camion au prochain client. */
  async routeEta(ctx: RequestContext, id: string): Promise<S.RouteEtaResponse> {
    const d = await this.followedRoute(ctx, id); // même contrôle de périmètre que le détail
    const from = d.lastPosition;
    const next = d.nextStop;
    if (!from || !next?.location) return { eta: null };
    const drive = await this.road.drive({ lat: from.lat, lng: from.lng }, next.location);
    return { eta: drive ? { stopId: next.stopId, ...drive } : null };
  }

  /** Trajet GPS d'une tournée suivie, dans l'ordre (au plus 5 000 points). */
  async routeTrack(ctx: RequestContext, id: string, query: S.TrackQuery): Promise<S.RouteTrack> {
    await this.followedRoute(ctx, id); // même contrôle de périmètre que le détail
    return this.uow.read(ctx, async (db) => {
      const rows = await sql<{ lat: number; lng: number; recorded_at: Date; speed_kmh: number | null }>`
        SELECT ST_Y(position::geometry) AS lat, ST_X(position::geometry) AS lng, recorded_at, speed_kmh
        FROM tracking.gps_positions
        WHERE route_id = ${id}::uuid AND (${query.since ?? null}::timestamptz IS NULL OR recorded_at > ${query.since ?? null}::timestamptz)
        ORDER BY recorded_at LIMIT 5000`.execute(db);
      return {
        routeId: id,
        points: rows.rows.map((r) => ({
          lat: Number(r.lat),
          lng: Number(r.lng),
          recordedAt: new Date(r.recorded_at).toISOString(),
          speedKmh: r.speed_kmh === null ? null : Number(r.speed_kmh),
        })),
      };
    });
  }

  // ------------------------------------------------------------------ clôtures

  /** Clôtures des tournées suivies : à valider (tous les jours) et validées des 7 derniers jours. */
  async closings(ctx: RequestContext, query: S.ClosingsQuery): Promise<S.FollowedClosings> {
    const wanted = query.status ?? 'ALL';
    const ids = await this.uow.read(ctx, async (db) =>
      (
        await sql<{ id: string }>`
          SELECT r.id FROM distribution.routes r
          WHERE (${wanted !== 'DONE'} AND r.status = 'SUBMITTED')
             OR (${wanted !== 'TO_VALIDATE'} AND r.status = 'RECONCILED' AND r.planned_date >= current_date - 7)
          ORDER BY (r.status = 'SUBMITTED') DESC, r.planned_date DESC, r.number DESC
          LIMIT 100`.execute(db)
      ).rows.map((r) => r.id),
    );
    const items: S.FollowedClosing[] = [];
    for (const id of ids) {
      // Même périmètre que le détail : l'admin voit tout, le chef ses sites.
      const d = await this.followedRoute(ctx, id).catch((e: unknown) => {
        if (e instanceof AppError && e.code === 'NOT_FOUND') return null;
        throw e;
      });
      const r = d?.reconciliation;
      if (!d || !r) continue;
      items.push({
        routeId: d.id,
        number: d.number,
        plannedDate: d.plannedDate,
        branchName: d.branchName,
        distributorName: d.distributorName,
        vehiclePlate: d.vehiclePlate,
        status: d.status === 'RECONCILED' ? 'VALIDATED' : 'SUBMITTED',
        cashExpected: r.cashExpected,
        cashDeclared: r.cashDeclared,
        cashDifference: r.cashDifference,
        submittedByName: r.submittedByName,
        validatedByName: r.validatedByName,
        doneStops: d.doneStops,
        stopCount: d.stopCount,
        articles: r.lines.length,
      });
    }
    return { items };
  }

  /** Valide une clôture suivie (rapprochement de l'ERP : autre personne, motif obligatoire). */
  async validateClosing(ctx: RequestContext, id: string, body: S.ValidateClosingBody): Promise<S.FollowedRouteDetail> {
    await this.followedRoute(ctx, id);
    return this.routes.validate(ctx, id, body);
  }

  // ------------------------------------------------------------------ tableau de bord

  /** Chiffres du tableau de bord mobile ; la RLS limite les lignes aux agences du compte. */
  dashboard(ctx: RequestContext, query: S.DashboardQuery): Promise<S.MobileDashboard> {
    const period = query.period ?? 'DAY';
    return this.uow.read(ctx, async (db) => {
      const days = { DAY: 0, WEEK: 6, MONTH: 29 }[period];
      const range = (
        await sql<{ today: string; from: string }>`
          SELECT (now() AT TIME ZONE 'Africa/Algiers')::date::text AS today,
                 ((now() AT TIME ZONE 'Africa/Algiers')::date - ${days}::int)::text AS from`.execute(db)
      ).rows[0]!;
      const sales = (
        await sql<{ routes: string; app: string; counter: string; app_orders: number; app_pending: number }>`
          SELECT coalesce(sum(grand_total) FILTER (WHERE sales_channel = 'DISTRIBUTION' AND status NOT IN ('PENDING', 'CANCELLED', 'DRAFT')), 0)::text AS routes,
                 coalesce(sum(grand_total) FILTER (WHERE sales_channel IN ('MOBILE', 'WEB') AND status NOT IN ('PENDING', 'CANCELLED', 'DRAFT')), 0)::text AS app,
                 coalesce(sum(grand_total) FILTER (WHERE sales_channel NOT IN ('DISTRIBUTION', 'MOBILE', 'WEB') AND status NOT IN ('PENDING', 'CANCELLED', 'DRAFT')), 0)::text AS counter,
                 count(*) FILTER (WHERE sales_channel IN ('MOBILE', 'WEB') AND status <> 'CANCELLED')::int AS app_orders,
                 count(*) FILTER (WHERE sales_channel IN ('MOBILE', 'WEB') AND status = 'PENDING')::int AS app_pending
          FROM sales.orders
          WHERE (created_at AT TIME ZONE 'Africa/Algiers')::date BETWEEN ${range.from}::date AND ${range.today}::date`.execute(db)
      ).rows[0]!;
      const routes = (
        await sql<{ total: number; in_progress: number; done: number; stops: number; late: number }>`
          SELECT count(DISTINCT r.id) FILTER (WHERE r.status <> 'CANCELLED')::int AS total,
                 count(DISTINCT r.id) FILTER (WHERE r.status = 'IN_PROGRESS')::int AS in_progress,
                 count(s.id) FILTER (WHERE r.status <> 'CANCELLED' AND s.status IN ('DONE', 'FAILED', 'SKIPPED'))::int AS done,
                 count(s.id) FILTER (WHERE r.status <> 'CANCELLED')::int AS stops,
                 count(s.id) FILTER (WHERE r.status = 'IN_PROGRESS' AND s.status IN ('PENDING', 'ARRIVED')
                                     AND s.planned_time < (now() AT TIME ZONE 'Africa/Algiers')::time)::int AS late
          FROM distribution.routes r LEFT JOIN distribution.route_stops s ON s.route_id = r.id
          WHERE r.planned_date = ${range.today}::date`.execute(db)
      ).rows[0]!;
      const closings = (
        await sql<{ n: number; gap: string }>`
          SELECT count(*)::int AS n, coalesce(sum(rc.cash_declared - rc.cash_expected), 0)::text AS gap
          FROM distribution.routes r JOIN distribution.reconciliations rc ON rc.route_id = r.id
          WHERE r.status = 'SUBMITTED'`.execute(db)
      ).rows[0]!;
      const credit = (
        await sql<{ total: string }>`SELECT coalesce(sum(balance) FILTER (WHERE balance > 0), 0)::text AS total FROM sales.v_customer_balances`.execute(db)
      ).rows[0]!;
      const money = (v: string) => Money.of(v).toString();
      return {
        period,
        from: range.from,
        to: range.today,
        revenue: money(new Decimal(sales.routes).plus(sales.app).plus(sales.counter).toString()),
        revenueByChannel: { routes: money(sales.routes), app: money(sales.app), counter: money(sales.counter) },
        routesToday: routes.total,
        routesInProgress: routes.in_progress,
        stopsDone: routes.done,
        stopsTotal: routes.stops,
        lateStops: routes.late,
        closingsToValidate: closings.n,
        closingsGap: new Decimal(closings.gap).toFixed(2),
        appOrders: sales.app_orders,
        appOrdersPending: sales.app_pending,
        creditOutstanding: money(credit.total),
      };
    });
  }

  // ------------------------------------------------------------------ chefs de magasin

  supervisors(ctx: RequestContext): Promise<S.SupervisorList> {
    requireManage(ctx);
    return this.uow.read(ctx, async (db) => {
      const rows = await sql<{
        user_id: string; email: string | null; phone: string | null; status: string;
        assignment_id: string | null; active: boolean; branch_id: string | null; store_id: string | null; warehouse_id: string | null;
      }>`
        SELECT u.id AS user_id, u.email, u.phone, u.status, a.id AS assignment_id,
               (a.valid_until IS NULL OR a.valid_until > now()) AS active, a.branch_id, a.store_id, a.warehouse_id
        FROM core.user_role_assignments a
        JOIN core.roles r ON r.id = a.role_id AND r.code = ${SITE_SUPERVISOR}
        JOIN core.users u ON u.id = a.user_id
        WHERE a.company_id = ${companyOf(ctx)}::uuid
        ORDER BY u.email, a.created_at`.execute(db);
      const siteRows = await this.allSites(db);
      const users = new Map<string, S.Supervisor>();
      for (const r of rows.rows) {
        const s = siteRows.find((x) => x.id === (r.store_id ?? r.warehouse_id));
        if (s && !canManage(ctx, s)) continue;
        const user = users.get(r.user_id) ?? { userId: r.user_id, email: r.email, phone: r.phone, status: r.status, sites: [] };
        users.set(r.user_id, user);
        if (r.active && s && r.assignment_id) user.sites.push({ ...site(s), assignmentId: r.assignment_id });
      }
      return { items: [...users.values()] };
    });
  }

  addSite(ctx: RequestContext, userId: string, body: S.AddSupervisorSiteBody): Promise<S.Supervisor> {
    requireManage(ctx);
    const actorId = requireUserId(ctx);
    if (userId === actorId) throw new AppError('SEGREGATION_OF_DUTIES', 'Vous ne pouvez pas modifier vos propres accès');
    return this.uow.run(ctx, { reason: 'Site attribué à un chef de magasin' }, async (tx) => {
      const role = await this.supervisorRole(tx.db, userId, ctx);
      const s = (await this.allSites(tx.db)).find((x) => x.id === body.siteId);
      if (!s) throw new AppError('INVALID_REFERENCE', 'Magasin ou dépôt inconnu', { field: 'siteId' });
      if (!canManage(ctx, s)) throw notFound('site');
      const scope = { branch_id: s.branch_id, store_id: s.kind === 'STORE' ? s.id : null, warehouse_id: s.kind === 'WAREHOUSE' ? s.id : null };
      const already = await tx.db
        .selectFrom('core.user_role_assignments')
        .select('id')
        .where('user_id', '=', userId)
        .where('role_id', '=', role)
        .where((eb) => (s.kind === 'STORE' ? eb('store_id', '=', s.id) : eb('warehouse_id', '=', s.id)))
        .where((eb) => eb.or([eb('valid_until', 'is', null), eb('valid_until', '>', sql<Date>`now()`)]))
        .executeTakeFirst();
      if (already) throw new AppError('CONFLICT', 'Ce chef suit déjà ce site');
      await tx.db
        .insertInto('core.user_role_assignments')
        .values({ user_id: userId, role_id: role, company_id: companyOf(ctx), assigned_by: actorId, ...scope })
        .execute();
      await this.audit(tx.db, userId, 'ROLE_GRANTED', { site: s.code, by: actorId, requestId: ctx.requestId });
      return this.supervisorOf(tx.db, ctx, userId);
    });
  }

  /** Retrait : l'affectation est close (valid_until = maintenant), jamais supprimée. */
  removeSite(ctx: RequestContext, userId: string, assignmentId: string): Promise<S.Supervisor> {
    requireManage(ctx);
    const actorId = requireUserId(ctx);
    if (userId === actorId) throw new AppError('SEGREGATION_OF_DUTIES', 'Vous ne pouvez pas modifier vos propres accès');
    return this.uow.run(ctx, { reason: 'Site retiré à un chef de magasin' }, async (tx) => {
      const role = await this.supervisorRole(tx.db, userId, ctx);
      const a = await tx.db
        .selectFrom('core.user_role_assignments')
        .select(['id', 'branch_id', 'store_id', 'warehouse_id'])
        .where('id', '=', assignmentId)
        .where('user_id', '=', userId)
        .where('role_id', '=', role)
        .where((eb) => eb.or([eb('valid_until', 'is', null), eb('valid_until', '>', sql<Date>`now()`)]))
        .executeTakeFirst();
      if (!a) throw notFound('assignment');
      const target: ScopeTarget = { branchId: a.branch_id, storeId: a.store_id, warehouseId: a.warehouse_id };
      if (!ctx.grants.allows('supervisors.manage', target)) throw notFound('assignment');
      await tx.db.updateTable('core.user_role_assignments').set({ valid_until: sql<Date>`now()` }).where('id', '=', a.id).execute();
      await this.audit(tx.db, userId, 'ROLE_REVOKED', { assignmentId: a.id, by: actorId, requestId: ctx.requestId });
      return this.supervisorOf(tx.db, ctx, userId);
    });
  }

  // ------------------------------------------------------------------ lectures internes

  private async supervisorOf(db: Db, ctx: RequestContext, userId: string): Promise<S.Supervisor> {
    const u = await db.selectFrom('core.users').select(['id', 'email', 'phone', 'status']).where('id', '=', userId).executeTakeFirstOrThrow();
    const rows = await db
      .selectFrom('core.user_role_assignments as a')
      .innerJoin('core.roles as r', 'r.id', 'a.role_id')
      .select(['a.id', 'a.store_id', 'a.warehouse_id'])
      .where('a.user_id', '=', userId)
      .where('r.code', '=', SITE_SUPERVISOR)
      .where((eb) => eb.or([eb('a.valid_until', 'is', null), eb('a.valid_until', '>', sql<Date>`now()`)]))
      .orderBy('a.created_at')
      .execute();
    const all = await this.allSites(db);
    const sites = rows.flatMap((r) => {
      const s = all.find((x) => x.id === (r.store_id ?? r.warehouse_id));
      return s && canManage(ctx, s) ? [{ ...site(s), assignmentId: r.id }] : [];
    });
    return { userId: u.id, email: u.email, phone: u.phone, status: u.status, sites };
  }

  /** Le compte doit déjà être chef de magasin (créé par l'invitation ERP) ; renvoie l'id du rôle. */
  private async supervisorRole(db: Db, userId: string, ctx: RequestContext): Promise<string> {
    const row = await db
      .selectFrom('core.user_role_assignments as a')
      .innerJoin('core.roles as r', 'r.id', 'a.role_id')
      .select('r.id')
      .where('a.user_id', '=', userId)
      .where('a.company_id', '=', companyOf(ctx))
      .where('r.code', '=', SITE_SUPERVISOR)
      .executeTakeFirst();
    if (!row) throw notFound('supervisor');
    return row.id;
  }

  private async loadedFrom(db: Db, routeIds: string[]): Promise<Map<string, { siteId: string; code: string; name: string }[]>> {
    const rows = await sql<{ route_id: string; site_id: string; code: string; name: string }>`
      SELECT DISTINCT l.route_id, coalesce(st.id, w.id) AS site_id, coalesce(st.code, w.code) AS code, coalesce(st.name, w.name) AS name
      FROM distribution.loads l
      JOIN inventory.stock_transfers t ON t.id = l.transfer_id
      JOIN inventory.stock_locations sl ON sl.id = t.from_location_id
      LEFT JOIN core.stores st ON st.id = sl.store_id
      LEFT JOIN core.warehouses w ON w.id = sl.warehouse_id
      WHERE l.route_id = ANY(${routeIds}::uuid[]) AND l.type = 'LOAD' AND l.status <> 'CANCELLED'
        AND coalesce(st.id, w.id) IS NOT NULL`.execute(db);
    const map = new Map<string, { siteId: string; code: string; name: string }[]>();
    for (const r of rows.rows) {
      const list = map.get(r.route_id) ?? [];
      list.push({ siteId: r.site_id, code: r.code, name: r.name });
      map.set(r.route_id, list);
    }
    return map;
  }

  private async allSites(db: Db): Promise<SiteRow[]> {
    const rows = await sql<SiteRow>`
      SELECT s.id, 'STORE' AS kind, s.code, s.name, s.branch_id, b.name AS branch_name, b.wilaya_code::int AS wilaya_code
      FROM core.stores s JOIN core.branches b ON b.id = s.branch_id WHERE s.status = 'ACTIVE'
      UNION ALL
      SELECT w.id, 'WAREHOUSE', w.code, w.name, w.branch_id, b.name, b.wilaya_code::int
      FROM core.warehouses w JOIN core.branches b ON b.id = w.branch_id WHERE w.status = 'ACTIVE'
      ORDER BY 6, 3`.execute(db);
    return rows.rows;
  }

  private async sitesIn(db: Db, scope: FollowScope): Promise<SiteRow[]> {
    const all = await this.allSites(db);
    if (scope.companyWide) return all;
    return all.filter(
      (s) => scope.branches.includes(s.branch_id) || (s.kind === 'STORE' ? scope.stores.includes(s.id) : scope.warehouses.includes(s.id)),
    );
  }

  private async audit(db: Db, userId: string, type: 'ROLE_GRANTED' | 'ROLE_REVOKED', details: Record<string, unknown>): Promise<void> {
    await db
      .insertInto('audit.security_events')
      .values({ user_id: userId, type, severity: 'MEDIUM', details: JSON.stringify({ role: SITE_SUPERVISOR, via: 'mobile-supervision', ...details }) })
      .execute();
  }
}

function followScope(ctx: RequestContext): FollowScope {
  const grants = ctx.grants.list.filter((g) => g.permission === 'distribution.read');
  const companyWide = grants.some((g) => !g.branchId && !g.storeId && !g.warehouseId);
  return {
    companyWide,
    branches: grants.filter((g) => g.branchId && !g.storeId && !g.warehouseId).map((g) => g.branchId!),
    stores: grants.flatMap((g) => (g.storeId ? [g.storeId] : [])),
    warehouses: grants.flatMap((g) => (g.warehouseId ? [g.warehouseId] : [])),
  };
}

function canManage(ctx: RequestContext, s: SiteRow): boolean {
  return ctx.grants.allows('supervisors.manage', {
    branchId: s.branch_id,
    storeId: s.kind === 'STORE' ? s.id : null,
    warehouseId: s.kind === 'WAREHOUSE' ? s.id : null,
  });
}

function requireManage(ctx: RequestContext): void {
  if (!ctx.grants.hasAnywhere('supervisors.manage')) throw new AppError('FORBIDDEN');
}

function companyOf(ctx: RequestContext): string {
  if (!ctx.companyId) throw new AppError('UNAUTHENTICATED');
  return ctx.companyId;
}

/** Garde les seuls champs du résumé de tournée (le détail en a plus). */
function pickSummary(d: S.FollowedRouteDetail): Omit<S.FollowedRoute, 'loadedFrom'> {
  return {
    id: d.id,
    number: d.number,
    status: d.status,
    plannedDate: d.plannedDate,
    branchId: d.branchId,
    branchName: d.branchName,
    distributorId: d.distributorId,
    distributorName: d.distributorName,
    vehicleId: d.vehicleId,
    vehiclePlate: d.vehiclePlate,
    zoneName: d.zoneName,
    stopCount: d.stopCount,
    doneStops: d.doneStops,
    deliveryCount: d.deliveryCount,
    deliveredCount: d.deliveredCount,
    startedAt: d.startedAt,
    endedAt: d.endedAt,
    cashDifference: d.cashDifference,
  };
}
