import { Injectable } from '@nestjs/common';
import type { Locale } from '@erp/kernel';
import { sql } from 'kysely';
import type { TxContext } from '../../platform';

/** Variante vendable telle que vue par les autres modules (read model du catalogue). */
export interface SellableVariant {
  readonly variantId: string;
  readonly productId: string;
  readonly categoryId: string;
  readonly productUnitId: string;
  readonly sku: string;
  readonly name: string;
  readonly unitCode: string;
  readonly unitDecimals: number;
  readonly unitFactor: string;
  readonly isSalesUnit: boolean;
  readonly taxRate: string;
  readonly tracking: 'NONE' | 'BATCH' | 'BATCH_EXPIRY' | 'SERIAL';
  readonly sellable: boolean;
}

/** API publique du module catalogue : lectures déclarées pour les autres modules. */
@Injectable()
export class CatalogApi {
  /**
   * Variantes × unités demandées, en une requête. Le libellé suit la langue
   * demandée avec repli sur le français. `sellable` = produit et variante actifs.
   */
  async sellableUnits(
    tx: TxContext,
    pairs: ReadonlyArray<{ variantId: string; productUnitId: string }>,
    locale: Locale,
  ): Promise<Map<string, SellableVariant>> {
    if (pairs.length === 0) return new Map();
    const variantIds = pairs.map((p) => p.variantId);
    const unitIds = pairs.map((p) => p.productUnitId);
    const rows = await sql<{
      variant_id: string;
      product_id: string;
      category_id: string;
      product_unit_id: string;
      sku: string;
      name: string;
      unit_code: string;
      unit_decimals: number;
      factor: string;
      is_sales_unit: boolean;
      tax_rate: string;
      tracking: SellableVariant['tracking'];
      sellable: boolean;
    }>`
      SELECT v.id AS variant_id, p.id AS product_id, p.category_id, pu.id AS product_unit_id, v.sku,
             coalesce(tl.name, tf.name, p.code) AS name,
             u.code AS unit_code, u.decimals AS unit_decimals, pu.factor, pu.is_sales_unit,
             tr.rate AS tax_rate, p.tracking,
             (p.status = 'ACTIVE' AND v.status = 'ACTIVE') AS sellable
      FROM unnest(${variantIds}::uuid[], ${unitIds}::uuid[]) AS req(variant_id, product_unit_id)
      JOIN catalog.product_variants v ON v.id = req.variant_id
      JOIN catalog.products p        ON p.id = v.product_id
      JOIN catalog.product_units pu  ON pu.id = req.product_unit_id AND pu.variant_id = v.id
      JOIN catalog.units u           ON u.id = pu.unit_id
      JOIN catalog.tax_rates tr      ON tr.id = p.tax_rate_id
      LEFT JOIN catalog.product_translations tl ON tl.product_id = p.id AND tl.locale = ${locale}
      LEFT JOIN catalog.product_translations tf ON tf.product_id = p.id AND tf.locale = 'fr'`.execute(tx.db);
    return new Map(
      rows.rows.map((r) => [
        `${r.variant_id}:${r.product_unit_id}`,
        {
          variantId: r.variant_id,
          productId: r.product_id,
          categoryId: r.category_id,
          productUnitId: r.product_unit_id,
          sku: r.sku,
          name: r.name,
          unitCode: r.unit_code,
          unitDecimals: r.unit_decimals,
          unitFactor: r.factor,
          isSalesUnit: r.is_sales_unit,
          taxRate: r.tax_rate,
          tracking: r.tracking,
          sellable: r.sellable,
        },
      ]),
    );
  }

  /** Code-barres → variante et unité de vente. */
  async byBarcode(tx: TxContext, barcode: string): Promise<{ variantId: string; productUnitId: string } | null> {
    const row = await tx.db
      .selectFrom('catalog.product_barcodes as b')
      .innerJoin('catalog.product_variants as v', 'v.id', 'b.variant_id')
      .leftJoin('catalog.product_units as pu', (join) => join.onRef('pu.variant_id', '=', 'v.id').on('pu.factor', '=', '1'))
      .select(['b.variant_id', 'b.product_unit_id', 'pu.id as base_unit_id'])
      .where('b.barcode', '=', barcode)
      .executeTakeFirst();
    const unitId = row?.product_unit_id ?? row?.base_unit_id;
    return row && unitId ? { variantId: row.variant_id, productUnitId: unitId } : null;
  }
}
