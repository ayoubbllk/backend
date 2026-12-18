import { Injectable } from '@nestjs/common';
import type { Reporting } from '@erp/contracts';
import { AppError, businessDate, Decimal, Money, type RequestContext } from '@erp/kernel';
import { type RawBuilder, sql } from 'kysely';
import { assertAllowedInBranch, type TxContext, UnitOfWork } from '../../platform';

type Db = Pick<TxContext, 'db'>['db'];
const NO_STORE = '00000000-0000-0000-0000-000000000000';
const READ = { pool: 'read', statementTimeoutMs: 20_000 } as const;
const PHYSICAL = sql`('WAREHOUSE','STORE','VEHICLE')`;

export const CHANNEL_LABELS: Record<string, string> = { POS: 'Caisse', WEB: 'Site', MOBILE: 'Application', DISTRIBUTION: 'Distribution', BACKOFFICE: 'Back-office' };

const pct = (part: Decimal, whole: Decimal) => (whole.isZero() ? null : part.div(whole).times(100).toFixed(1));
const days = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1;
const shift = (date: string, n: number) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/**
 * Rapports de pilotage. Les ventes viennent des agrégats quotidiens tenus par le worker
 * (reporting.daily_sales_summary), sauf le classement par vendeur (dimension absente des
 * agrégats : lu sur les commandes). Le stock vient des soldes (actuel) ou des photos
 * quotidiennes (passé). Toutes les lectures passent par le pool de lecture, sur le
 * périmètre « reports.read » de l'utilisateur.
 */
@Injectable()
export class Reports {
  constructor(private readonly uow: UnitOfWork) {}

  sales(ctx: RequestContext, q: Reporting.SalesReportQuery): Promise<Reporting.SalesReport> {
    return this.uow.read(
      ctx,
      async (db) => {
        const scope = branchScope(ctx, 'dss.branch_id', q.branchId);
        const n = days(q.from, q.to);
        const prev = { from: shift(q.from, -n), to: shift(q.from, -1) };
        const channel = q.channel ? sql`AND dss.channel = ${q.channel}` : sql``;
        const [rows, total, before, refreshed] = await Promise.all([
          q.groupBy === 'seller' ? sellerRows(db, ctx, q) : summaryRows(db, ctx, q, scope, channel),
          sql<{ qty: string; revenue: string; cost: string }>`
            SELECT coalesce(sum(dss.qty), 0)::text AS qty, coalesce(sum(dss.revenue), 0)::text AS revenue, coalesce(sum(dss.cost), 0)::text AS cost
            FROM reporting.daily_sales_summary dss WHERE dss.company_id = ${ctx.companyId}::uuid AND dss.day BETWEEN ${q.from}::date AND ${q.to}::date ${scope} ${channel}`.execute(db),
          sql<{ revenue: string; cost: string }>`
            SELECT coalesce(sum(dss.revenue), 0)::text AS revenue, coalesce(sum(dss.cost), 0)::text AS cost
            FROM reporting.daily_sales_summary dss WHERE dss.company_id = ${ctx.companyId}::uuid AND dss.day BETWEEN ${prev.from}::date AND ${prev.to}::date ${scope} ${channel}`.execute(db),
          sql<{ at: Date | null }>`SELECT max(refreshed_at) AS at FROM reporting.daily_sales_summary WHERE company_id = ${ctx.companyId}::uuid`.execute(db),
        ]);
        const t = total.rows[0]!;
        const revenue = new Decimal(t.revenue);
        const cost = new Decimal(t.cost);
        const prevRevenue = new Decimal(before.rows[0]!.revenue);
        const base = q.groupBy === 'seller' ? rows.reduce((s, r) => s.plus(r.revenue), new Decimal(0)) : revenue;
        return {
          from: q.from,
          to: q.to,
          groupBy: q.groupBy,
          source: q.groupBy === 'seller' ? 'orders' : 'summary',
          totals: { qty: new Decimal(t.qty).toFixed(3), revenue: Money.of(revenue).toString(), cost: Money.of(cost).toString(), margin: revenue.minus(cost).toFixed(2), marginRate: pct(revenue.minus(cost), revenue) },
          previous: {
            ...prev,
            revenue: Money.of(prevRevenue).toString(),
            margin: prevRevenue.minus(before.rows[0]!.cost).toFixed(2),
            change: prevRevenue.isZero() ? null : revenue.minus(prevRevenue).div(prevRevenue).times(100).toFixed(1),
          },
          rows: rows.map((r) => {
            const rev = new Decimal(r.revenue);
            const margin = rev.minus(r.cost);
            return {
              key: r.key,
              label: q.groupBy === 'channel' ? (CHANNEL_LABELS[r.key] ?? r.key) : r.label,
              detail: r.detail,
              qty: new Decimal(r.qty).toFixed(3),
              revenue: Money.of(rev).toString(),
              cost: Money.of(r.cost).toString(),
              margin: margin.toFixed(2),
              marginRate: pct(margin, rev),
              share: pct(rev, base) ?? '0.0',
            };
          }),
          refreshedAt: refreshed.rows[0]?.at ? new Date(refreshed.rows[0].at).toISOString() : null,
        };
      },
      READ,
    );
  }

