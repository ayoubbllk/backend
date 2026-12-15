import { Injectable } from '@nestjs/common';
import type { Distribution } from '@erp/contracts';
import { AppError, Decimal, newId, Quantity, type RequestContext } from '@erp/kernel';
import { type RawBuilder, sql } from 'kysely';
import { InventoryApi } from '../../inventory';
import { DocumentNumbering, UnitOfWork } from '../../platform';
import { type Db, distributorOf, routeInProgress, stopOfRoute } from './route-access';

/** Commandes dont la marchandise est chez le client et peut revenir. */
const RETURNABLE_ORDERS = ['DELIVERED', 'COMPLETED', 'PARTIALLY_RETURNED'];
/** Fenêtre de reprise en tournée ; au-delà, retour au magasin. */
const RETURN_WINDOW_DAYS = 30;

/**
 * Reprise de marchandise chez le client pendant la tournée. Le retour est
 * « reçu » dans le camion (mouvement RETURN, compté dans la clôture) ; l'ERP
 * l'inspecte ensuite et décide (remise en stock, casse, avoir / remboursement).
 * Aucun argent ne bouge ici.
 */
@Injectable()
export class RouteReturns {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly inventory: InventoryApi,
    private readonly numbering: DocumentNumbering,
  ) {}

  returnable(ctx: RequestContext, query: Distribution.ReturnableQuery): Promise<Distribution.ReturnableLine[]> {
    return this.uow.read(ctx, async (db) => {
      await distributorOf(db, ctx);
      const rows = await lineStates(db, sql`o.customer_id = ${query.customerId}::uuid`);
      return rows
        .filter((r) => r.left.isPositive())
        .slice(0, 200)
        .map((r) => ({
          orderId: r.order_id,
          orderNumber: r.number,
          orderedAt: r.created_at.toISOString(),
          orderLineId: r.line_id,
          variantId: r.variant_id,
          sku: r.sku_snapshot,
          productName: r.name_snapshot,
          quantity: r.received.toString(),
          returnable: r.left.toString(),
        }));
    });
  }

  record(ctx: RequestContext, body: Distribution.RouteReturnBody): Promise<Distribution.RouteReturnResult> {
    return this.uow.run(ctx, { idempotency: { key: body.clientOperationId, scope: 'distribution.return', request: body } }, async (tx) => {
      const distributor = await distributorOf(tx.db, ctx);
      const route = await routeInProgress(tx.db, distributor.id);
      const stop = body.stopId ? await stopOfRoute(tx.db, route.id, body.stopId) : null;

      const ids = [...new Set(body.lines.map((l) => l.orderLineId))];
      if (ids.length !== body.lines.length) {
        throw new AppError('VALIDATION_FAILED', undefined, { errors: [{ path: 'body.lines', message: 'Ligne en double', code: 'invalid' }] });
      }
      // Verrou des commandes (ordre fixe) AVANT le calcul : deux reprises simultanées
      // ne dépassent pas la quantité reçue par le client.
      const orderIds = await tx.db
        .selectFrom('sales.order_lines as l')
        .innerJoin('sales.orders as o', 'o.id', 'l.order_id')
        .select('o.id')
        .distinct()
        .where('l.id', 'in', ids)
        .execute();
      if (orderIds.length > 0) {
        await tx.db.selectFrom('sales.orders').select('id').where('id', 'in', orderIds.map((o) => o.id)).orderBy('id').forUpdate().execute();
      }
      const states = await lineStates(tx.db, sql`l.id = ANY (${ids}::uuid[])`);
      const byId = new Map(states.map((l) => [l.line_id, l]));
      const plan = body.lines.map((r, i) => {
        const line = byId.get(r.orderLineId);
        const bad = (message: string, field = 'orderLineId') =>
          new AppError('VALIDATION_FAILED', undefined, { errors: [{ path: `body.lines.${i}.${field}`, message, code: 'invalid' }] });
        if (!line) throw bad('Ligne non retournable');
        if (stop?.customer_id && line.customer_id !== stop.customer_id) throw bad('Commande d’un autre client que celui de l’arrêt');
        const qty = Quantity.of(r.quantity);
        if (qty.gt(line.left)) throw bad(`Au plus ${line.left.toString()}`, 'quantity');
        const ratio = new Decimal(qty.toString()).dividedBy(line.quantity);
        return { request: r, line, qty, qtyBase: Quantity.of(line.quantity_base).mul(ratio).round() };
      });

      const customerLocation = await this.inventory.virtualLocation(tx, 'CUSTOMER');
      const groups = new Map<string, typeof plan>();
      for (const p of plan) groups.set(p.line.order_id, [...(groups.get(p.line.order_id) ?? []), p]);

      // Stock d'abord (verrous des soldes), numéros en dernier.
      const returns = [...groups].map(([orderId, items]) => ({ id: newId(), orderId, customerId: items[0]!.line.customer_id, items }));
      for (const r of returns) {
        await this.inventory.move(tx, {
          from: customerLocation,
          to: route.vehicleLocationId,
          reason: 'RETURN',
          sourceType: 'RETURN',
          sourceId: r.id,
          lines: r.items.map((p) => ({ variantId: p.line.variant_id, batchId: null, quantity: p.qtyBase, unitCost: p.line.unit_cost_snapshot })),
        });
      }
      const result: Distribution.RouteReturnResult['returns'] = [];
      for (const r of returns) {
        const number = await this.numbering.next(tx, 'RETURN', route.series);
        await tx.db
          .insertInto('sales.returns')
          .values({
            id: r.id,
            company_id: ctx.companyId!,
            number,
            order_id: r.orderId,
            channel: 'DISTRIBUTION',
            customer_id: r.customerId,
            route_id: route.id,
            status: 'RECEIVED',
            receive_location_id: route.vehicleLocationId,
          })
          .execute();
        await tx.db
          .insertInto('sales.return_lines')
          .values(
            r.items.map((p) => ({
              return_id: r.id,
              order_line_id: p.line.line_id,
              variant_id: p.line.variant_id,
              quantity: p.qty.toString(),
              condition: p.request.reason === 'DAMAGED' ? 'DAMAGED' : 'UNKNOWN',
              reason: p.request.reason,
              note: p.request.note ?? null,
            })),
          )
          .execute();
        tx.outbox.publish('distribution.return.received', { returnId: r.id, orderId: r.orderId, routeId: route.id }, { aggregateId: r.id, branchId: route.branchId });
        result.push({ id: r.id, number, orderId: r.orderId, status: 'RECEIVED' });
      }
      return { returns: result };
    });
  }
}

