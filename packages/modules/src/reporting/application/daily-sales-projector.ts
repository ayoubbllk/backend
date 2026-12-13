import { Injectable } from '@nestjs/common';
import type { EventCatalog, EventEnvelope } from '@erp/contracts';
import { businessDate, Decimal, systemContext } from '@erp/kernel';
import { sql } from 'kysely';
import { type TxContext, UnitOfWork } from '../../platform';
import { SalesApi } from '../../sales';

const CONSUMER = 'reporting.daily-sales';
const NO_STORE = '00000000-0000-0000-0000-000000000000';

/**
 * Agrégat quotidien des ventes, alimenté uniquement par l'événement
 * sales.order.completed (jamais dans la transaction de vente : un compteur
 * partagé y serait une ligne chaude). Idempotent : un événement rejoué n'a
 * aucun effet grâce à core.consumed_events, inséré dans la même transaction.
 */
@Injectable()
export class DailySalesProjector {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly sales: SalesApi,
  ) {}

  async handle(event: EventEnvelope<'sales.order.completed', EventCatalog['sales.order.completed']>): Promise<'applied' | 'duplicate'> {
    const ctx = systemContext(CONSUMER, {
      requestId: event.id,
      traceId: event.traceparent?.split('-')[1] ?? event.id.replace(/-/g, ''),
      traceparent: event.traceparent,
      companyId: event.companyId,
    });
    return this.uow.run(ctx, { retry: true }, async (tx) => {
      if (!(await claim(tx, event.id, CONSUMER))) return 'duplicate';
      const lines = await this.sales.orderForReporting(tx, event.data.orderId);
      const aggregated = new Map<string, { day: string; company: string; branch: string; store: string; channel: string; variant: string; qty: Decimal; revenue: Decimal; cost: Decimal }>();
      for (const l of lines) {
        const day = businessDate(l.created_at);
        const store = l.store_id ?? NO_STORE;
        const key = `${day}|${l.branch_id}|${store}|${l.sales_channel}|${l.variant_id}`;
        const entry = aggregated.get(key) ?? {
          day,
          company: l.company_id,
          branch: l.branch_id,
          store,
          channel: l.sales_channel,
          variant: l.variant_id,
          qty: new Decimal(0),
          revenue: new Decimal(0),
          cost: new Decimal(0),
        };
        entry.qty = entry.qty.plus(l.quantity_base);
        entry.revenue = entry.revenue.plus(l.revenue_ht);
        entry.cost = entry.cost.plus(l.cost);
        aggregated.set(key, entry);
      }
      // Ordre de clé fixe : deux consommateurs concurrents ne s'interbloquent pas.
      for (const e of [...aggregated.values()].sort((a, b) => (a.variant < b.variant ? -1 : 1))) {
        await sql`
          INSERT INTO reporting.daily_sales_summary (day, company_id, branch_id, store_id, channel, variant_id, qty, revenue, cost)
          VALUES (${e.day}::date, ${e.company}::uuid, ${e.branch}::uuid, ${e.store}::uuid, ${e.channel}, ${e.variant}::uuid,
                  ${e.qty.toFixed(3)}::numeric, ${e.revenue.toFixed(2)}::numeric, ${e.cost.toFixed(2)}::numeric)
          ON CONFLICT (day, company_id, branch_id, store_id, channel, variant_id) DO UPDATE
            SET qty = reporting.daily_sales_summary.qty + EXCLUDED.qty,
                revenue = reporting.daily_sales_summary.revenue + EXCLUDED.revenue,
                cost = reporting.daily_sales_summary.cost + EXCLUDED.cost,
                refreshed_at = now()`.execute(tx.db);
      }
      return 'applied';
    });
  }
}

/** Marque l'événement traité par ce consommateur ; false s'il l'était déjà. */
export async function claim(tx: TxContext, eventId: string, consumer: string): Promise<boolean> {
  const row = await tx.db
    .insertInto('core.consumed_events')
    .values({ event_id: eventId, consumer })
    .onConflict((oc) => oc.columns(['event_id', 'consumer']).doNothing())
    .returning('event_id')
    .executeTakeFirst();
  return row !== undefined;
}
