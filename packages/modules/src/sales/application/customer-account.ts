import { Injectable } from '@nestjs/common';
import type { Ecommerce, Page } from '@erp/contracts';
import { Money, newId, Quantity, type RequestContext, requireUserId } from '@erp/kernel';
import type { DB } from '@erp/db';
import { sql, type Transaction } from 'kysely';
import { decodeCursor, encodeCursor, notFound, UnitOfWork } from '../../platform';
import { SalesApi } from './sales-api';

/**
 * Espace client de la boutique (web et application mobile) : commandes et
 * adresses du client connecté.
 *
 * Sur l'audience WEB, le périmètre RLS couvre toute la société : la RLS ne
 * cloisonne donc PAS les clients entre eux. Chaque requête de ce fichier filtre
 * explicitement sur les fiches client rattachées à l'utilisateur ; une commande
 * d'un autre client répond 404, comme une commande inexistante.
 */
@Injectable()
export class CustomerAccount {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly sales: SalesApi,
  ) {}

  listOrders(ctx: RequestContext, query: Ecommerce.MyOrderListQuery): Promise<Page<Ecommerce.MyOrderSummary>> {
    const after = decodeCursor(query.cursor, 1);
    return this.uow.read(ctx, async (db) => {
      const customerIds = await this.customerIdsOf(db, requireUserId(ctx));
      if (customerIds.length === 0) return { items: [], nextCursor: null };

      // Les identifiants UUIDv7 sont croissants dans le temps : tri par id = tri chronologique.
      let q = db
        .selectFrom('sales.orders as o')
        .select([
          'o.id',
          'o.number',
          'o.sales_channel',
          'o.status',
          'o.payment_status',
          'o.fulfillment_status',
          'o.grand_total',
          'o.currency_code',
          'o.created_at',
          sql<number>`(SELECT count(*)::int FROM sales.order_lines l WHERE l.order_id = o.id)`.as('item_count'),
        ])
        .where('o.customer_id', 'in', customerIds)
        .where('o.status', '<>', 'DRAFT')
        .orderBy('o.id', 'desc')
        .limit(query.limit + 1);
      if (query.status) q = q.where('o.status', '=', query.status);
      if (after?.[0]) q = q.where('o.id', '<', after[0]);
      const rows = await q.execute();

      const page = rows.slice(0, query.limit);
      const last = page[page.length - 1];
      return {
        items: page.map((o) => ({
          id: o.id,
          number: o.number,
          channel: o.sales_channel,
          status: o.status,
          paymentStatus: o.payment_status,
          fulfillmentStatus: o.fulfillment_status,
          grandTotal: Money.of(o.grand_total).toString(),
          currency: o.currency_code,
          itemCount: o.item_count,
          createdAt: o.created_at.toISOString(),
        })),
        nextCursor: rows.length > query.limit && last ? encodeCursor([last.id]) : null,
      };
    });
  }

  getOrder(ctx: RequestContext, orderId: string): Promise<Ecommerce.MyOrderDetail> {
    return this.uow.read(ctx, async (db) => {
      const customerIds = await this.customerIdsOf(db, requireUserId(ctx));
      if (customerIds.length === 0) throw notFound('order');
      const o = await db
        .selectFrom('sales.orders')
        .select([
          'id', 'number', 'sales_channel', 'status', 'payment_status', 'fulfillment_status', 'currency_code', 'subtotal',
          'discount_total', 'tax_total', 'shipping_total', 'stamp_duty', 'grand_total', 'shipping_snapshot', 'created_at', 'confirmed_at',
        ])
        .where('id', '=', orderId)
        .where('customer_id', 'in', customerIds)
        .where('status', '<>', 'DRAFT')
        .executeTakeFirst();
      if (!o) throw notFound('order');

      const lines = await db
        .selectFrom('sales.order_lines')
        .select(['line_no', 'variant_id', 'sku_snapshot', 'name_snapshot', 'quantity', 'unit_price', 'discount_amount', 'line_total'])
        .where('order_id', '=', o.id)
        .orderBy('line_no')
        .execute();

      return {
        id: o.id,
        number: o.number,
        channel: o.sales_channel,
        status: o.status,
        paymentStatus: o.payment_status,
        fulfillmentStatus: o.fulfillment_status,
        currency: o.currency_code,
        totals: {
          subtotal: Money.of(o.subtotal).toString(),
          discountTotal: Money.of(o.discount_total).toString(),
          taxTotal: Money.of(o.tax_total).toString(),
          shippingTotal: Money.of(o.shipping_total).toString(),
          stampDuty: Money.of(o.stamp_duty).toString(),
          grandTotal: Money.of(o.grand_total).toString(),
        },
        shipping: (o.shipping_snapshot as Record<string, unknown> | null) ?? null,
        createdAt: o.created_at.toISOString(),
        confirmedAt: o.confirmed_at?.toISOString() ?? null,
        lines: lines.map((l) => ({
          lineNo: l.line_no,
          variantId: l.variant_id,
          sku: l.sku_snapshot,
          name: l.name_snapshot,
          quantity: Quantity.of(l.quantity).toString(),
          unitPrice: Money.of(l.unit_price).toString(),
          discountAmount: Money.of(l.discount_amount).toString(),
          lineTotal: Money.of(l.line_total).toString(),
        })),
      };
    });
  }

  /** Vérifie que la commande appartient au client connecté (404 sinon), pour les lectures d'autres modules. */
  async assertOwnOrder(ctx: RequestContext, orderId: string): Promise<void> {
    await this.uow.read(ctx, async (db) => {
      const customerIds = await this.customerIdsOf(db, requireUserId(ctx));
      const found = customerIds.length
        ? await db.selectFrom('sales.orders').select('id').where('id', '=', orderId).where('customer_id', 'in', customerIds).executeTakeFirst()
        : undefined;
      if (!found) throw notFound('order');
    });
  }

  listAddresses(ctx: RequestContext): Promise<Ecommerce.CustomerAddress[]> {
    return this.uow.read(ctx, async (db) => {
      const customerIds = await this.customerIdsOf(db, requireUserId(ctx));
      if (customerIds.length === 0) return [];
      const rows = await db
        .selectFrom('sales.customer_addresses')
        .select(['id', 'label', 'wilaya_code', 'commune', 'address_line', 'phone', 'is_default'])
        .where('customer_id', 'in', customerIds)
        .orderBy('is_default', 'desc')
        .orderBy('id', 'desc')
        .execute();
      return rows.map(toAddress);
    });
  }

  /**
   * Nouvelle adresse de livraison. Réservé au titulaire ou à un acheteur du
   * compte client (pas au simple lecteur). Une adresse par défaut retire ce
   * statut aux autres, dans la même transaction.
   */
  addAddress(ctx: RequestContext, body: Ecommerce.CreateAddressBody): Promise<Ecommerce.CustomerAddress> {
    return this.uow.run(ctx, {}, async (tx) => {
      const customer = await this.sales.customerOfUser(tx, requireUserId(ctx));
      const isDefault =
        body.isDefault ||
        !(await tx.db.selectFrom('sales.customer_addresses').select('id').where('customer_id', '=', customer.id).limit(1).executeTakeFirst());
      if (isDefault) {
        await tx.db
          .updateTable('sales.customer_addresses')
          .set({ is_default: false })
          .where('customer_id', '=', customer.id)
          .where('is_default', '=', true)
          .execute();
      }
      const row = await tx.db
        .insertInto('sales.customer_addresses')
        .values({
          id: newId(),
          customer_id: customer.id,
          label: body.label,
          wilaya_code: body.wilayaCode,
          commune: body.commune,
          address_line: body.addressLine,
          phone: body.phone ?? null,
          is_default: isDefault,
          geo: body.location ? sql<string>`ST_SetSRID(ST_MakePoint(${body.location.lng}, ${body.location.lat}), 4326)::geography` : null,
        })
        .returning(['id', 'label', 'wilaya_code', 'commune', 'address_line', 'phone', 'is_default'])
        .executeTakeFirstOrThrow();
      return toAddress(row);
    });
  }

  /** Fiches client (non archivées) auxquelles l'utilisateur a accès, quel que soit son rôle. */
  private async customerIdsOf(db: Transaction<DB>, userId: string): Promise<string[]> {
    const rows = await db
      .selectFrom('sales.customer_users as cu')
      .innerJoin('sales.customers as c', 'c.id', 'cu.customer_id')
      .select('c.id')
      .where('cu.user_id', '=', userId)
      .where('c.status', '<>', 'ARCHIVED')
      .execute();
    return rows.map((r) => r.id);
  }
}

function toAddress(a: {
  id: string;
  label: string;
  wilaya_code: number;
  commune: string;
  address_line: string;
  phone: string | null;
  is_default: boolean;
}): Ecommerce.CustomerAddress {
  return {
    id: a.id,
    label: a.label,
    wilayaCode: a.wilaya_code,
    commune: a.commune,
    addressLine: a.address_line,
    phone: a.phone,
    isDefault: a.is_default,
  };
}
