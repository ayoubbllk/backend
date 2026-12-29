import { Injectable } from '@nestjs/common';
import type { Ecommerce } from '@erp/contracts';
import { AppError, Money, Quantity, type RequestContext, requireUserId } from '@erp/kernel';
import { sql } from 'kysely';
import { InventoryApi } from '../../inventory';
import { assertAllowed, decodeCursor, encodeCursor, likePattern, notFound, type TxContext, UnitOfWork } from '../../platform';
import { SalesApi } from '../../sales';

type Db = Pick<TxContext, 'db'>['db'];
type ShipmentStatus = Ecommerce.Shipment['status'];

/** Permissions qui ouvrent l'administration des commandes en ligne : l'une suffit. */
export const ECOM_READ = ['ecommerce.manage', 'orders.fulfil', 'shipments.manage'];

/**
 * Commandes de la boutique en ligne : confirmation (paiement à la livraison vérifié par
 * téléphone : les réservations n'expirent plus), préparation, expédition avec suivi
 * (sortie de stock à l'expédition, retour en stock si le colis revient), annulation.
 */
@Injectable()
export class OnlineOrders {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly sales: SalesApi,
    private readonly inventory: InventoryApi,
  ) {}

  summary(ctx: RequestContext): Promise<{ toConfirm: number; toShip: number; inDelivery: number; deliveredToday: number; pendingReviews: number; idleCarts: number; publishedProducts: number; unpublishedProducts: number }> {
    return this.uow.read(ctx, async (db) => {
      const r = (
        await sql<{ to_confirm: number; to_ship: number; in_delivery: number; delivered_today: number; reviews: number; carts: number; published: number; unpublished: number }>`
          SELECT
            (SELECT count(*)::int FROM sales.orders o WHERE o.sales_channel IN ('WEB','MOBILE') AND o.status = 'PENDING') AS to_confirm,
            (SELECT count(*)::int FROM sales.orders o WHERE o.sales_channel IN ('WEB','MOBILE') AND o.status IN ('CONFIRMED','PREPARING','READY') ${noActiveShipment}) AS to_ship,
            (SELECT count(*)::int FROM sales.orders o WHERE o.sales_channel IN ('WEB','MOBILE') AND o.status = 'OUT_FOR_DELIVERY') AS in_delivery,
            (SELECT count(*)::int FROM ecommerce.shipments s JOIN sales.orders o ON o.id = s.order_id WHERE s.status = 'DELIVERED' AND s.delivered_at::date = current_date) AS delivered_today,
            (SELECT count(*)::int FROM ecommerce.product_reviews r JOIN catalog.products p ON p.id = r.product_id WHERE r.status = 'PENDING') AS reviews,
            (SELECT count(*)::int FROM ecommerce.carts c WHERE c.status = 'ACTIVE' AND c.updated_at < now() - interval '24 hours'
               AND EXISTS (SELECT 1 FROM ecommerce.cart_items i WHERE i.cart_id = c.id)) AS carts,
            (SELECT count(*)::int FROM catalog.products p WHERE p.status = 'ACTIVE' AND p.is_published) AS published,
            (SELECT count(*)::int FROM catalog.products p WHERE p.status = 'ACTIVE' AND NOT p.is_published) AS unpublished`.execute(db)
      ).rows[0]!;
      return {
        toConfirm: r.to_confirm,
        toShip: r.to_ship,
        inDelivery: r.in_delivery,
        deliveredToday: r.delivered_today,
        pendingReviews: r.reviews,
        idleCarts: r.carts,
        publishedProducts: r.published,
        unpublishedProducts: r.unpublished,
      };
    });
  }

  list(ctx: RequestContext, query: { queue: 'TO_CONFIRM' | 'TO_SHIP' | 'IN_DELIVERY' | 'DONE' | 'CANCELLED' | 'ALL'; q?: string; cursor?: string; limit: number }): Promise<{ items: Ecommerce.OnlineOrderRow[]; nextCursor: string | null }> {
    return this.uow.read(ctx, async (db) => {
      const after = decodeCursor(query.cursor, 2);
      const queue = {
        TO_CONFIRM: sql`AND o.status = 'PENDING'`,
        TO_SHIP: sql`AND o.status IN ('CONFIRMED','PREPARING','READY') ${noActiveShipment}`,
        IN_DELIVERY: sql`AND (o.status = 'OUT_FOR_DELIVERY' OR (o.status IN ('CONFIRMED','PREPARING','READY') AND NOT (TRUE ${noActiveShipment})))`,
        DONE: sql`AND o.status IN ('DELIVERED','COMPLETED','PARTIALLY_RETURNED','RETURNED')`,
        CANCELLED: sql`AND o.status = 'CANCELLED'`,
        ALL: sql``,
      }[query.queue];
      const q = query.q ? likePattern(query.q) : null;
      const rows = await sql<RowDb & { k: string }>`
        SELECT ${rowColumns}, o.created_at::text AS k
        FROM sales.orders o JOIN sales.customers c ON c.id = o.customer_id
        WHERE o.sales_channel IN ('WEB','MOBILE') ${queue}
          ${q ? sql`AND (o.number ILIKE ${q} OR c.display_name ILIKE ${q} OR coalesce(c.phone, '') ILIKE ${q})` : sql``}
          ${after ? sql`AND (o.created_at, o.id) < (${after[0]}::timestamptz, ${after[1]}::uuid)` : sql``}
        ORDER BY o.created_at DESC, o.id DESC LIMIT ${query.limit + 1}`.execute(db);
      const page = rows.rows.slice(0, query.limit);
      const last = page[page.length - 1];
      return { items: page.map(toRow), nextCursor: rows.rows.length > query.limit && last ? encodeCursor([last.k, last.id]) : null };
    });
  }

  get(ctx: RequestContext, id: string): Promise<Ecommerce.OnlineOrderDetail> {
    return this.uow.read(ctx, (db) => this.detail(db, id));
  }

  /** Confirmer (appel au client : paiement à la livraison), préparer, annuler (motif). */
  action(ctx: RequestContext, id: string, action: 'confirm' | 'prepare' | 'cancel', reason?: string): Promise<Ecommerce.OnlineOrderDetail> {
    if (action === 'cancel' && !reason) throw new AppError('VALIDATION_FAILED', 'Motif obligatoire', { field: 'reason' });
    const label = { confirm: 'Commande en ligne confirmée auprès du client', prepare: 'Préparation de la commande en ligne', cancel: 'Annulation de la commande en ligne' }[action];
    return this.uow.run(ctx, { reason: reason ? `${label} — ${reason}` : label }, async (tx) => {
      const order = await this.sales.lockOnlineOrder(tx, id);
      if (action === 'confirm') {
        assertAllowed(ctx, 'ecommerce.manage', { branchId: order.branchId });
        if (order.status !== 'PENDING') throw new AppError('INVALID_TRANSITION', undefined, { status: order.status });
        const customer = await this.sales.customerForSale(tx, order.customerId);
        if (customer.status !== 'ACTIVE') throw new AppError('CUSTOMER_BLOCKED', undefined, { customerId: customer.id });
        const kept = await this.inventory.keepReservations(tx, order.lines.map((l) => l.id));
        if (kept.size !== order.lines.length) throw new AppError('RESERVATION_INVALID', 'Réservation expirée : la commande sera annulée par le système, le client doit commander à nouveau');
        await this.sales.setOnlineOrderStatus(tx, order, 'CONFIRMED');
        tx.outbox.publish('ecommerce.order.confirmed', { orderId: order.id, customerId: order.customerId, number: order.number }, { aggregateId: order.id, branchId: order.branchId });
      } else if (action === 'prepare') {
        assertAllowed(ctx, 'orders.fulfil', { branchId: order.branchId });
        if (order.status !== 'CONFIRMED') throw new AppError('INVALID_TRANSITION', undefined, { status: order.status });
        await this.sales.setOnlineOrderStatus(tx, order, 'PREPARING');
      } else {
        assertAllowed(ctx, 'ecommerce.manage', { branchId: order.branchId });
        if (!['PENDING', 'CONFIRMED', 'PREPARING', 'READY'].includes(order.status)) throw new AppError('INVALID_TRANSITION', 'Commande expédiée : attendre le retour du colis ou passer par un retour client', { status: order.status });
        if (await this.activeShipment(tx.db, id)) throw new AppError('BUSINESS_RULE_VIOLATED', 'Expédition en cours : la déclarer en échec ou retournée d’abord');
        await this.inventory.releaseForOrderLines(tx, order.lines.map((l) => l.id), 'RELEASED');
        await this.sales.setOnlineOrderStatus(tx, order, 'CANCELLED', { reason: reason! });
      }
      return this.detail(tx.db, id);
    });
  }

  /** Expédition de toute la commande : mode du client par défaut, transporteur et suivi. */
  createShipment(ctx: RequestContext, id: string, body: { method?: 'HOME' | 'STOP_DESK' | 'PICKUP_STORE'; carrier?: string; trackingNumber?: string }): Promise<Ecommerce.OnlineOrderDetail> {
    return this.uow.run(ctx, { reason: 'Expédition créée' }, async (tx) => {
      const order = await this.sales.lockOnlineOrder(tx, id);
      assertAllowed(ctx, 'shipments.manage', { branchId: order.branchId });
      if (!['CONFIRMED', 'PREPARING', 'READY'].includes(order.status)) throw new AppError('INVALID_TRANSITION', 'Confirmer la commande avant de l’expédier', { status: order.status });
      if (await this.activeShipment(tx.db, id)) throw new AppError('CONFLICT', 'Une expédition est déjà en cours pour cette commande');
      const method = body.method ?? (order.snapshot.method as 'HOME' | 'STOP_DESK' | 'PICKUP_STORE' | undefined) ?? 'HOME';
      if (method !== 'PICKUP_STORE' && !body.carrier) throw new AppError('BUSINESS_RULE_VIOLATED', 'Transporteur obligatoire pour une livraison');
      const fee = typeof order.snapshot.fee === 'string' ? Money.of(order.snapshot.fee) : Money.zero();
      const s = await sql<{ id: string }>`
        INSERT INTO ecommerce.shipments (order_id, carrier, method, tracking_number, fee)
        VALUES (${id}::uuid, ${method === 'PICKUP_STORE' ? null : body.carrier!}, ${method}, ${body.trackingNumber ?? null}, ${fee.toString()}::numeric) RETURNING id`.execute(tx.db);
      const shipmentId = s.rows[0]!.id;
      for (const l of order.lines) {
        await sql`INSERT INTO ecommerce.shipment_lines (shipment_id, order_line_id, quantity) VALUES (${shipmentId}::uuid, ${l.id}::uuid, ${l.quantity}::numeric)`.execute(tx.db);
      }
      await this.event(tx, shipmentId, 'PENDING', 'Expédition créée');
      if (order.status !== 'READY') await this.sales.setOnlineOrderStatus(tx, order, 'READY');
      return this.detail(tx.db, id);
    });
  }

  /**
   * Suivi : pris en charge, expédié (sortie de stock, une seule fois), en transit, livré
   * (commande livrée), échec (commande de nouveau prête), retourné (stock réintégré au coût
   * de sortie, commande annulée). Chaque étape est journalisée.
   */
  updateShipment(ctx: RequestContext, id: string, shipmentId: string, body: { status: Exclude<ShipmentStatus, 'PENDING'>; note?: string; trackingNumber?: string }): Promise<Ecommerce.OnlineOrderDetail> {
    return this.uow.run(ctx, { reason: `Expédition : ${body.status}` }, async (tx) => {
      const order = await this.sales.lockOnlineOrder(tx, id);
      assertAllowed(ctx, 'shipments.manage', { branchId: order.branchId });
      const s = (
        await sql<{ status: ShipmentStatus; shipped_at: Date | null }>`
          SELECT status, shipped_at FROM ecommerce.shipments WHERE id = ${shipmentId}::uuid AND order_id = ${id}::uuid FOR UPDATE`.execute(tx.db)
      ).rows[0];
      if (!s) throw notFound('shipment');
      if (body.status === 'RETURNED' && s.status === 'DELIVERED') throw new AppError('BUSINESS_RULE_VIOLATED', 'Colis livré : enregistrer un retour client (Ventes, Retours)');
      if (body.status === 'SHIPPED' && !s.shipped_at) {
        const costs = await this.inventory.issueReserved(tx, { orderLineIds: order.lines.map((l) => l.id), sourceType: 'SHIPMENT', sourceId: shipmentId });
        if (costs.size !== order.lines.length) throw new AppError('RESERVATION_INVALID', 'Réservation absente pour une ligne');
        await this.sales.setOnlineOrderStatus(tx, order, 'OUT_FOR_DELIVERY', { lineCosts: costs });
        const sent = (await sql<{ carrier: string | null; tracking_number: string | null }>`SELECT carrier, coalesce(${body.trackingNumber ?? null}, tracking_number) AS tracking_number FROM ecommerce.shipments WHERE id = ${shipmentId}::uuid`.execute(tx.db)).rows[0]!;
        tx.outbox.publish('ecommerce.shipment.shipped', { orderId: order.id, customerId: order.customerId, number: order.number, carrier: sent.carrier, trackingNumber: sent.tracking_number }, { aggregateId: shipmentId, branchId: order.branchId });
      } else if (body.status === 'SHIPPED' && order.status === 'READY') {
        await this.sales.setOnlineOrderStatus(tx, order, 'OUT_FOR_DELIVERY');
      }
      // La transition de l'expédition est contrôlée par la base (machine « shipment »).
      await sql`
        UPDATE ecommerce.shipments SET status = ${body.status},
          tracking_number = coalesce(${body.trackingNumber ?? null}, tracking_number),
          shipped_at = CASE WHEN ${body.status} = 'SHIPPED' THEN coalesce(shipped_at, now()) ELSE shipped_at END,
          delivered_at = CASE WHEN ${body.status} = 'DELIVERED' THEN now() ELSE delivered_at END
        WHERE id = ${shipmentId}::uuid`.execute(tx.db);
      if (body.status === 'DELIVERED') {
        if (order.status !== 'OUT_FOR_DELIVERY') throw new AppError('INVALID_TRANSITION', 'Colis non expédié', { status: order.status });
        await this.sales.setOnlineOrderStatus(tx, order, 'DELIVERED');
        // Le client est prévenu dans l'application (« Commande livrée »).
        tx.outbox.publish('ecommerce.shipment.delivered', { orderId: order.id, customerId: order.customerId, number: order.number }, { aggregateId: shipmentId, branchId: order.branchId });
      }
      if (body.status === 'FAILED' && order.status === 'OUT_FOR_DELIVERY') await this.sales.setOnlineOrderStatus(tx, order, 'READY');
      if (body.status === 'RETURNED') {
        if (s.shipped_at) {
          const customer = await this.inventory.virtualLocation(tx, 'CUSTOMER');
          const byLocation = new Map<string, typeof order.lines>();
          for (const l of order.lines) byLocation.set(l.locationId!, [...(byLocation.get(l.locationId!) ?? []), l]);
          for (const [location, lines] of byLocation) {
            await this.inventory.move(tx, {
              from: customer,
              to: location,
              reason: 'RETURN',
              sourceType: 'SHIPMENT',
              sourceId: shipmentId,
              lines: lines.map((l) => ({ variantId: l.variantId, batchId: null, quantity: Quantity.of(l.quantityBase), unitCost: l.unitCost })),
            });
          }
        }
        await this.sales.setOnlineOrderStatus(tx, order, 'CANCELLED', { reason: 'Colis retourné à l’expéditeur' });
      }
      await this.event(tx, shipmentId, body.status, body.note ?? null);
      return this.detail(tx.db, id);
    });
  }

  private async event(tx: TxContext, shipmentId: string, status: string, note: string | null) {
    await sql`
      INSERT INTO ecommerce.shipment_events (shipment_id, status, occurred_at, payload)
      VALUES (${shipmentId}::uuid, ${status}, now(), ${JSON.stringify({ note, userId: requireUserId(tx.ctx) })}::jsonb)`.execute(tx.db);
  }

  private async activeShipment(db: Db, orderId: string): Promise<boolean> {
    const r = await sql`SELECT 1 FROM ecommerce.shipments WHERE order_id = ${orderId}::uuid AND status NOT IN ('FAILED', 'RETURNED')`.execute(db);
    return r.rows.length > 0;
  }

  private async detail(db: Db, id: string): Promise<Ecommerce.OnlineOrderDetail> {
    const o = (
      await sql<RowDb & { subtotal: string; discount_total: string; tax_total: string; shipping_total: string; stamp_duty: string; snapshot: Record<string, unknown> | null }>`
        SELECT ${rowColumns}, o.subtotal::text, o.discount_total::text, o.tax_total::text, o.shipping_total::text, o.stamp_duty::text, o.shipping_snapshot AS snapshot
        FROM sales.orders o JOIN sales.customers c ON c.id = o.customer_id
        WHERE o.id = ${id}::uuid AND o.sales_channel IN ('WEB','MOBILE')`.execute(db)
    ).rows[0];
    if (!o) throw notFound('order');
    const lines = await sql<{ id: string; sku: string; name: string; quantity: string; unit_price: string; discount_amount: string; line_total: string }>`
      SELECT id, sku_snapshot AS sku, name_snapshot AS name, quantity::text, unit_price::text, discount_amount::text, line_total::text
      FROM sales.order_lines WHERE order_id = ${id}::uuid ORDER BY line_no`.execute(db);
    const shipments = await sql<{ id: string; method: Ecommerce.Shipment['method']; carrier: string | null; tracking_number: string | null; status: ShipmentStatus; fee: string; shipped_at: Date | null; delivered_at: Date | null; created_at: Date }>`
      SELECT id, method, carrier, tracking_number, status, fee::text, shipped_at, delivered_at, created_at FROM ecommerce.shipments WHERE order_id = ${id}::uuid ORDER BY created_at`.execute(db);
    const events = await sql<{ shipment_id: string; status: string; occurred_at: Date; note: string | null; user: string | null }>`
      SELECT e.shipment_id, e.status, e.occurred_at, e.payload->>'note' AS note,
             (SELECT coalesce(u.email::text, u.phone) FROM core.users u WHERE u.id = (e.payload->>'userId')::uuid) AS user
      FROM ecommerce.shipment_events e JOIN ecommerce.shipments s ON s.id = e.shipment_id WHERE s.order_id = ${id}::uuid ORDER BY e.occurred_at, e.id`.execute(db);
    const attempts = await sql<{ id: string; provider: string; amount: string; status: string; created_at: Date }>`
      SELECT id, provider, amount::text, status, created_at FROM ecommerce.payment_attempts WHERE order_id = ${id}::uuid ORDER BY created_at`.execute(db);
    const snap = o.snapshot ?? {};
    const line = [snap.addressLine, snap.commune].filter((x) => typeof x === 'string' && x).join(', ');
    return {
      ...toRow(o),
      address: line || null,
      totals: {
        subtotal: Money.of(o.subtotal).toString(),
        discountTotal: Money.of(o.discount_total).toString(),
        taxTotal: Money.of(o.tax_total).toString(),
        shippingTotal: Money.of(o.shipping_total).toString(),
        stampDuty: Money.of(o.stamp_duty).toString(),
        grandTotal: Money.of(o.grand_total).toString(),
      },
      benefits: {
        promotions: Array.isArray(snap.promotions) ? (snap.promotions as Array<{ code: string; discount: string }>) : [],
        freeShipping: typeof snap.freeShipping === 'string' ? snap.freeShipping : null,
      },
      lines: lines.rows.map((l) => ({
        id: l.id,
        sku: l.sku,
        name: l.name,
        quantity: l.quantity,
        unitPrice: Money.of(l.unit_price).toString(),
        discount: Money.of(l.discount_amount).toString(),
        lineTotal: Money.of(l.line_total).toString(),
      })),
      shipments: shipments.rows.map((s) => ({
        id: s.id,
        method: s.method,
        carrier: s.carrier,
        trackingNumber: s.tracking_number,
        status: s.status,
        fee: Money.of(s.fee).toString(),
        shippedAt: s.shipped_at ? new Date(s.shipped_at).toISOString() : null,
        deliveredAt: s.delivered_at ? new Date(s.delivered_at).toISOString() : null,
        createdAt: new Date(s.created_at).toISOString(),
        events: events.rows.filter((e) => e.shipment_id === s.id).map((e) => ({ status: e.status, occurredAt: new Date(e.occurred_at).toISOString(), note: e.note, user: e.user })),
      })),
      paymentAttempts: attempts.rows.map((a) => ({ id: a.id, provider: a.provider, amount: Money.of(a.amount).toString(), status: a.status, createdAt: new Date(a.created_at).toISOString() })),
    };
  }
}