  stock(ctx: RequestContext, q: { date?: string; groupBy: 'location' | 'category' | 'product'; locationId?: string; limit: number }): Promise<Reporting.StockValuation> {
    return this.uow.read(
      ctx,
      async (db) => {
        const live = !q.date || q.date >= businessDate(new Date());
        const source = live
          ? sql`SELECT b.location_id, b.variant_id, b.on_hand AS qty, round(b.on_hand * b.avg_cost, 2) AS value FROM inventory.stock_balances b WHERE b.on_hand <> 0`
          : sql`SELECT s.location_id, s.variant_id, s.on_hand AS qty, s.value FROM reporting.daily_stock_snapshot s WHERE s.day = ${q.date}::date`;
        if (!live) {
          const any = await sql`SELECT 1 FROM reporting.daily_stock_snapshot s JOIN inventory.stock_locations l ON l.id = s.location_id WHERE s.day = ${q.date}::date LIMIT 1`.execute(db);
          if (!any.rows.length) throw new AppError('BUSINESS_RULE_VIOLATED', `Aucune photo du stock au ${q.date} : les photos sont prises chaque soir par le worker`);
        }
        const group = {
          location: { key: sql`l.id::text`, label: sql`l.code`, detail: sql`(SELECT b.name FROM core.branches b WHERE b.id = l.branch_id)` },
          category: { key: sql`p.category_id::text`, label: sql`coalesce((SELECT t.name FROM catalog.category_translations t WHERE t.category_id = p.category_id AND t.locale = 'fr'), 'Sans catégorie')`, detail: sql`NULL::text` },
          product: { key: sql`v.id::text`, label: sql`coalesce(pt.name, p.code)`, detail: sql`v.sku` },
        }[q.groupBy];
        const rows = await sql<{ key: string; label: string; detail: string | null; qty: string; value: string; lines: number }>`
          SELECT ${group.key} AS key, min(${group.label}) AS label, min(${group.detail}) AS detail, sum(x.qty)::text AS qty, sum(x.value)::text AS value, count(*)::int AS lines
          FROM (${source}) x
          JOIN inventory.stock_locations l ON l.id = x.location_id AND l.type IN ${PHYSICAL}
          JOIN catalog.product_variants v ON v.id = x.variant_id JOIN catalog.products p ON p.id = v.product_id
          LEFT JOIN catalog.product_translations pt ON pt.product_id = p.id AND pt.locale = 'fr'
          WHERE true ${q.locationId ? sql`AND l.id = ${q.locationId}::uuid` : sql``} ${locationScope(ctx)}
          GROUP BY 1 ORDER BY sum(x.value) DESC`.execute(db);
        const totalValue = rows.rows.reduce((s, r) => s.plus(r.value), new Decimal(0));
        return {
          date: q.date ?? null,
          source: live ? 'live' : 'snapshot',
          groupBy: q.groupBy,
          totals: { qty: rows.rows.reduce((s, r) => s.plus(r.qty), new Decimal(0)).toFixed(3), value: Money.of(totalValue).toString(), lines: rows.rows.reduce((s, r) => s + r.lines, 0) },
          rows: rows.rows.slice(0, q.limit).map((r) => ({ key: r.key, label: r.label, detail: r.detail, qty: new Decimal(r.qty).toFixed(3), value: Money.of(r.value).toString(), share: pct(new Decimal(r.value), totalValue) ?? '0.0' })),
        };
      },
      READ,
    );
  }

