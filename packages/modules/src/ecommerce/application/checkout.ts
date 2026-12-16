import { Injectable } from '@nestjs/common';
import type { Ecommerce } from '@erp/contracts';
import { AppError, Money, newId, type RequestContext } from '@erp/kernel';
import { sql } from 'kysely';
import { z } from 'zod';
import { InventoryApi } from '../../inventory';
import { DocumentNumbering, Settings, type TxContext, UnitOfWork } from '../../platform';
import { computeTotals, type DocumentTotals, type PricedLine, PricingApi, totalsToStrings, type ValidCoupon } from '../../pricing';
import { SalesApi, type SaleCustomer } from '../../sales';
import { Carts } from './carts';

const FulfillmentSetting = z.object({
  /** Emplacement qui prépare les commandes en ligne (entrepôt ou magasin). */
  locationId: z.uuid(),
  branchId: z.uuid(),
  /** Durée de la réservation avant annulation automatique d'une commande non confirmée. */
  reservationMinutes: z.number().int().min(5).max(7 * 24 * 60).default(120),
});

interface Computed {
  customer: SaleCustomer;
  address: { wilayaCode: number; snapshot: Record<string, unknown> };
  fulfillment: z.infer<typeof FulfillmentSetting>;
  lines: PricedLine[];
  totals: DocumentTotals;
  coupon: ValidCoupon | null;
  benefits: Ecommerce.CheckoutQuote['benefits'];
}

