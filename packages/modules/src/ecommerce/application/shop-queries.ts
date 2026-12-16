import { Injectable } from '@nestjs/common';
import type { Ecommerce } from '@erp/contracts';
import { Money, type RequestContext } from '@erp/kernel';
import { UnitOfWork } from '../../platform';

/** Lectures propres à la boutique (tables du schéma ecommerce). */
@Injectable()
export class ShopQueries {
  constructor(private readonly uow: UnitOfWork) {}

  /** Modes de livraison proposés pour une wilaya (écran de livraison, avant le checkout). */
  shippingRates(ctx: RequestContext, wilayaCode: number): Promise<Ecommerce.ShopShippingRate[]> {
    return this.uow.read(ctx, async (db) => {
      const rows = await db
        .selectFrom('ecommerce.shipping_rates')
        .select(['method', 'fee', 'free_threshold', 'delay_days'])
        .where('wilaya_code', '=', wilayaCode)
        .orderBy('fee')
        .execute();
      return rows.map((r) => ({
        method: r.method as Ecommerce.ShopShippingRate['method'],
        fee: Money.of(r.fee).toString(),
        freeThreshold: r.free_threshold === null ? null : Money.of(r.free_threshold).toString(),
        delayDays: r.delay_days,
      }));
    });
  }

  /**
   * Suivi des expéditions d'une commande. L'appartenance de la commande au
   * client est vérifiée AVANT par le module sales (CustomerAccount.assertOwnOrder).
   */
  tracking(ctx: RequestContext, orderId: string): Promise<Ecommerce.OrderTracking> {
    return this.uow.read(ctx, async (db) => {
      const shipments = await db
        .selectFrom('ecommerce.shipments')
        .select(['id', 'method', 'carrier', 'tracking_number', 'status', 'shipped_at', 'delivered_at'])
        .where('order_id', '=', orderId)
        .orderBy('id')
        .execute();
      const ids = shipments.map((s) => s.id);
      const events = ids.length
        ? await db
            .selectFrom('ecommerce.shipment_events')
            .select(['shipment_id', 'status', 'occurred_at'])
            .where('shipment_id', 'in', ids)
            .orderBy('occurred_at')
            .execute()
        : [];
      return {
        orderId,
        shipments: shipments.map((s) => ({
          id: s.id,
          method: s.method,
          carrier: s.carrier,
          trackingNumber: s.tracking_number,
          status: s.status,
          shippedAt: s.shipped_at?.toISOString() ?? null,
          deliveredAt: s.delivered_at?.toISOString() ?? null,
          events: events
            .filter((e) => e.shipment_id === s.id)
            .map((e) => ({ status: e.status, occurredAt: e.occurred_at.toISOString() })),
        })),
      };
    });
  }
}