  /** Rotation : coût des ventes / valeur moyenne du stock (photos quotidiennes, sinon valeur actuelle). */
  rotation(ctx: RequestContext, q: { from: string; to: string; locationId?: string; view: 'all' | 'dormant' | 'cover'; limit: number }): Promise<Reporting.RotationReport> {
    return this.uow.read(
      ctx,
      async (db) => {
        const n = days(q.from, q.to);
        const loc = q.locationId ? sql`AND l.id = ${q.locationId}::uuid` : sql``;
        const rows = await sql<{ variant_id: string; sku: string; name: string; sold: string; cost: string; on_hand: string; value: string; avg_value: string | null }>`
          WITH sold AS (
            SELECT dss.variant_id, sum(dss.qty) AS qty, sum(dss.cost) AS cost FROM reporting.daily_sales_summary dss
            WHERE dss.company_id = ${ctx.companyId}::uuid AND dss.day BETWEEN ${q.from}::date AND ${q.to}::date ${branchScope(ctx, 'dss.branch_id')}
            GROUP BY 1),
          stock AS (
            SELECT b.variant_id, sum(b.on_hand) AS on_hand, sum(round(b.on_hand * b.avg_cost, 2)) AS value FROM inventory.stock_balances b
            JOIN inventory.stock_locations l ON l.id = b.location_id AND l.type IN ${PHYSICAL} WHERE true ${loc} ${locationScope(ctx)}
            GROUP BY 1),
          snap AS (
            SELECT d.variant_id, avg(d.value) AS avg_value FROM (
              SELECT s.day, s.variant_id, sum(s.value) AS value FROM reporting.daily_stock_snapshot s
              JOIN inventory.stock_locations l ON l.id = s.location_id AND l.type IN ${PHYSICAL}
              WHERE s.day BETWEEN ${q.from}::date AND ${q.to}::date ${loc} ${locationScope(ctx)} GROUP BY 1, 2) d
            GROUP BY 1)
          SELECT v.id AS variant_id, v.sku, coalesce(pt.name, p.code) AS name,
                 coalesce(sold.qty, 0)::text AS sold, coalesce(sold.cost, 0)::text AS cost,
                 coalesce(stock.on_hand, 0)::text AS on_hand, coalesce(stock.value, 0)::text AS value, snap.avg_value::text AS avg_value
          FROM catalog.product_variants v JOIN catalog.products p ON p.id = v.product_id
          LEFT JOIN catalog.product_translations pt ON pt.product_id = p.id AND pt.locale = 'fr'
          LEFT JOIN sold ON sold.variant_id = v.id LEFT JOIN stock ON stock.variant_id = v.id LEFT JOIN snap ON snap.variant_id = v.id
          WHERE p.company_id = ${ctx.companyId}::uuid AND (sold.variant_id IS NOT NULL OR coalesce(stock.on_hand, 0) > 0)`.execute(db);
        const snapshots = (await sql<{ n: number }>`
          SELECT count(DISTINCT s.day)::int AS n FROM reporting.daily_stock_snapshot s JOIN inventory.stock_locations l ON l.id = s.location_id
          WHERE s.day BETWEEN ${q.from}::date AND ${q.to}::date`.execute(db)).rows[0]!.n;
        const computed = rows.rows.map((r) => {
          const sold = new Decimal(r.sold);
          const cost = new Decimal(r.cost);
          const onHand = new Decimal(r.on_hand);
          const avg = new Decimal(r.avg_value ?? r.value);
          return {
            variantId: r.variant_id,
            sku: r.sku,
            name: r.name,
            soldQty: sold.toFixed(3),
            costOfSales: Money.of(cost).toString(),
            onHand: onHand.toFixed(3),
            stockValue: Money.of(r.value).toString(),
            averageStockValue: Money.of(avg).toString(),
            rotation: avg.greaterThan(0) ? cost.div(avg).toFixed(2) : null,
            daysOfCover: sold.greaterThan(0) ? onHand.div(sold.div(n)).toFixed(1) : null,
            dormant: sold.isZero() && onHand.greaterThan(0),
          };
        });
        const dormant = computed.filter((r) => r.dormant);
        const totalCost = computed.reduce((s, r) => s.plus(r.costOfSales), new Decimal(0));
        const totalStock = computed.reduce((s, r) => s.plus(r.stockValue), new Decimal(0));
        const totalAvg = computed.reduce((s, r) => s.plus(r.averageStockValue), new Decimal(0));
        const view =
          q.view === 'dormant'
            ? dormant.sort((a, b) => Number(b.stockValue) - Number(a.stockValue))
            : q.view === 'cover'
              ? computed.filter((r) => r.daysOfCover !== null).sort((a, b) => Number(a.daysOfCover) - Number(b.daysOfCover))
              : computed.sort((a, b) => Number(b.costOfSales) - Number(a.costOfSales));
        return {
          from: q.from,
          to: q.to,
          days: n,
          snapshots,
          totals: {
            costOfSales: Money.of(totalCost).toString(),
            stockValue: Money.of(totalStock).toString(),
            rotation: totalAvg.greaterThan(0) ? totalCost.div(totalAvg).toFixed(2) : null,
            dormantValue: Money.of(dormant.reduce((s, r) => s.plus(r.stockValue), new Decimal(0))).toString(),
            dormantItems: dormant.length,
          },
          rows: view.slice(0, q.limit).map(({ dormant: _dormant, ...r }) => r),
        };
      },
      READ,
    );
  }