interface LineState {
  order_id: string;
  number: string;
  created_at: Date;
  customer_id: string | null;
  line_id: string;
  variant_id: string;
  sku_snapshot: string;
  name_snapshot: string;
  quantity: string;
  quantity_base: string;
  unit_cost_snapshot: string;
  /** Quantité réellement reçue par le client (livraison partielle : ce qui est sorti du camion). */
  received: Quantity;
  /** Reçue − déjà reprise (retours non refusés). */
  left: Quantity;
}

/** Lignes vendues récemment (fenêtre de reprise), avec ce que le client a reçu et ce qui est déjà revenu. */
async function lineStates(db: Db, filter: RawBuilder<unknown>): Promise<LineState[]> {
  const { rows } = await sql<Omit<LineState, 'received' | 'left'> & { received: string; returned: string }>`
    SELECT o.id AS order_id, o.number, o.created_at, o.customer_id, l.id AS line_id, l.variant_id, l.sku_snapshot,
           l.name_snapshot, l.quantity, l.quantity_base, l.unit_cost_snapshot,
           CASE WHEN EXISTS (SELECT 1 FROM distribution.delivery_assignments da WHERE da.order_id = o.id AND da.status = 'PARTIAL')
                THEN least(l.quantity, round((SELECT coalesce(sum(m.quantity), 0) FROM inventory.stock_movements m
                                               WHERE m.source_type = 'DELIVERY' AND m.source_id = o.id AND m.reason = 'SALE'
                                                 AND m.variant_id = l.variant_id) * l.quantity / l.quantity_base, 3))
                ELSE l.quantity END AS received,
           coalesce((SELECT sum(rl.quantity) FROM sales.return_lines rl JOIN sales.returns r ON r.id = rl.return_id
                     WHERE rl.order_line_id = l.id AND r.status <> 'REJECTED'), 0) AS returned
    FROM sales.orders o
    JOIN sales.order_lines l ON l.order_id = o.id
    WHERE ${filter}
      AND o.status = ANY (${RETURNABLE_ORDERS}::text[])
      AND o.created_at >= now() - make_interval(days => ${RETURN_WINDOW_DAYS})
    ORDER BY o.created_at DESC, l.line_no`.execute(db);
  return rows.map(({ received, returned, ...r }) => {
    const got = Quantity.of(received);
    const left = got.sub(Quantity.of(returned));
    return { ...r, received: got, left: left.isPositive() ? left : Quantity.zero() };
  });
}
