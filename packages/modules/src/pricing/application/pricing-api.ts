import { Injectable } from '@nestjs/common';
import { AppError, Money, Quantity, requireUserId } from '@erp/kernel';
import { sql } from 'kysely';
import { CatalogApi, type SellableVariant } from '../../catalog';
import type { TxContext } from '../../platform';
import { computeLineAmounts, type LineAmounts } from '../domain/line-pricing';
import { bestPromotion, type AppliedPromotion, type AutomaticPromotion } from '../domain/promotions';

function toAutomatic(r: { id: string; code: string; type: 'PERCENT' | 'AMOUNT' | 'BUY_X_GET_Y'; rules: Record<string, unknown> }): AutomaticPromotion {
  return {
    id: r.id,
    code: r.code,
    type: r.type,
    target: (r.rules.target as AutomaticPromotion['target'] | undefined) ?? { kind: 'ALL' },
    ...(typeof r.rules.percent === 'string' ? { percent: r.rules.percent } : {}),
    ...(typeof r.rules.amountPerUnit === 'string' ? { amountPerUnit: r.rules.amountPerUnit } : {}),
    ...(typeof r.rules.minQty === 'string' ? { minQty: r.rules.minQty } : {}),
    ...(typeof r.rules.buyQty === 'number' ? { buyQty: r.rules.buyQty } : {}),
    ...(typeof r.rules.getQty === 'number' ? { getQty: r.rules.getQty } : {}),
  };
}

export interface PriceRequestLine {
  readonly variantId: string;
  readonly productUnitId: string;
  readonly quantity: string;
  readonly expectedUnitPrice?: string;
  readonly discountAmount?: string;
}

export interface PricingContext {
  /** Profil client fourni par l'appelant (NULL = client comptoir / visiteur). */
  readonly customerId: string | null;
  readonly branchId: string | null;
  /** Canal de vente : active les promotions automatiques de ce canal (aucune si absent). */
  readonly channel?: 'POS' | 'WEB' | 'MOBILE' | 'DISTRIBUTION' | 'BACKOFFICE';
  /** Promotion d'un coupon saisi par le client : candidate comme les promotions automatiques. */
  readonly extraPromotions?: readonly AutomaticPromotion[];
}

/** Coupon validé pour une commande : sa promotion (remise de ligne ou livraison offerte). */
export interface ValidCoupon {
  readonly couponId: string;
  readonly code: string;
  readonly promotionCode: string;
  readonly type: 'PERCENT' | 'AMOUNT' | 'BUY_X_GET_Y' | 'FREE_SHIPPING';
  readonly promotion: AutomaticPromotion | null;
  readonly minOrderAmount: string | null;
}

export interface PricedLine {
  readonly lineNo: number;
  readonly variantId: string;
  readonly productUnitId: string;
  readonly sku: string;
  readonly name: string;
  readonly quantity: Quantity;
  /** Quantité en unité de base (mouvements de stock, réservations). */
  readonly quantityBase: Quantity;
  readonly unitPrice: Money;
  readonly taxRate: string;
  readonly pricesIncludeTax: boolean;
  readonly priceListId: string;
  readonly tracking: SellableVariant['tracking'];
  readonly amounts: LineAmounts;
  /** Remise saisie (soumise au plafond du vendeur), hors promotion. */
  readonly manualDiscount: Money;
  /** Promotion automatique appliquée par le serveur, comprise dans amounts.discount. */
  readonly promotion: AppliedPromotion | null;
}

/**
 * Le serveur décide du prix. Chaque ligne est résolue par catalog.resolve_price
 * (client > segment > liste par défaut > public, tarif artisan si vérifié, palier
 * de quantité), en une seule requête pour toutes les lignes. Un prix affiché par
 * le client différent du prix calculé renvoie PRICE_CHANGED avec les bons prix.
 */
@Injectable()
export class PricingApi {
  constructor(private readonly catalog: CatalogApi) {}

