import { Injectable } from '@nestjs/common';
import { AppError, Money, Quantity } from '@erp/kernel';
import { sql } from 'kysely';
import { CatalogApi, type SellableVariant } from '../../catalog';
import type { TxContext } from '../../platform';
import { computeLineAmounts, type LineAmounts } from '../domain/line-pricing';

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
          amounts: computeLineAmounts({
            quantity,
            unitPrice,
            discount: Money.of(line.discountAmount ?? '0'),
            taxRatePercent: variant.taxRate,
            pricesIncludeTax: row.prices_include_tax,
          }),
        },
      };
    });
  }
}

type Resolution =
  | { kind: 'priced'; line: PricedLine }
  | { kind: 'unsellable' }
  | { kind: 'unpriced' }
  | { kind: 'bad_quantity'; decimals: number; unitCode: string };