  routes(ctx: RequestContext, q: { from: string; to: string; branchId?: string }): Promise<Reporting.RouteReport> {
    return this.uow.read(
      ctx,
      async (db) => {
        const rows = await sql<{ route_id: string; number: string; day: string; distributor_id: string; distributor: string; stops_planned: number; stops_done: number; sales: string; collected: string; diff: string; refreshed_at: Date }>`
          SELECT rp.route_id, r.number, rp.day::text, rp.distributor_id,
                 (SELECT regexp_replace(a.name, '^Portefeuille\\s+', '') FROM distribution.distributors d JOIN finance.cash_accounts a ON a.id = d.wallet_account_id WHERE d.id = rp.distributor_id) AS distributor,
                 rp.stops_planned, rp.stops_done, rp.sales_total::text AS sales, rp.collected::text AS collected, rp.cash_difference::text AS diff, rp.refreshed_at
          FROM reporting.route_performance rp JOIN distribution.routes r ON r.id = rp.route_id
          WHERE rp.day BETWEEN ${q.from}::date AND ${q.to}::date ${branchScope(ctx, 'r.branch_id', q.branchId)}
          ORDER BY rp.day DESC, r.number`.execute(db);
        const sum = (list: typeof rows.rows) => ({
          stopsPlanned: list.reduce((s, r) => s + r.stops_planned, 0),
          stopsDone: list.reduce((s, r) => s + r.stops_done, 0),
          sales: Money.sum(list.map((r) => Money.of(r.sales))).toString(),
          collected: Money.sum(list.map((r) => Money.of(r.collected))).toString(),
          cashDifference: list.reduce((s, r) => s.plus(r.diff), new Decimal(0)).toFixed(2),
        });
        const withRate = <T extends { stopsPlanned: number; stopsDone: number }>(x: T) => ({ ...x, completion: x.stopsPlanned ? ((x.stopsDone / x.stopsPlanned) * 100).toFixed(1) : null });
        const byDistributor = new Map<string, typeof rows.rows>();
        for (const r of rows.rows) byDistributor.set(r.distributor_id, [...(byDistributor.get(r.distributor_id) ?? []), r]);
        const refreshed = rows.rows.reduce<Date | null>((m, r) => (!m || r.refreshed_at > m ? r.refreshed_at : m), null);
        return {
          from: q.from,
          to: q.to,
          totals: withRate({ routes: rows.rows.length, ...sum(rows.rows) }),
          distributors: [...byDistributor].map(([id, list]) => withRate({ distributorId: id, name: list[0]!.distributor, routes: list.length, ...sum(list) })).sort((a, b) => Number(b.sales) - Number(a.sales)),
          routes: rows.rows.map((r) => ({
            routeId: r.route_id,
            number: r.number,
            day: r.day,
            distributor: r.distributor,
            stopsPlanned: r.stops_planned,
            stopsDone: r.stops_done,
            sales: Money.of(r.sales).toString(),
            collected: Money.of(r.collected).toString(),
            cashDifference: new Decimal(r.diff).toFixed(2),
          })),
          refreshedAt: refreshed ? new Date(refreshed).toISOString() : null,
        };
      },
      READ,
    );
  }
}

/** Agences où « reports.read » s'exerce ; une agence demandée hors périmètre est introuvable (404). */
function branchScope(ctx: RequestContext, column: string, branchId?: string): RawBuilder<unknown> {
  if (branchId) assertAllowedInBranch(ctx, 'reports.read', branchId);
  const branches = ctx.grants.branchesFor('reports.read');
  const wanted = branchId ? sql`AND ${sql.ref(column)} = ${branchId}::uuid` : sql``;
  if (branches === '*') return wanted;
  return sql`AND ${sql.ref(column)} = ANY(${branches}::uuid[]) ${wanted}`;
}

function locationScope(ctx: RequestContext): RawBuilder<unknown> {
  const branches = ctx.grants.branchesFor('reports.read');
  return branches === '*' ? sql`` : sql`AND l.branch_id = ANY(${branches}::uuid[])`;
}

