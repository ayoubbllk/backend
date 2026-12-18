import { Injectable } from '@nestjs/common';
import type { Ecommerce, MobileShop } from '@erp/contracts';
import { AppError, Money, newId, Quantity, type RequestContext, requireUserId } from '@erp/kernel';
import { sql } from 'kysely';
import { z } from 'zod';
import { CatalogApi } from '../../catalog';
import { InventoryApi } from '../../inventory';
import { DocumentNumbering, Settings, type TxContext, UnitOfWork } from '../../platform';
import { computeTotals, type DocumentTotals, type PricedLine, PricingApi, totalsToStrings, type ValidCoupon } from '../../pricing';
import { GuestCustomers, SalesApi } from '../../sales';

const CHANNEL = 'MOBILE' as const;

const FulfillmentSetting = z.object({
  locationId: z.uuid(),
  branchId: z.uuid(),
  reservationMinutes: z.number().int().min(5).max(7 * 24 * 60).default(120),
});
type Fulfillment = z.infer<typeof FulfillmentSetting>;

interface Priced {
  fulfillment: Fulfillment;
  lines: PricedLine[];
  totals: DocumentTotals;
  coupon: ValidCoupon | null;
  benefits: Ecommerce.CheckoutQuote['benefits'];
}

interface PlaceInput {
  customerId: string;
  addressId: string;
  items: readonly MobileShop.MobileCartItem[];
  shippingMethod: Ecommerce.CheckoutBody['shippingMethod'];
  paymentMethod: 'COD';
  couponCode?: string | undefined;
  guest: boolean;
}

/**
 * Commande de l'application mobile (canal MOBILE). Même règles que le checkout
 * web (prix et promotions recalculés par le serveur, frais de port de la wilaya,
 * réservation du stock avec expiration, commande PENDING à confirmer dans l'ERP),
 * mais le panier est envoyé avec la commande : il fonctionne aussi sans compte.
 */