  async priceLines(tx: TxContext, lines: readonly PriceRequestLine[], pricing: PricingContext): Promise<PricedLine[]> {
    const results = await this.resolve(tx, lines, pricing);
    const changed: Array<{ line: number; variantId: string; productUnitId: string; unitPrice: string }> = [];
    const priced = results.map((result, index) => {
      const line = lines[index]!;
      if (result.kind === 'unsellable') {
        throw new AppError('INVALID_REFERENCE', 'Article ou unité non vendable', { line: index + 1, variantId: line.variantId });
      }
      if (result.kind === 'unpriced') throw new AppError('PRICE_NOT_FOUND', undefined, { line: index + 1, variantId: line.variantId });
      if (result.kind === 'bad_quantity') {
        throw new AppError('VALIDATION_FAILED', undefined, {
          errors: [{ path: `body.lines.${index}.quantity`, message: `${result.decimals} décimale(s) au plus pour l'unité ${result.unitCode}`, code: 'invalid' }],
        });
      }
      if (line.expectedUnitPrice !== undefined && !Money.of(line.expectedUnitPrice).eq(result.line.unitPrice)) {
        changed.push({ line: index + 1, variantId: line.variantId, productUnitId: line.productUnitId, unitPrice: result.line.unitPrice.toString() });
      }
      return result.line;
    });
    if (changed.length > 0) {
      throw new AppError('PRICE_CHANGED', undefined, { lines: changed });
    }
    return priced;
  }

  /** Tarif public actif de la société (repli des visiteurs et des clients sans liste attribuée). */
  async publicPriceListId(tx: TxContext): Promise<string | null> {
    const row = await tx.db
      .selectFrom('catalog.price_lists')
      .select('id')
      .where('company_id', '=', tx.ctx.companyId!)
      .where('type', '=', 'PUBLIC_B2C')
      .where('status', '=', 'ACTIVE')
      .orderBy('priority', 'desc')
      .executeTakeFirst();
    return row?.id ?? null;
  }

  /** Devis indicatif (panier) : une ligne invendable ou sans prix vaut null, sans échec global. */
  async quote(tx: TxContext, lines: readonly PriceRequestLine[], pricing: PricingContext): Promise<Array<PricedLine | null>> {
    const results = await this.resolve(tx, lines, pricing);
    return results.map((r) => (r.kind === 'priced' ? r.line : null));
  }

  private async resolve(tx: TxContext, lines: readonly PriceRequestLine[], pricing: PricingContext): Promise<Resolution[]> {
    const companyId = tx.ctx.companyId;
    if (!companyId) throw new Error('Tarification sans société active');
    if (lines.length === 0) return [];
    const variants = await this.catalog.sellableUnits(tx, lines, tx.ctx.locale);
    const promotions = [...(pricing.channel ? await this.automaticPromotions(tx, pricing.channel) : []), ...(pricing.extraPromotions ?? [])];
    const quantities = lines.map((l) => Quantity.of(l.quantity));

    const resolved = await sql<{ idx: string; price_list_id: string | null; unit_price: string | null; prices_include_tax: boolean | null }>`
      SELECT req.idx, rp.price_list_id, rp.unit_price, pl.prices_include_tax
      FROM unnest(${lines.map((l) => l.variantId)}::uuid[],
                  ${lines.map((l) => l.productUnitId)}::uuid[],
                  ${quantities.map((q) => q.toString())}::numeric[]) WITH ORDINALITY AS req(variant_id, unit_id, qty, idx)
      LEFT JOIN LATERAL catalog.resolve_price(${companyId}::uuid, ${pricing.customerId}::uuid, req.variant_id, req.qty,
                                              req.unit_id, ${pricing.branchId}::uuid) rp ON true
      LEFT JOIN catalog.price_lists pl ON pl.id = rp.price_list_id
      ORDER BY req.idx`.execute(tx.db);

    return lines.map((line, index): Resolution => {
      const variant = variants.get(`${line.variantId}:${line.productUnitId}`);
      if (!variant || !variant.sellable || !variant.isSalesUnit) return { kind: 'unsellable' };
      const quantity = quantities[index]!;
      if (quantity.decimalPlaces() > variant.unitDecimals) return { kind: 'bad_quantity', decimals: variant.unitDecimals, unitCode: variant.unitCode };
      const row = resolved.rows[index];
      if (!row?.price_list_id || row.unit_price === null || row.prices_include_tax === null) return { kind: 'unpriced' };
      const unitPrice = Money.of(row.unit_price).round();
      const manualDiscount = Money.of(line.discountAmount ?? '0');
      const gross = unitPrice.mul(quantity.value).round();
      const found = bestPromotion(promotions, { variantId: line.variantId, categoryId: variant.categoryId, quantity, gross });
      // Pas de cumul au-delà du montant de la ligne : la promotion comble au plus ce que la remise saisie laisse.
      const room = gross.sub(manualDiscount);
      const promotion = found && room.isPositive() ? { ...found, discount: found.discount.min(room) } : null;
      return {
        kind: 'priced',
        line: {
          lineNo: index + 1,
          variantId: line.variantId,
          productUnitId: line.productUnitId,
          sku: variant.sku,
          name: variant.name,
          quantity,
          quantityBase: quantity.mul(variant.unitFactor).round(),
          unitPrice,
          taxRate: variant.taxRate,
          pricesIncludeTax: row.prices_include_tax,
          priceListId: row.price_list_id,
          tracking: variant.tracking,
          manualDiscount,
          promotion,
          amounts: computeLineAmounts({
            quantity,
            unitPrice,
            discount: promotion ? manualDiscount.add(promotion.discount) : manualDiscount,
            taxRatePercent: variant.taxRate,
            pricesIncludeTax: row.prices_include_tax,
          }),
        },
      };
    });
  }

