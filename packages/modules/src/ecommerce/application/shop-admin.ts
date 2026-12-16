import { Injectable } from '@nestjs/common';
import type { Ecommerce } from '@erp/contracts';
import { AppError, Money, type RequestContext } from '@erp/kernel';
import { sql } from 'kysely';
import { decodeCursor, encodeCursor, notFound, UnitOfWork } from '../../platform';

/**
 * Paramétrage et suivi de la boutique : tarifs de livraison par wilaya et mode, tentatives
 * de paiement en ligne (lecture), modération des avis produits, paniers inactifs.
 */
@Injectable()
export class ShopAdmin {
  constructor(private readonly uow: UnitOfWork) {}

  shippingRates(ctx: RequestContext): Promise<Ecommerce.ShippingRate[]> {
    return this.uow.read(ctx, async (db) => (await sql<RateRow>`SELECT ${rateColumns} FROM ecommerce.shipping_rates ORDER BY wilaya_code, method`.execute(db)).rows.map(toRate));
  }

  /** Même tarif pour une ou plusieurs wilayas (création ou mise à jour). */
  upsertShippingRates(ctx: RequestContext, body: { wilayaCodes: number[]; method: 'HOME' | 'STOP_DESK' | 'PICKUP_STORE'; fee: string; freeThreshold?: string | null; delayDays?: number | null }): Promise<Ecommerce.ShippingRate[]> {
    return this.uow.run(ctx, { reason: `Tarif de livraison ${body.method}` }, async (tx) => {
      for (const w of new Set(body.wilayaCodes)) {
        await sql`
          INSERT INTO ecommerce.shipping_rates (company_id, wilaya_code, method, fee, free_threshold, delay_days)
          VALUES (${ctx.companyId}::uuid, ${w}, ${body.method}, ${Money.of(body.fee).toString()}::numeric, ${body.freeThreshold ?? null}::numeric, ${body.delayDays ?? null})
          ON CONFLICT (company_id, wilaya_code, method) DO UPDATE SET fee = EXCLUDED.fee, free_threshold = EXCLUDED.free_threshold, delay_days = EXCLUDED.delay_days`.execute(tx.db);
      }
      return (await sql<RateRow>`SELECT ${rateColumns} FROM ecommerce.shipping_rates ORDER BY wilaya_code, method`.execute(tx.db)).rows.map(toRate);
    });
  }

  removeShippingRate(ctx: RequestContext, id: string): Promise<Ecommerce.ShippingRate[]> {
    return this.uow.run(ctx, { reason: 'Tarif de livraison retiré' }, async (tx) => {
      const r = await sql`DELETE FROM ecommerce.shipping_rates WHERE id = ${id}::uuid`.execute(tx.db);
      if (!r.numAffectedRows) throw notFound('shipping_rate');
      return (await sql<RateRow>`SELECT ${rateColumns} FROM ecommerce.shipping_rates ORDER BY wilaya_code, method`.execute(tx.db)).rows.map(toRate);
    });
  }

  paymentAttempts(ctx: RequestContext, query: { status?: string; cursor?: string; limit: number }) {
    return this.uow.read(ctx, async (db) => {
      const after = decodeCursor(query.cursor, 2);
      const rows = await sql<{ id: string; order_id: string; number: string; customer_name: string; provider: string; amount: string; status: string; provider_ref: string | null; payment_number: string | null; created_at: Date; k: string }>`
        SELECT a.id, a.order_id, o.number, c.display_name AS customer_name, a.provider, a.amount::text, a.status, a.provider_ref,
               (SELECT p.number FROM finance.payments p WHERE p.id = a.payment_id) AS payment_number, a.created_at, a.created_at::text AS k
        FROM ecommerce.payment_attempts a JOIN sales.orders o ON o.id = a.order_id JOIN sales.customers c ON c.id = o.customer_id
        WHERE true ${query.status ? sql`AND a.status = ${query.status}` : sql``}
          ${after ? sql`AND (a.created_at, a.id) < (${after[0]}::timestamptz, ${after[1]}::uuid)` : sql``}
        ORDER BY a.created_at DESC, a.id DESC LIMIT ${query.limit + 1}`.execute(db);
      const page = rows.rows.slice(0, query.limit);
      const last = page[page.length - 1];
      return {
        items: page.map((a) => ({
          id: a.id,
          orderId: a.order_id,
          orderNumber: a.number,
          customerName: a.customer_name,
          provider: a.provider,
          amount: Money.of(a.amount).toString(),
          status: a.status,
          providerRef: a.provider_ref,
          paymentNumber: a.payment_number,
          createdAt: new Date(a.created_at).toISOString(),
        })),
        nextCursor: rows.rows.length > query.limit && last ? encodeCursor([last.k, last.id]) : null,
      };
    });
  }

