import { Injectable } from '@nestjs/common';
import type { Page, Sales } from '@erp/contracts';
import { Money, Quantity, type RequestContext } from '@erp/kernel';
import { sql } from 'kysely';
import { assertAllowed, decodeCursor, encodeCursor, likePattern, notFound, UnitOfWork } from '../../platform';

/** Lecture d'une commande (tous canaux), dans le périmètre « sales.read » de l'utilisateur. */
@Injectable()
export class OrderQueries {
  constructor(private readonly uow: UnitOfWork) {}

  /** Liste des commandes, tous canaux, triée de la plus récente à la plus ancienne. */
  list(ctx: RequestContext, query: Sales.OrderListQuery): Promise<Page<Sales.OrderSummary>> {
    const branches = ctx.grants.branchesFor('sales.read');
    const after = decodeCursor(query.cursor, 2);
    return this.uow.read(ctx, async (db) => {
      if (branches !== '*' && branches.length === 0) return { items: [], nextCursor: null };
      let q = db
        .selectFrom('sales.orders as o')
        .innerJoin('core.branches as b', 'b.id', 'o.branch_id')
        .leftJoin('core.stores as st', 'st.id', 'o.store_id')
        .leftJoin('sales.customers as c', 'c.id', 'o.customer_id')
        .select([
          'o.id', 'o.number', 'o.sales_channel', 'o.status', 'o.payment_status', 'o.customer_id',
          'c.display_name as customer_name', 'st.name as store_name', 'b.name as branch_name', 'o.grand_total', 'o.created_at',
        ])
        .orderBy('o.created_at', 'desc')
        .orderBy('o.id', 'desc')
        .limit(query.limit + 1);
      if (branches !== '*') q = q.where('o.branch_id', 'in', branches);
      if (query.status) q = q.where('o.status', '=', query.status);
      if (query.channel) q = q.where('o.sales_channel', '=', query.channel);
      if (query.customerId) q = q.where('o.customer_id', '=', query.customerId);
      if (query.search) {
        const pattern = likePattern(query.search);
        q = q.where((eb) => eb.or([eb('o.number', 'ilike', pattern), eb('c.display_name', 'ilike', pattern)]));
      }
      if (after) {
        const [createdAt, id] = after as [string, string];
        q = q.where(sql<boolean>`(o.created_at, o.id) < (${createdAt}::timestamptz, ${id}::uuid)`);
      }
      const rows = await q.execute();
      const page = rows.slice(0, query.limit);
      const last = page[page.length - 1];
      return {
        items: page.map((o) => ({
          id: o.id,
          number: o.number,
          channel: o.sales_channel as Sales.OrderSummary['channel'],
          status: o.status as Sales.OrderSummary['status'],
          paymentStatus: o.payment_status,
          customerId: o.customer_id,
          customerName: o.customer_name,
          storeName: o.store_name,
          branchName: o.branch_name,
          grandTotal: Money.of(o.grand_total).toString(),
          createdAt: o.created_at.toISOString(),
        })),
        nextCursor: rows.length > query.limit && last ? encodeCursor([last.created_at.toISOString(), last.id]) : null,
      };
    });
  }

  /** Indicateurs du tableau de bord sur la période (fuseau Africa/Algiers), comparés à la période précédente. */
  dashboard(ctx: RequestContext, query: Sales.DashboardQuery): Promise<Sales.DashboardSummary> {
    const branches = ctx.grants.branchesFor('sales.read');
    const days = query.period === 'today' ? 1 : query.period === '7d' ? 7 : 30;
    return this.uow.read(ctx, async (db) => {
      const scope = branches === '*' ? sql`true` : branches.length === 0 ? sql`false` : sql`o.branch_id = ANY (${[...branches]}::uuid[])`;
      const bounds = await sql<{ from: Date; to: Date; prev: Date }>`
        SELECT (date_trunc('day', now() AT TIME ZONE 'Africa/Algiers') - make_interval(days => ${days - 1})) AT TIME ZONE 'Africa/Algiers' AS "from",
               now() AS "to",
               (date_trunc('day', now() AT TIME ZONE 'Africa/Algiers') - make_interval(days => ${2 * days - 1})) AT TIME ZONE 'Africa/Algiers' AS prev`.execute(db);
      const { from, to, prev } = bounds.rows[0]!;
      const sold = sql`o.status NOT IN ('DRAFT','PENDING','CANCELLED')`;

      const totals = await sql<{ revenue: string; orders: string; collected: string; previous: string }>`
        SELECT coalesce(sum(o.grand_total) FILTER (WHERE o.created_at >= ${from}), 0) AS revenue,
               count(*) FILTER (WHERE o.created_at >= ${from}) AS orders,
               coalesce(sum(o.grand_total) FILTER (WHERE o.created_at >= ${from} AND o.payment_status = 'PAID'), 0) AS collected,
               coalesce(sum(o.grand_total) FILTER (WHERE o.created_at < ${from}), 0) AS previous
        FROM sales.orders o
        WHERE ${scope} AND ${sold} AND o.created_at >= ${prev}`.execute(db);
      const byChannel = await sql<{ channel: string; revenue: string; orders: string }>`
        SELECT o.sales_channel AS channel, sum(o.grand_total) AS revenue, count(*) AS orders
        FROM sales.orders o WHERE ${scope} AND ${sold} AND o.created_at >= ${from}
        GROUP BY 1 ORDER BY 2 DESC`.execute(db);
      const byHour = await sql<{ hour: number; revenue: string }>`
        SELECT extract(hour FROM o.created_at AT TIME ZONE 'Africa/Algiers')::int AS hour, sum(o.grand_total) AS revenue
        FROM sales.orders o WHERE ${scope} AND ${sold} AND o.created_at >= ${from}
        GROUP BY 1 ORDER BY 1`.execute(db);
      const statuses = await sql<{ status: string; n: string }>`
        SELECT o.status, count(*) AS n FROM sales.orders o WHERE ${scope} GROUP BY 1`.execute(db);

      const t = totals.rows[0]!;
      const orderCount = Number(t.orders);
      const revenue = Money.of(t.revenue);
      return {
        period: query.period,
        from: from.toISOString(),
        to: to.toISOString(),
        revenue: revenue.toString(),
        orderCount,
        averageBasket: orderCount > 0 ? revenue.div(orderCount).round().toString() : '0.00',
        collected: Money.of(t.collected).toString(),
        previousRevenue: Money.of(t.previous).toString(),
        byChannel: byChannel.rows.map((r) => ({
          channel: r.channel as Sales.OrderSummary['channel'],
          revenue: Money.of(r.revenue).toString(),
          orderCount: Number(r.orders),
        })),
        byHour: byHour.rows.map((r) => ({ hour: r.hour, revenue: Money.of(r.revenue).toString() })),
        statusCounts: Object.fromEntries(statuses.rows.map((r) => [r.status, Number(r.n)])),
      };
    });
  }
}