  /** Promotions sans coupon, actives maintenant sur le canal (pourcentage, montant, « X achetés, Y offerts »). */
  async automaticPromotions(tx: Pick<TxContext, 'db' | 'ctx'>, channel: string): Promise<AutomaticPromotion[]> {
    const rows = await sql<{ id: string; code: string; type: 'PERCENT' | 'AMOUNT' | 'BUY_X_GET_Y'; rules: Record<string, unknown> }>`
      SELECT p.id, p.code, p.type, p.rules
      FROM catalog.promotions p
      WHERE p.company_id = ${tx.ctx.companyId}::uuid AND p.status = 'ACTIVE' AND p.type IN ('PERCENT','AMOUNT','BUY_X_GET_Y')
        AND p.validity @> now() AND ${channel} = ANY (p.channels)
        AND NOT EXISTS (SELECT 1 FROM catalog.coupons c WHERE c.promotion_id = p.id)`.execute(tx.db);
    return rows.rows.map((r) => toAutomatic(r));
  }

  /** Seuils des promotions « livraison offerte » automatiques (sans coupon) actives sur le canal. */
  async freeShippingThresholds(tx: Pick<TxContext, 'db' | 'ctx'>, channel: string): Promise<Array<{ code: string; minOrderAmount: string | null }>> {
    const rows = await sql<{ code: string; rules: Record<string, unknown> }>`
      SELECT p.code, p.rules FROM catalog.promotions p
      WHERE p.company_id = ${tx.ctx.companyId}::uuid AND p.status = 'ACTIVE' AND p.type = 'FREE_SHIPPING'
        AND p.validity @> now() AND ${channel} = ANY (p.channels)
        AND NOT EXISTS (SELECT 1 FROM catalog.coupons c WHERE c.promotion_id = p.id)`.execute(tx.db);
    return rows.rows.map((r) => ({ code: r.code, minOrderAmount: typeof r.rules.minOrderAmount === 'string' ? r.rules.minOrderAmount : null }));
  }