/**
 * Checkout web : une transaction crée la commande PENDING, fige les lignes au
 * prix recalculé par le serveur (promotions automatiques et coupon compris), réserve
 * le stock (avec expiration) et convertit le panier. Idempotent par Idempotency-Key ;
 * la version du panier affichée au client doit être la version courante.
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

  /** Aperçu des totaux (promotions, coupon, frais de port) sans créer de commande. */
  quote(ctx: RequestContext, body: Ecommerce.CheckoutQuoteBody): Promise<Ecommerce.CheckoutQuote> {
    return this.uow.run(ctx, {}, async (tx) => {
      const cart = await this.carts.activeCart(tx, false);
      const computed = await this.compute(tx, cart, body);
      return { totals: totalsToStrings(computed.totals), benefits: computed.benefits };
    });
  }

  execute(ctx: RequestContext, body: Ecommerce.CheckoutBody, idempotencyKey: string): Promise<Ecommerce.CheckoutResult> {
    return this.uow.run(ctx, { idempotency: { key: idempotencyKey, scope: 'shop.checkout', request: body } }, async (tx) => {
      const cart = await this.carts.activeCart(tx, false);
      if (cart.version !== body.cartVersion) throw new AppError('VERSION_CONFLICT', 'Le panier a changé', { currentVersion: cart.version });
      const { customer, address, fulfillment, lines, totals, coupon, benefits } = await this.compute(tx, cart, body);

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
        shippingSnapshot: {
          ...address.snapshot,
          method: body.shippingMethod,
          fee: benefits.shippingFee,
          paymentMethod: body.paymentMethod,
          ...(benefits.couponCode ? { couponCode: benefits.couponCode } : {}),
          ...(benefits.freeShipping ? { freeShipping: benefits.freeShipping } : {}),
          ...(benefits.promotions.length ? { promotions: benefits.promotions } : {}),
        },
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
      if (coupon) await this.pricing.redeemCoupon(tx, { couponId: coupon.couponId, customerId: customer.id, orderId });

      await this.inventory.reserve(tx, {
        locationId: fulfillment.locationId,
        expiresAt,
        lines: lines.map((l, i) => ({ key: lineIds[i]!, variantId: l.variantId, quantityBase: l.quantityBase })),
      });

      await tx.db.updateTable('ecommerce.carts').set({ status: 'CONVERTED' }).where('id', '=', cart.id).execute();
      tx.outbox.publish('sales.order.placed', { orderId, channel: 'WEB', expiresAt: expiresAt.toISOString() }, { aggregateId: orderId, branchId: fulfillment.branchId });

      return { orderId, orderNumber: number, status: 'PENDING' as const, totals: totalsToStrings(totals), benefits, reservationExpiresAt: expiresAt.toISOString() };
    });
  }

  /**
   * Prix serveur du panier : promotions automatiques du canal, promotion du coupon en
   * concurrence (une seule promotion par ligne, la meilleure), frais de port de la wilaya,
   * offerts au-delà du seuil du tarif, par une promotion « livraison offerte » ou par le coupon.
   */
  private async compute(tx: TxContext, cart: { id: string; customerId: string }, body: { addressId: string; shippingMethod: Ecommerce.CheckoutBody['shippingMethod']; couponCode?: string }): Promise<Computed> {
    const items = await this.carts.items(tx, cart.id);
    if (items.length === 0) throw new AppError('CART_EMPTY');
    const fulfillment = await this.settings.get(tx, 'ecommerce.fulfillment', FulfillmentSetting.nullable(), null);
    if (!fulfillment) throw new AppError('CONFIG_MISSING', 'Lieu de préparation des commandes en ligne non paramétré', { setting: 'ecommerce.fulfillment' });

    const customer = await this.sales.customerForSale(tx, cart.customerId);
    const address = await this.sales.deliveryAddress(tx, customer.id, body.addressId);
    const coupon = body.couponCode ? await this.pricing.validCoupon(tx, body.couponCode, 'WEB', customer.id) : null;
    const lines = await this.pricing.priceLines(
      tx,
      items.map((i) => ({ variantId: i.variant_id, productUnitId: i.product_unit_id, quantity: i.quantity })),
      { customerId: customer.id, branchId: fulfillment.branchId, channel: 'WEB', ...(coupon?.promotion ? { extraPromotions: [coupon.promotion] } : {}) },
    );
    const goods = computeTotals(lines.map((l) => l.amounts));
    if (coupon?.promotion && !lines.some((l) => l.promotion?.code === coupon.promotionCode)) {
      throw new AppError('BUSINESS_RULE_VIOLATED', `Code promo ${coupon.code.toUpperCase()} : sans effet sur ce panier (articles non concernés ou meilleure remise déjà appliquée)`, { field: 'couponCode' });
    }

    const rate = await this.shippingRate(tx, address.wilayaCode, body.shippingMethod);
    let shipping = Money.of(rate.fee);
    let freeShipping: string | null = null;
    if (rate.free_threshold !== null && goods.grandTotal.gte(Money.of(rate.free_threshold))) freeShipping = 'Seuil du tarif de livraison';
    if (!freeShipping) {
      const promo = (await this.pricing.freeShippingThresholds(tx, 'WEB')).find((p) => p.minOrderAmount === null || goods.grandTotal.gte(Money.of(p.minOrderAmount)));
      if (promo) freeShipping = promo.code;
    }
    if (coupon?.type === 'FREE_SHIPPING') {
      if (coupon.minOrderAmount !== null && goods.grandTotal.lt(Money.of(coupon.minOrderAmount))) {
        throw new AppError('BUSINESS_RULE_VIOLATED', `Code promo ${coupon.code.toUpperCase()} : commande minimale de ${Money.of(coupon.minOrderAmount).toString()} DA`, { field: 'couponCode' });
      }
      freeShipping = freeShipping ?? coupon.promotionCode;
    }
    if (freeShipping) shipping = Money.zero();
    const totals = computeTotals(lines.map((l) => l.amounts), shipping);
    return {
      customer,
      address,
      fulfillment,
      lines,
      totals,
      coupon,
      benefits: {
        promotions: aggregate(lines),
        couponCode: coupon ? coupon.code.toUpperCase() : null,
        shippingFee: shipping.toString(),
        freeShipping,
      },
    };
  }

  private async shippingRate(tx: TxContext, wilayaCode: number, method: Ecommerce.CheckoutBody['shippingMethod']) {
    const rate = await sql<{ fee: string; free_threshold: string | null }>`
      SELECT fee::text, free_threshold::text FROM ecommerce.shipping_rates
      WHERE company_id = ${tx.ctx.companyId}::uuid AND wilaya_code = ${wilayaCode} AND method = ${method}`.execute(tx.db);
    const row = rate.rows[0];
    if (!row) throw new AppError('BUSINESS_RULE_VIOLATED', 'Mode de livraison indisponible pour cette wilaya', { wilayaCode, method });
    return row;
  }
}

/** Remise totale par promotion appliquée (une ligne peut porter une seule promotion). */
function aggregate(lines: readonly PricedLine[]): Array<{ code: string; discount: string }> {
  const byCode = new Map<string, Money>();
  for (const l of lines) if (l.promotion) byCode.set(l.promotion.code, (byCode.get(l.promotion.code) ?? Money.zero()).add(l.promotion.discount));
  return [...byCode].map(([code, discount]) => ({ code, discount: discount.toString() }));
}
