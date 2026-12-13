import { Injectable } from '@nestjs/common';
import type { Sales } from '@erp/contracts';
import { Money, Quantity, type RequestContext } from '@erp/kernel';
import { assertAllowed, notFound, UnitOfWork } from '../../platform';

/** Lecture d'une commande (tous canaux), dans le périmètre « sales.read » de l'utilisateur. */
@Injectable()
export class OrderQueries {
  constructor(private readonly uow: UnitOfWork) {}

  get(ctx: RequestContext, id: string): Promise<Sales.OrderDetail> {
    return this.uow.read(ctx, async (db) => {
      const o = await db
        .selectFrom('sales.orders')
        .select([
          'id', 'number', 'sales_channel', 'status', 'payment_status', 'fulfillment_status', 'branch_id', 'store_id',
          'customer_id', 'currency_code', 'subtotal', 'discount_total', 'tax_total', 'shipping_total', 'stamp_duty',
          'grand_total', 'version', 'created_at', 'confirmed_at',
        ])
        .where('id', '=', id)
        .executeTakeFirst();
      if (!o) throw notFound('order');
      assertAllowed(ctx, 'sales.read', { branchId: o.branch_id, storeId: o.store_id });

      const lines = await db
        .selectFrom('sales.order_lines')
        .select(['id', 'line_no', 'variant_id', 'sku_snapshot', 'name_snapshot', 'quantity', 'unit_price', 'discount_amount', 'tax_rate_snapshot', 'line_total'])
        .where('order_id', '=', id)
        .orderBy('line_no')
        .execute();

      return {
        id: o.id,
        number: o.number,
        channel: o.sales_channel as Sales.OrderDetail['channel'],
        status: o.status,
        paymentStatus: o.payment_status,
        fulfillmentStatus: o.fulfillment_status,
        branchId: o.branch_id,
        storeId: o.store_id,
        customerId: o.customer_id,
        currency: o.currency_code,
        totals: {
          subtotal: Money.of(o.subtotal).toString(),
          discountTotal: Money.of(o.discount_total).toString(),
          taxTotal: Money.of(o.tax_total).toString(),
          shippingTotal: Money.of(o.shipping_total).toString(),
          stampDuty: Money.of(o.stamp_duty).toString(),
          grandTotal: Money.of(o.grand_total).toString(),
        },
        version: o.version,
        createdAt: o.created_at.toISOString(),
        confirmedAt: o.confirmed_at?.toISOString() ?? null,
        lines: lines.map((l) => ({
          id: l.id,
          lineNo: l.line_no,
          variantId: l.variant_id,
          sku: l.sku_snapshot,
          name: l.name_snapshot,
          quantity: Quantity.of(l.quantity).toString(),
          unitPrice: Money.of(l.unit_price).toString(),
          discountAmount: Money.of(l.discount_amount).toString(),
          taxRate: l.tax_rate_snapshot,
          lineTotal: Money.of(l.line_total).toString(),
        })),
      };
    });
  }
}