const noActiveShipment = sql`AND NOT EXISTS (SELECT 1 FROM ecommerce.shipments s WHERE s.order_id = o.id AND s.status NOT IN ('FAILED', 'RETURNED'))`;

const rowColumns = sql`
  o.id, o.number, o.sales_channel AS channel, o.status, o.payment_status, o.customer_id, c.display_name AS customer_name,
  coalesce(o.shipping_snapshot->>'phone', c.phone) AS phone, (o.shipping_snapshot->>'wilayaCode')::int AS wilaya_code, o.shipping_snapshot->>'commune' AS commune,
  o.shipping_snapshot->>'method' AS shipping_method, o.shipping_snapshot->>'couponCode' AS coupon_code, o.grand_total::text, o.created_at,
  (SELECT min(r.expires_at) FROM inventory.stock_reservations r JOIN sales.order_lines l ON l.id = r.order_line_id
    WHERE l.order_id = o.id AND r.status = 'ACTIVE' AND r.expires_at IS NOT NULL) AS expires_at,
  (SELECT json_build_object('id', s.id, 'status', s.status, 'carrier', s.carrier, 'trackingNumber', s.tracking_number)
     FROM ecommerce.shipments s WHERE s.order_id = o.id ORDER BY s.created_at DESC LIMIT 1) AS shipment`;

interface RowDb {
  id: string; number: string; channel: 'WEB' | 'MOBILE'; status: Ecommerce.OnlineOrderRow['status']; payment_status: Ecommerce.OnlineOrderRow['paymentStatus']; customer_id: string;
  customer_name: string; phone: string | null; wilaya_code: number | null; commune: string | null; shipping_method: string | null; coupon_code: string | null;
  grand_total: string; created_at: Date; expires_at: Date | null; shipment: Ecommerce.OnlineOrderRow['shipment'];
}

const toRow = (r: RowDb): Ecommerce.OnlineOrderRow => ({
  id: r.id,
  number: r.number,
  channel: r.channel,
  status: r.status,
  paymentStatus: r.payment_status,
  customerId: r.customer_id,
  customerName: r.customer_name,
  phone: r.phone,
  wilayaCode: r.wilaya_code,
  commune: r.commune,
  shippingMethod: r.shipping_method,
  couponCode: r.coupon_code,
  grandTotal: Money.of(r.grand_total).toString(),
  createdAt: new Date(r.created_at).toISOString(),
  reservationExpiresAt: r.expires_at ? new Date(r.expires_at).toISOString() : null,
  shipment: r.shipment,
});