interface Row { key: string; label: string; detail: string | null; qty: string; revenue: string; cost: string }

async function summaryRows(db: Db, ctx: RequestContext, q: Reporting.SalesReportQuery, scope: RawBuilder<unknown>, channel: RawBuilder<unknown>): Promise<Row[]> {
  const g = {
    day: { key: sql`dss.day::text`, label: sql`dss.day::text`, detail: sql`NULL::text`, order: sql`1` },
    channel: { key: sql`dss.channel`, label: sql`dss.channel`, detail: sql`NULL::text`, order: sql`sum(dss.revenue) DESC` },
    branch: { key: sql`dss.branch_id::text`, label: sql`(SELECT b.name FROM core.branches b WHERE b.id = dss.branch_id)`, detail: sql`NULL::text`, order: sql`sum(dss.revenue) DESC` },
    store: {
      key: sql`dss.store_id::text`,
      label: sql`CASE WHEN dss.store_id = ${NO_STORE}::uuid THEN 'Hors magasin' ELSE (SELECT s.name FROM core.stores s WHERE s.id = dss.store_id) END`,
      detail: sql`(SELECT b.name FROM core.branches b WHERE b.id = dss.branch_id)`,
      order: sql`sum(dss.revenue) DESC`,
    },
    category: {
      key: sql`p.category_id::text`,
      label: sql`coalesce((SELECT t.name FROM catalog.category_translations t WHERE t.category_id = p.category_id AND t.locale = 'fr'), 'Sans catégorie')`,
      detail: sql`NULL::text`,
      order: sql`sum(dss.revenue) DESC`,
    },
    product: { key: sql`dss.variant_id::text`, label: sql`coalesce(pt.name, p.code)`, detail: sql`v.sku`, order: sql`sum(dss.revenue) DESC` },
    seller: { key: sql`''`, label: sql`''`, detail: sql`NULL::text`, order: sql`1` },
  }[q.groupBy];
  const rows = await sql<Row>`
    SELECT ${g.key} AS key, min(${g.label}) AS label, min(${g.detail}) AS detail,
           sum(dss.qty)::text AS qty, sum(dss.revenue)::text AS revenue, sum(dss.cost)::text AS cost
    FROM reporting.daily_sales_summary dss
    JOIN catalog.product_variants v ON v.id = dss.variant_id JOIN catalog.products p ON p.id = v.product_id
    LEFT JOIN catalog.product_translations pt ON pt.product_id = p.id AND pt.locale = 'fr'
    WHERE dss.company_id = ${ctx.companyId}::uuid AND dss.day BETWEEN ${q.from}::date AND ${q.to}::date ${scope} ${channel}
    GROUP BY 1 ORDER BY ${g.order} LIMIT ${q.groupBy === 'day' ? 400 : q.limit}`.execute(db);
  return rows.rows;
}

/** Classement par vendeur (auteur de la commande : caissier, commercial) sur les commandes exécutées. */
async function sellerRows(db: Db, ctx: RequestContext, q: Reporting.SalesReportQuery): Promise<Row[]> {
  const rows = await sql<Row>`
    SELECT coalesce(o.created_by::text, 'none') AS key,
           coalesce((SELECT coalesce(u.email::text, u.phone) FROM core.users u WHERE u.id = o.created_by), 'Sans auteur') AS label,
           (count(DISTINCT o.id) || ' commande(s)') AS detail,
           sum(l.quantity_base)::text AS qty,
           sum(CASE WHEN pl.prices_include_tax THEN round(l.line_total / (1 + l.tax_rate_snapshot / 100), 2) ELSE l.line_total END)::text AS revenue,
           sum(round(l.unit_cost_snapshot * l.quantity_base, 2))::text AS cost
    FROM sales.orders o JOIN sales.order_lines l ON l.order_id = o.id JOIN catalog.price_lists pl ON pl.id = o.price_list_id
    WHERE o.company_id = ${ctx.companyId}::uuid AND o.status IN ('COMPLETED', 'DELIVERED', 'PARTIALLY_RETURNED', 'RETURNED')
      AND (o.created_at AT TIME ZONE 'Africa/Algiers')::date BETWEEN ${q.from}::date AND ${q.to}::date
      ${branchScope(ctx, 'o.branch_id', q.branchId)} ${q.channel ? sql`AND o.sales_channel = ${q.channel}` : sql``}
    GROUP BY o.created_by ORDER BY sum(l.line_total) DESC LIMIT ${q.limit}`.execute(db);
  return rows.rows;
}