@Injectable()
export class MobileCheckout {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly catalog: CatalogApi,
    private readonly pricing: PricingApi,
    private readonly inventory: InventoryApi,
    private readonly sales: SalesApi,
    private readonly guests: GuestCustomers,
    private readonly numbering: DocumentNumbering,
    private readonly settings: Settings,
  ) {}

  // ── Client connecté ─────────────────────────────────────────────────

  quote(ctx: RequestContext, body: MobileShop.MobileQuoteBody): Promise<Ecommerce.CheckoutQuote> {
    return this.uow.run(ctx, {}, async (tx) => {
      const customer = await this.sales.customerOfUser(tx, requireUserId(tx.ctx));
      const address = await this.sales.deliveryAddress(tx, customer.id, body.addressId);
      const p = await this.price(tx, customer.id, address.wilayaCode, body.items, body.shippingMethod, body.couponCode);
      return { totals: totalsToStrings(p.totals), benefits: p.benefits };
    });
  }

  place(ctx: RequestContext, body: MobileShop.MobileCheckoutBody, idempotencyKey: string): Promise<MobileShop.MobileCheckoutResult> {
    return this.uow.run(ctx, { idempotency: { key: idempotencyKey, scope: 'shop.mobile.checkout', request: body } }, async (tx) => {
      const customer = await this.sales.customerOfUser(tx, requireUserId(tx.ctx));
      return this.insert(tx, { ...body, customerId: customer.id, guest: false });
    });
  }

  // ── Invité (sans compte) ────────────────────────────────────────────

  guestQuote(ctx: RequestContext, body: MobileShop.GuestQuoteBody): Promise<Ecommerce.CheckoutQuote> {
    return this.uow.run(ctx, {}, async (tx) => {
      const p = await this.price(tx, null, body.address.wilayaCode, body.items, body.shippingMethod, undefined);
      return { totals: totalsToStrings(p.totals), benefits: p.benefits };
    });
  }

  guestPlace(ctx: RequestContext, body: MobileShop.GuestCheckoutBody, idempotencyKey: string): Promise<MobileShop.MobileCheckoutResult> {
    return this.uow.run(ctx, { idempotency: { key: idempotencyKey, scope: 'shop.guest.checkout', request: body } }, async (tx) => {
      const customerId = await this.guests.resolve(tx, body.contact);
      const addressId = await this.guests.address(tx, customerId, body.contact.phone, body.address);
      return this.insert(tx, { customerId, addressId, items: body.items, shippingMethod: body.shippingMethod, paymentMethod: body.paymentMethod, guest: true });
    });
  }

  // ── Commun ──────────────────────────────────────────────────────────

  private async insert(tx: TxContext, input: PlaceInput): Promise<MobileShop.MobileCheckoutResult> {
    const customer = await this.sales.customerForSale(tx, input.customerId);
    const address = await this.sales.deliveryAddress(tx, customer.id, input.addressId);
    const { fulfillment, lines, totals, coupon, benefits } = await this.price(tx, customer.id, address.wilayaCode, input.items, input.shippingMethod, input.couponCode);

    const orderId = newId();
    const lineIds = lines.map(() => newId());
    // Pas d'expiration : la commande reste en attente jusqu'à ce que l'équipe la confirme ou l'annule.
    const expiresAt = null;
    const number = await this.numbering.next(tx, 'ORDER', CHANNEL);
    await this.sales.insertOrder(tx, {
      id: orderId,
      number,
      channel: CHANNEL,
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
        method: input.shippingMethod,
        fee: benefits.shippingFee,
        paymentMethod: input.paymentMethod,
        ...(input.guest ? { guest: true } : {}),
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
    tx.outbox.publish('sales.order.placed', { orderId, channel: CHANNEL, expiresAt }, { aggregateId: orderId, branchId: fulfillment.branchId });
    return { orderId, orderNumber: number, status: 'PENDING' as const, totals: totalsToStrings(totals), benefits, reservationExpiresAt: expiresAt };
  }

  private async price(
    tx: TxContext,
    customerId: string | null,
    wilayaCode: number,
    items: readonly MobileShop.MobileCartItem[],
    method: Ecommerce.CheckoutBody['shippingMethod'],
    couponCode: string | undefined,
  ): Promise<Priced> {
    const fulfillment = await this.settings.get(tx, 'ecommerce.fulfillment', FulfillmentSetting.nullable(), null);
    if (!fulfillment) throw new AppError('CONFIG_MISSING', 'Lieu de préparation des commandes en ligne non paramétré', { setting: 'ecommerce.fulfillment' });
    await this.assertSellable(tx, items);

    const coupon = couponCode && customerId ? await this.pricing.validCoupon(tx, couponCode, CHANNEL, customerId) : null;
    const lines = await this.pricing.priceLines(
      tx,
      items.map((i) => ({ variantId: i.variantId, productUnitId: i.productUnitId, quantity: i.quantity })),
      { customerId, branchId: fulfillment.branchId, channel: CHANNEL, ...(coupon?.promotion ? { extraPromotions: [coupon.promotion] } : {}) },
    );
    const goods = computeTotals(lines.map((l) => l.amounts));
    if (coupon?.promotion && !lines.some((l) => l.promotion?.code === coupon.promotionCode)) {
      throw new AppError('BUSINESS_RULE_VIOLATED', `Code promo ${coupon.code.toUpperCase()} : sans effet sur ce panier`, { field: 'couponCode' });
    }

    const rate = await this.shippingRate(tx, wilayaCode, method);
    let freeShipping: string | null = null;
    if (rate.free_threshold !== null && goods.grandTotal.gte(Money.of(rate.free_threshold))) freeShipping = 'Seuil du tarif de livraison';
    if (!freeShipping) {
      const promo = (await this.pricing.freeShippingThresholds(tx, CHANNEL)).find((p) => p.minOrderAmount === null || goods.grandTotal.gte(Money.of(p.minOrderAmount)));
      if (promo) freeShipping = promo.code;
    }
    if (coupon?.type === 'FREE_SHIPPING') {
      if (coupon.minOrderAmount !== null && goods.grandTotal.lt(Money.of(coupon.minOrderAmount))) {
        throw new AppError('BUSINESS_RULE_VIOLATED', `Code promo ${coupon.code.toUpperCase()} : commande minimale de ${Money.of(coupon.minOrderAmount).toString()} DA`, { field: 'couponCode' });
      }
      freeShipping = freeShipping ?? coupon.promotionCode;
    }
    const shipping = freeShipping ? Money.zero() : Money.of(rate.fee);
    const totals = computeTotals(lines.map((l) => l.amounts), shipping);
    const byCode = new Map<string, Money>();
    for (const l of lines) if (l.promotion) byCode.set(l.promotion.code, (byCode.get(l.promotion.code) ?? Money.zero()).add(l.promotion.discount));
    return {
      fulfillment,
      lines,
      totals,
      coupon,
      benefits: {
        promotions: [...byCode].map(([code, discount]) => ({ code, discount: discount.toString() })),
        couponCode: coupon ? coupon.code.toUpperCase() : null,
        shippingFee: shipping.toString(),
        freeShipping,
      },
    };
  }

  /** Articles publiés, unité de vente et nombre de décimales respectés ; pas de doublon. */
  private async assertSellable(tx: TxContext, items: readonly MobileShop.MobileCartItem[]): Promise<void> {
    const keys = new Set(items.map((i) => `${i.variantId}:${i.productUnitId}`));
    if (keys.size !== items.length) throw new AppError('VALIDATION_FAILED', undefined, { errors: [{ path: 'body.items', message: 'Article en double', code: 'invalid' }] });
    const units = await this.catalog.sellableUnits(tx, items, tx.ctx.locale);
    items.forEach((item, index) => {
      const unit = units.get(`${item.variantId}:${item.productUnitId}`);
      if (!unit || !unit.sellable || !unit.isSalesUnit) throw new AppError('INVALID_REFERENCE', 'Article non disponible à la vente', { variantId: item.variantId });
      if (Quantity.of(item.quantity).decimalPlaces() > unit.unitDecimals) {
        throw new AppError('VALIDATION_FAILED', undefined, { errors: [{ path: `body.items.${index}.quantity`, message: `${unit.unitDecimals} décimale(s) au plus`, code: 'invalid' }] });
      }
    });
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
