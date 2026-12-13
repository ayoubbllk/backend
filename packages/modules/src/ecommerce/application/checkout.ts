import { Injectable } from '@nestjs/common';
import type { Ecommerce } from '@erp/contracts';
import { AppError, Money, newId, type RequestContext } from '@erp/kernel';
import { sql } from 'kysely';
import { z } from 'zod';
import { InventoryApi } from '../../inventory';
import { DocumentNumbering, Settings, type TxContext, UnitOfWork } from '../../platform';
import { computeTotals, PricingApi, totalsToStrings } from '../../pricing';
import { SalesApi } from '../../sales';
import { Carts } from './carts';

const FulfillmentSetting = z.object({
  /** Emplacement qui prépare les commandes en ligne (entrepôt ou magasin). */
  locationId: z.uuid(),
  branchId: z.uuid(),
  /** Durée de la réservation avant annulation automatique d'une commande non confirmée. */
  reservationMinutes: z.number().int().min(5).max(7 * 24 * 60).default(120),
});

/**
 * Checkout web : une transaction crée la commande PENDING, fige les lignes au
 * prix recalculé par le serveur, réserve le stock (avec expiration) et convertit
 * le panier. Idempotent par Idempotency-Key ; la version du panier affichée au
 * client doit être la version courante (aucune commande sur un panier modifié
 * entre-temps dans un autre onglet).
 */
@Injectable()
export class Checkout {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly carts: Carts,
    private readonly pricing: PricingApi,
    private readonly inventory: InventoryApi,
    private readonly sales: SalesApi,
    private readonly numbering: DocumentNumbering,
    private readonly settings: Settings,
  ) {}

  execute(ctx: RequestContext, body: Ecommerce.CheckoutBody, idempotencyKey: string): Promise<Ecommerce.CheckoutResult> {
    return this.uow.run(ctx, { idempotency: { key: idempotencyKey, scope: 'shop.checkout', request: body } }, async (tx) => {
      const cart = await this.carts.activeCart(tx, false);
      if (cart.version !== body.cartVersion) throw new AppError('VERSION_CONFLICT', 'Le panier a changé', { currentVersion: cart.version });
      const items = await this.carts.items(tx, cart.id);
      if (items.length === 0) throw new AppError('CART_EMPTY');

      const fulfillment = await this.settings.get(tx, 'ecommerce.fulfillment', FulfillmentSetting.nullable(), null);
      if (!fulfillment) throw new AppError('CONFIG_MISSING', 'Lieu de préparation des commandes en ligne non paramétré', { setting: 'ecommerce.fulfillment' });

      const customer = await this.sales.customerForSale(tx, cart.customerId);
      const address = await this.sales.deliveryAddress(tx, customer.id, body.addressId);
      const lines = await this.pricing.priceLines(
        tx,
        items.map((i) => ({ variantId: i.variant_id, productUnitId: i.product_unit_id, quantity: i.quantity })),
        { customerId: customer.id, branchId: fulfillment.branchId },
      );
      const goods = computeTotals(lines.map((l) => l.amounts));
      const shipping = await this.shippingFee(tx, address.wilayaCode, body.shippingMethod, goods.grandTotal);
      const totals = computeTotals(lines.map((l) => l.amounts), shipping);

      const orderId = newId();
      const lineIds = lines.map(() => newId());
      const expiresAt = new Date(Date.now() + fulfillment.reservationMinutes * 60_000);

      // Les réservations référencent les lignes : la commande est insérée d'abord. La série WEB
      // n'est partagée qu'entre checkouts, qui suivent tous cet ordre : aucun interblocage.
      const number = await this.numbering.next(tx, 'ORDER', 'WEB');
      await this.sales.insertOrder(tx, {
        id: orderId,
        number,
        channel: 'WEB',
        status: 'PENDING',
        paymentStatus: 'UNPAID',
        fulfillmentStatus: 'UNFULFILLED',
        branchId: fulfillment.branchId,
        storeId: null,
        customerId: customer.id,
        priceListId: lines[0]!.priceListId,
        totals,
        shippingSnapshot: { ...address.snapshot, method: body.shippingMethod, fee: shipping.toString(), paymentMethod: body.paymentMethod },
        lines: lines.map((l, i) => ({
          id: lineIds[i]!,
          lineNo: l.lineNo,
          variantId: l.variantId,
          productUnitId: l.productUnitId,
          sku: l.sku,
          name: l.name,
          quantity: l.quantity,
          quantityBase: l.quantityBase,
          unitPrice: l.unitPrice,
          discount: l.amounts.discount,
          taxRate: l.taxRate,
          lineTotal: l.amounts.lineTotal,
          unitCost: '0',
          fulfillLocationId: fulfillment.locationId,
        })),
      });

      await this.inventory.reserve(tx, {
        locationId: fulfillment.locationId,
        expiresAt,
        lines: lines.map((l, i) => ({ key: lineIds[i]!, variantId: l.variantId, quantityBase: l.quantityBase })),
      });

      await tx.db.updateTable('ecommerce.carts').set({ status: 'CONVERTED' }).where('id', '=', cart.id).execute();
      tx.outbox.publish('sales.order.placed', { orderId, channel: 'WEB', expiresAt: expiresAt.toISOString() }, { aggregateId: orderId, branchId: fulfillment.branchId });

      return { orderId, orderNumber: number, status: 'PENDING' as const, totals: totalsToStrings(totals), reservationExpiresAt: expiresAt.toISOString() };
    });
  }

  /** Frais de port par wilaya et mode ; gratuits au-delà du seuil paramétré. */
  private async shippingFee(tx: TxContext, wilayaCode: number, method: Ecommerce.CheckoutBody['shippingMethod'], goodsTotal: Money): Promise<Money> {
    const rate = await sql<{ fee: string; free_threshold: string | null }>`
      SELECT fee, free_threshold FROM ecommerce.shipping_rates
      WHERE company_id = ${tx.ctx.companyId}::uuid AND wilaya_code = ${wilayaCode} AND method = ${method}`.execute(tx.db);
    const row = rate.rows[0];
    if (!row) throw new AppError('BUSINESS_RULE_VIOLATED', 'Mode de livraison indisponible pour cette wilaya', { wilayaCode, method });
    if (row.free_threshold !== null && goodsTotal.gte(Money.of(row.free_threshold))) return Money.zero();
    return Money.of(row.fee);
  }
}