  reviews(ctx: RequestContext, query: { status: 'PENDING' | 'PUBLISHED' | 'REJECTED'; cursor?: string; limit: number }) {
    return this.uow.read(ctx, async (db) => {
      const after = decodeCursor(query.cursor, 2);
      const rows = await sql<ReviewRow & { k: string }>`
        SELECT ${reviewColumns}, r.created_at::text AS k ${reviewFrom}
        WHERE r.status = ${query.status} ${after ? sql`AND (r.created_at, r.id) < (${after[0]}::timestamptz, ${after[1]}::uuid)` : sql``}
        ORDER BY r.created_at DESC, r.id DESC LIMIT ${query.limit + 1}`.execute(db);
      const page = rows.rows.slice(0, query.limit);
      const last = page[page.length - 1];
      return { items: page.map(toReview), nextCursor: rows.rows.length > query.limit && last ? encodeCursor([last.k, last.id]) : null };
    });
  }

  moderate(ctx: RequestContext, id: string, action: 'publish' | 'reject', reason: string) {
    return this.uow.run(ctx, { reason }, async (tx) => {
      const r = (await sql<{ status: string }>`SELECT r.status ${reviewFrom} WHERE r.id = ${id}::uuid FOR UPDATE OF r`.execute(tx.db)).rows[0];
      if (!r) throw notFound('product_review');
      if (r.status !== 'PENDING') throw new AppError('INVALID_TRANSITION', undefined, { status: r.status });
      await sql`UPDATE ecommerce.product_reviews SET status = ${action === 'publish' ? 'PUBLISHED' : 'REJECTED'} WHERE id = ${id}::uuid`.execute(tx.db);
      return toReview((await sql<ReviewRow>`SELECT ${reviewColumns} ${reviewFrom} WHERE r.id = ${id}::uuid`.execute(tx.db)).rows[0]!);
    });
  }

