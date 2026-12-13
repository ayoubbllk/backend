import { Injectable } from '@nestjs/common';
import type { Catalog, Page } from '@erp/contracts';
import { Money, type RequestContext } from '@erp/kernel';
import { sql } from 'kysely';
import { decodeCursor, encodeCursor, likePattern, UnitOfWork } from '../../platform';

/** Lectures du catalogue (CQRS léger : SQL direct vers le DTO attendu). */
@Injectable()
export class CatalogQueries {
  constructor(private readonly uow: UnitOfWork) {}

  listVariants(ctx: RequestContext, query: Catalog.VariantListQuery): Promise<Page<Catalog.VariantSummary>> {
    const after = decodeCursor(query.cursor, 1);
    return this.uow.read(ctx, async (db) => {
      let q = db
        .selectFrom('catalog.product_variants as v')
        .innerJoin('catalog.products as p', 'p.id', 'v.product_id')
        .innerJoin('catalog.units as u', 'u.id', 'p.base_unit_id')
        .leftJoin('catalog.product_translations as t', (join) => join.onRef('t.product_id', '=', 'p.id').on('t.locale', '=', ctx.locale))
        .leftJoin('catalog.product_translations as tf', (join) => join.onRef('tf.product_id', '=', 'p.id').on('tf.locale', '=', 'fr'))
        .select([
          'v.id as variantId',
          'p.id as productId',
          'v.sku',
          sql<string>`coalesce(t.name, tf.name, p.code)`.as('name'),
          'p.code as productCode',
          'p.category_id as categoryId',
          'v.status',
          'u.code as baseUnitCode',
          'p.tracking',
        ])
        .orderBy('v.sku')
        .limit(query.limit + 1);
      if (query.categoryId) q = q.where('p.category_id', '=', query.categoryId);
      if (query.status) q = q.where('v.status', '=', query.status);
      if (query.search) {
        const pattern = likePattern(query.search);
        q = q.where((eb) =>
          eb.or([
            eb('v.sku', 'ilike', pattern),
            eb(sql`core.immutable_unaccent(coalesce(t.name, tf.name, ''))`, 'ilike', sql`core.immutable_unaccent(${pattern})`),
          ]),
        );
      }
      if (after?.[0]) q = q.where('v.sku', '>', after[0]);
      const rows = await q.execute();
      const items = rows.slice(0, query.limit) as Catalog.VariantSummary[];
      const last = items[items.length - 1];
      return { items, nextCursor: rows.length > query.limit && last ? encodeCursor([last.sku]) : null };
    });
  }

  /** Catalogue public de la boutique : produits publiés et prix public affiché (indicatif, recalculé au checkout). */
  listShopProducts(ctx: RequestContext, query: Catalog.ShopProductQuery): Promise<Page<Catalog.ShopProduct>> {
    const after = decodeCursor(query.cursor, 1);
    return this.uow.read(ctx, async (db) => {
      let q = db
        .selectFrom('catalog.products as p')
        .innerJoin('catalog.categories as c', 'c.id', 'p.category_id')
        .leftJoin('catalog.product_translations as t', (join) => join.onRef('t.product_id', '=', 'p.id').on('t.locale', '=', ctx.locale))
        .leftJoin('catalog.product_translations as tf', (join) => join.onRef('tf.product_id', '=', 'p.id').on('tf.locale', '=', 'fr'))
        .select([
          'p.id as productId',
          'p.slug',
          sql<string>`coalesce(t.name, tf.name, p.code)`.as('name'),
          sql<string | null>`coalesce(t.description, tf.description)`.as('description'),
        ])
        .where('p.is_published', '=', true)
        .where('c.is_published', '=', true)
        .orderBy('p.slug')
        .limit(query.limit + 1);
      if (query.category) q = q.where('c.slug', '=', query.category);
      if (query.search) {
        const pattern = likePattern(query.search);
        q = q.where(sql<boolean>`core.immutable_unaccent(coalesce(t.name, tf.name, '')) ILIKE core.immutable_unaccent(${pattern})`);
      }
      if (after?.[0]) q = q.where('p.slug', '>', after[0]);
      const products = await q.execute();
      const page = products.slice(0, query.limit);
      const ids = page.map((p) => p.productId);

      const variants = ids.length
        ? await sql<{ product_id: string; variant_id: string; sku: string; price: string | null }>`
            SELECT v.product_id, v.id AS variant_id, v.sku, rp.unit_price AS price
            FROM catalog.product_variants v
            LEFT JOIN LATERAL catalog.resolve_price(${ctx.companyId}::uuid, NULL, v.id, 1, NULL, NULL) rp ON true
            WHERE v.product_id = ANY (${ids}::uuid[]) AND v.status = 'ACTIVE'
            ORDER BY v.product_id, v.is_default DESC, v.sku`.execute(db)
        : { rows: [] };

      const byProduct = new Map<string, Catalog.ShopProduct['variants']>();
      for (const v of variants.rows) {
        const list = byProduct.get(v.product_id) ?? [];
        list.push({ variantId: v.variant_id, sku: v.sku, price: v.price === null ? null : Money.of(v.price).toString() });
        byProduct.set(v.product_id, list);
      }
      const items = page.map((p) => ({ ...p, variants: byProduct.get(p.productId) ?? [] }));
      const last = page[page.length - 1];
      return { items, nextCursor: products.length > query.limit && last ? encodeCursor([last.slug]) : null };
    });
  }
}
