import { Injectable } from '@nestjs/common';
import type { RequestContext } from '@erp/kernel';
import { InventoryApi } from '../../inventory';
import { UnitOfWork } from '../../platform';
import { SalesApi } from './sales-api';

/**
 * Job (worker, chaque minute) : une commande PENDING dont la réservation a
 * expiré est annulée et son stock libéré. Une transaction par commande, ligne
 * verrouillée en SKIP LOCKED : plusieurs workers ne traitent jamais la même.
 */
@Injectable()
export class ExpirePendingOrders {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly sales: SalesApi,
    private readonly inventory: InventoryApi,
  ) {}

  async run(contextFor: (companyId: string | null) => RequestContext, batchSize = 50): Promise<number> {
    const candidates = await this.uow.run(contextFor(null), {}, async (tx) => {
      const lineIds = await this.inventory.expiredReservationOrderLines(tx, batchSize * 10);
      return this.sales.pendingOrdersOfLines(tx, lineIds, batchSize);
    });

    let cancelled = 0;
    for (const candidate of candidates) {
      const done = await this.uow.run(contextFor(candidate.companyId), { reason: 'Réservation expirée : commande non confirmée' }, async (tx) => {
        const order = await this.sales.cancelPendingOrder(tx, candidate.orderId);
        if (!order) return false;
        await this.inventory.releaseForOrderLines(tx, order.lineIds, 'EXPIRED');
        tx.outbox.publish('sales.order.cancelled', { orderId: candidate.orderId, reason: 'RESERVATION_EXPIRED' }, { aggregateId: candidate.orderId, branchId: order.branchId });
        return true;
      });
      if (done) cancelled++;
    }
    return cancelled;
  }
}