  /** Paniers inactifs depuis plus de 24 h (avec articles) ou déjà abandonnés ; valeur indicative au tarif du panier. */
  carts(ctx: RequestContext, query: { view: 'IDLE' | 'ABANDONED'; cursor?: string; limit: number }) {
    return this.uow.read(ctx, async (db) => {
      const after = decodeCursor(query.cursor, 2);
      const rows = await sql<{ id: string; channel: 'WEB' | 'MOBILE'; status: 'ACTIVE' | 'CONVERTED' | 'ABANDONED' | 'MERGED'; customer_name: string | null; contact: string | null; items: number; units: string; value: string; updated_at: Date; k: string }>`
        SELECT c.id, c.channel, c.status, cu.display_name AS customer_name, coalesce(u.email::text, u.phone) AS contact,
               (SELECT count(*)::int FROM ecommerce.cart_items i WHERE i.cart_id = c.id) AS items,
               (SELECT coalesce(sum(i.quantity), 0)::text FROM ecommerce.cart_items i WHERE i.cart_id = c.id) AS units,
               (SELECT coalesce(sum(i.quantity * coalesce((
                   SELECT pi.unit_price FROM catalog.price_list_items pi
                   WHERE pi.price_list_id = c.price_list_id AND pi.variant_id = i.variant_id AND pi.validity @> now()
                     AND (pi.product_unit_id IS NULL OR pi.product_unit_id = i.product_unit_id)
                   ORDER BY (pi.product_unit_id IS NOT NULL) DESC, pi.min_qty LIMIT 1), 0)), 0)::text
                FROM ecommerce.cart_items i WHERE i.cart_id = c.id) AS value,
               c.updated_at, c.updated_at::text AS k
        FROM ecommerce.carts c LEFT JOIN sales.customers cu ON cu.id = c.customer_id LEFT JOIN core.users u ON u.id = c.user_id
        WHERE ${query.view === 'IDLE' ? sql`c.status = 'ACTIVE' AND c.updated_at < now() - interval '24 hours'` : sql`c.status = 'ABANDONED'`}
          AND EXISTS (SELECT 1 FROM ecommerce.cart_items i WHERE i.cart_id = c.id)
          ${after ? sql`AND (c.updated_at, c.id) < (${after[0]}::timestamptz, ${after[1]}::uuid)` : sql``}
        ORDER BY c.updated_at DESC, c.id DESC LIMIT ${query.limit + 1}`.execute(db);
      const page = rows.rows.slice(0, query.limit);
      const last = page[page.length - 1];
      return {
        items: page.map((c) => ({
          id: c.id,
          channel: c.channel,
          status: c.status,
          customerName: c.customer_name,
          contact: c.contact,
          items: c.items,
          units: c.units,
          estimatedValue: Money.of(c.value).round().toString(),
          lastActivity: new Date(c.updated_at).toISOString(),
        })),
        nextCursor: rows.rows.length > query.limit && last ? encodeCursor([last.k, last.id]) : null,
      };
    });
  }

  /** Paniers actifs sans activité depuis N jours : marqués abandonnés (relance, statistiques). */
  sweepCarts(ctx: RequestContext, idleDays: number): Promise<{ abandoned: number }> {
    return this.uow.run(ctx, { reason: `Paniers inactifs depuis ${idleDays} jour(s) marqués abandonnés` }, async (tx) => {
      const r = await sql`
        UPDATE ecommerce.carts SET status = 'ABANDONED'
        WHERE status = 'ACTIVE' AND updated_at < now() - make_interval(days => ${idleDays})
          AND EXISTS (SELECT 1 FROM ecommerce.cart_items i WHERE i.cart_id = ecommerce.carts.id)`.execute(tx.db);
      return { abandoned: Number(r.numAffectedRows ?? 0) };
    });
  }
}

const rateColumns = sql`id, wilaya_code, method, fee::text, free_threshold::text, delay_days`;
interface RateRow { id: string; wilaya_code: number; method: Ecommerce.ShippingRate['method']; fee: string; free_threshold: string | null; delay_days: number | null }
const toRate = (r: RateRow): Ecommerce.ShippingRate => ({
  id: r.id,
  wilayaCode: r.wilaya_code,
  method: r.method,
  fee: Money.of(r.fee).toString(),
  freeThreshold: r.free_threshold === null ? null : Money.of(r.free_threshold).toString(),
  delayDays: r.delay_days,
});

const reviewFrom = sql`
  FROM ecommerce.product_reviews r JOIN catalog.products p ON p.id = r.product_id JOIN sales.customers c ON c.id = r.customer_id
  LEFT JOIN catalog.product_translations t ON t.product_id = p.id AND t.locale = 'fr' LEFT JOIN sales.orders o ON o.id = r.order_id`;
const reviewColumns = sql`r.id, r.product_id, coalesce(t.name, p.code) AS product_name, c.display_name AS customer_name, o.number AS order_number, r.rating, r.comment, r.status, r.created_at`;
interface ReviewRow { id: string; product_id: string; product_name: string; customer_name: string; order_number: string | null; rating: number; comment: string | null; status: 'PENDING' | 'PUBLISHED' | 'REJECTED'; created_at: Date }
const toReview = (r: ReviewRow) => ({
  id: r.id,
  productId: r.product_id,
  productName: r.product_name,
  customerName: r.customer_name,
  orderNumber: r.order_number,
  rating: r.rating,
  comment: r.comment,
  status: r.status,
  createdAt: new Date(r.created_at).toISOString(),
});