  /**
   * Coupon saisi au checkout : promotion active sur le canal et dans sa période, plafonds
   * d'utilisation (coupon, client, promotion) respectés. Le verrou sur le coupon sérialise
   * les utilisations concurrentes du même code.
   */
  async validCoupon(tx: Pick<TxContext, 'db' | 'ctx'>, code: string, channel: string, customerId: string): Promise<ValidCoupon> {
    const c = (
      await sql<{
        id: string; code: string; max_uses: number | null; max_per_customer: number | null; promotion_id: string; p_code: string;
        type: ValidCoupon['type']; rules: Record<string, unknown>; status: string; active: boolean; on_channel: boolean; p_max_uses: number | null;
      }>`
        SELECT c.id, c.code::text AS code, c.max_uses, c.max_uses_per_customer AS max_per_customer, p.id AS promotion_id, p.code AS p_code, p.type, p.rules, p.status,
               p.validity @> now() AS active, ${channel} = ANY (p.channels) AS on_channel, p.max_uses AS p_max_uses
        FROM catalog.coupons c JOIN catalog.promotions p ON p.id = c.promotion_id
        WHERE c.code = ${code.trim()} AND p.company_id = ${tx.ctx.companyId}::uuid
        FOR UPDATE OF c`.execute(tx.db)
    ).rows[0];
    const label = code.trim().toUpperCase();
    const invalid = (reason: string) => new AppError('BUSINESS_RULE_VIOLATED', `Code promo ${label} : ${reason}`, { field: 'couponCode' });
    if (!c) throw invalid('inconnu');
    if (c.status !== 'ACTIVE' || !c.active) throw invalid('promotion inactive ou hors période');
    if (!c.on_channel) throw invalid('non valable sur ce canal');
    const used = (
      await sql<{ total: number; mine: number; promo: number }>`
        SELECT (SELECT count(*)::int FROM catalog.coupon_redemptions WHERE coupon_id = ${c.id}::uuid) AS total,
               (SELECT count(*)::int FROM catalog.coupon_redemptions WHERE coupon_id = ${c.id}::uuid AND customer_id = ${customerId}::uuid) AS mine,
               (SELECT count(*)::int FROM catalog.coupon_redemptions r JOIN catalog.coupons x ON x.id = r.coupon_id WHERE x.promotion_id = ${c.promotion_id}::uuid) AS promo`.execute(tx.db)
    ).rows[0]!;
    if (c.max_uses !== null && used.total >= c.max_uses) throw invalid('nombre d’utilisations atteint');
    if (c.max_per_customer !== null && used.mine >= c.max_per_customer) throw invalid('déjà utilisé par ce client');
    if (c.p_max_uses !== null && used.promo >= c.p_max_uses) throw invalid('nombre d’utilisations de la promotion atteint');
    return {
      couponId: c.id,
      code: c.code,
      promotionCode: c.p_code,
      type: c.type,
      promotion: c.type === 'FREE_SHIPPING' ? null : toAutomatic({ id: c.promotion_id, code: c.p_code, type: c.type, rules: c.rules }),
      minOrderAmount: typeof c.rules.minOrderAmount === 'string' ? c.rules.minOrderAmount : null,
    };
  }

  /** Utilisation d'un coupon (une par commande, contrainte de la base). */
  async redeemCoupon(tx: TxContext, params: { couponId: string; customerId: string; orderId: string }): Promise<void> {
    await sql`INSERT INTO catalog.coupon_redemptions (coupon_id, customer_id, order_id) VALUES (${params.couponId}::uuid, ${params.customerId}::uuid, ${params.orderId}::uuid)`.execute(tx.db);
  }

  /** Demande de dérogation de prix sur une ligne de commande (prix hors grille, motif). */
  async requestOverride(tx: TxContext, params: { orderLineId: string; requestedPrice: Money; reason: string }): Promise<string> {
    const pending = await tx.db
      .selectFrom('catalog.price_override_requests')
      .select('id')
      .where('order_line_id', '=', params.orderLineId)
      .where('status', 'in', ['PENDING', 'APPROVED'])
      .executeTakeFirst();
    if (pending) throw new AppError('CONFLICT', 'Une dérogation est déjà en cours ou accordée sur cette ligne');
    const row = await tx.db
      .insertInto('catalog.price_override_requests')
      .values({ order_line_id: params.orderLineId, requested_price: params.requestedPrice.toString(), reason: params.reason, requested_by: requireUserId(tx.ctx), status: 'PENDING' })
      .returning('id')
      .executeTakeFirstOrThrow();
    return row.id;
  }

  /** Dérogations des lignes : prix accordé (APPROVED) ou demande en attente (PENDING). */
  async overridesOf(tx: Pick<TxContext, 'db'>, orderLineIds: readonly string[]): Promise<Map<string, { status: 'PENDING' | 'APPROVED'; price: Money }>> {
    if (orderLineIds.length === 0) return new Map();
    const rows = await tx.db
      .selectFrom('catalog.price_override_requests')
      .select(['order_line_id', 'status', 'requested_price'])
      .where('order_line_id', 'in', orderLineIds)
      .where('status', 'in', ['PENDING', 'APPROVED'])
      .execute();
    return new Map(rows.map((r) => [r.order_line_id, { status: r.status as 'PENDING' | 'APPROVED', price: Money.of(r.requested_price) }]));
  }
}

type Resolution =
  | { kind: 'priced'; line: PricedLine }
  | { kind: 'unsellable' }
  | { kind: 'unpriced' }
  | { kind: 'bad_quantity'; decimals: number; unitCode: string };
