import { Injectable } from '@nestjs/common';
import type { Catalog, Page } from '@erp/contracts';
import { AppError, type RequestContext } from '@erp/kernel';
import { sql } from 'kysely';
import { assertAllowed, decodeCursor, encodeCursor, likePattern, notFound, type TxContext, UnitOfWork } from '../../platform';

function companyOf(ctx: RequestContext): string {
  if (!ctx.companyId) throw new AppError('COMPANY_REQUIRED');
  return ctx.companyId;
}

/** « CIM-CPJ.425 » → « cim-cpj-425 » : slug d'URL stable dérivé du code produit. */
function slugFromCode(code: string): string {
  return code
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Administration du catalogue (cadrage §5.2) : la variante est le SKU vendable,
 * chaque variante a son unité de base (facteur 1) et ses conditionnements, ses
 * codes-barres, et le produit ses traductions FR/AR. Le code produit et l'unité de
 * base sont figés après création : ils identifient le produit et son stock.
 */
@Injectable()
export class CatalogAdmin {
  constructor(private readonly uow: UnitOfWork) {}

  // ------------------------------------------------------------------ produits

  listProducts(ctx: RequestContext, q: Catalog.ProductListQuery): Promise<Page<Catalog.ProductSummary>> {
    const companyId = companyOf(ctx);
    const after = decodeCursor(q.cursor, 1);
    return this.uow.read(ctx, async (db) => {
      const pattern = q.search ? likePattern(q.search) : null;
      const rows = await sql<{
        id: string; code: string; name: string; category_id: string; category_name: string; brand_name: string | null; status: string;
        is_published: boolean; tax_rate: string; base_unit_code: string; variant_count: string; default_sku: string | null; default_variant_id: string | null; public_price: string | null;
      }>`
        SELECT p.id, p.code, coalesce(t.name, p.code) AS name, p.category_id, coalesce(ct.name, c.slug) AS category_name, b.name AS brand_name,
               p.status, p.is_published, tr.rate::text AS tax_rate, u.code AS base_unit_code,
               (SELECT count(*) FROM catalog.product_variants v WHERE v.product_id = p.id AND v.status <> 'ARCHIVED') AS variant_count,
               dv.sku AS default_sku, dv.id AS default_variant_id, rp.unit_price::text AS public_price
        FROM catalog.products p
        JOIN catalog.categories c ON c.id = p.category_id
        JOIN catalog.tax_rates tr ON tr.id = p.tax_rate_id
        JOIN catalog.units u ON u.id = p.base_unit_id
        LEFT JOIN catalog.brands b ON b.id = p.brand_id
        LEFT JOIN catalog.product_translations t ON t.product_id = p.id AND t.locale = 'fr'
        LEFT JOIN catalog.category_translations ct ON ct.category_id = c.id AND ct.locale = 'fr'
        LEFT JOIN catalog.product_variants dv ON dv.product_id = p.id AND dv.is_default
        LEFT JOIN LATERAL catalog.resolve_price(${companyId}::uuid, NULL, dv.id, 1, NULL, NULL) rp ON dv.id IS NOT NULL
        WHERE p.company_id = ${companyId}::uuid
          ${q.status ? sql`AND p.status = ${q.status}` : sql`AND p.status <> 'ARCHIVED'`}
          ${q.categoryId ? sql`AND p.category_id = ${q.categoryId}::uuid` : sql``}
          ${q.brandId ? sql`AND p.brand_id = ${q.brandId}::uuid` : sql``}
          ${pattern ? sql`AND (p.code ILIKE ${pattern} OR core.immutable_unaccent(coalesce(t.name, '')) ILIKE core.immutable_unaccent(${pattern})
                          OR EXISTS (SELECT 1 FROM catalog.product_variants v WHERE v.product_id = p.id AND v.sku ILIKE ${pattern})
                          OR EXISTS (SELECT 1 FROM catalog.product_barcodes pb JOIN catalog.product_variants v ON v.id = pb.variant_id
                                     WHERE v.product_id = p.id AND pb.barcode = ${q.search!.trim()}))` : sql``}
          ${after ? sql`AND p.code > ${after[0]}` : sql``}
        ORDER BY p.code
        LIMIT ${q.limit + 1}`.execute(db);
      const page = rows.rows.slice(0, q.limit);
      const last = page[page.length - 1];
      return {
        items: page.map((r) => ({
          id: r.id,
          code: r.code,
          name: r.name,
          categoryId: r.category_id,
          categoryName: r.category_name,
          brandName: r.brand_name,
          status: r.status as Catalog.ProductSummary['status'],
          isPublished: r.is_published,
          taxRate: r.tax_rate,
          baseUnitCode: r.base_unit_code,
          variantCount: Number(r.variant_count),
          defaultSku: r.default_sku,
          publicPrice: r.public_price === null ? null : Number(r.public_price).toFixed(2),
        })),
        nextCursor: rows.rows.length > q.limit && last ? encodeCursor([last.code]) : null,
      };
    });
  }

  getProduct(ctx: RequestContext, id: string): Promise<Catalog.ProductDetail> {
    return this.uow.read(ctx, (db) => this.loadProduct({ db }, id));
  }

  createProduct(ctx: RequestContext, body: Catalog.CreateProductBody): Promise<Catalog.ProductDetail> {
    const companyId = companyOf(ctx);
    assertAllowed(ctx, 'catalog.manage', {});
    return this.uow.run(ctx, { reason: `Création du produit ${body.code}` }, async (tx) => {
      await this.assertTaxAndUnit(tx, body.taxRateId, body.baseUnitId);
      const product = await tx.db
        .insertInto('catalog.products')
        .values({
          company_id: companyId,
          category_id: body.categoryId,
          brand_id: body.brandId ?? null,
          tax_rate_id: body.taxRateId,
          base_unit_id: body.baseUnitId,
          code: body.code,
          slug: slugFromCode(body.code),
          tracking: body.tracking,
          status: 'ACTIVE',
          is_published: false,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await tx.db
        .insertInto('catalog.product_translations')
        .values([
          { product_id: product.id, locale: 'fr', name: body.nameFr, description: body.descriptionFr ?? null },
          ...(body.nameAr ? [{ product_id: product.id, locale: 'ar', name: body.nameAr, description: null }] : []),
        ])
        .execute();
      await this.insertVariant(tx, product.id, body.baseUnitId, { sku: body.sku ?? body.code, attributes: {}, weightKg: body.weightKg, barcode: body.barcode }, true);
      return this.loadProduct(tx, product.id);
    });
  }

  updateProduct(ctx: RequestContext, id: string, version: number, body: Catalog.UpdateProductBody): Promise<Catalog.ProductDetail> {
    assertAllowed(ctx, 'catalog.manage', {});
    return this.uow.run(ctx, { reason: 'Modification de la fiche produit' }, async (tx) => {
      if (body.taxRateId) await this.assertTaxAndUnit(tx, body.taxRateId, null);
      const updated = await tx.db
        .updateTable('catalog.products')
        .set({
          ...(body.categoryId !== undefined && { category_id: body.categoryId }),
          ...(body.brandId !== undefined && { brand_id: body.brandId }),
          ...(body.taxRateId !== undefined && { tax_rate_id: body.taxRateId }),
          ...(body.tracking !== undefined && { tracking: body.tracking }),
          ...(body.status !== undefined && { status: body.status, ...(body.status !== 'ACTIVE' && { is_published: false }) }),
          version: sql<number>`version + 1`,
        })
        .where('id', '=', id)
        .where('version', '=', version)
        .executeTakeFirst();
      if (!updated.numUpdatedRows) {
        const exists = await tx.db.selectFrom('catalog.products').select('version').where('id', '=', id).executeTakeFirst();
        if (!exists) throw notFound('product');
        throw new AppError('VERSION_CONFLICT', undefined, { currentVersion: exists.version });
      }
      if (body.nameFr !== undefined || body.descriptionFr !== undefined) {
        await tx.db
          .updateTable('catalog.product_translations')
          .set({ ...(body.nameFr !== undefined && { name: body.nameFr }), ...(body.descriptionFr !== undefined && { description: body.descriptionFr }) })
          .where('product_id', '=', id)
          .where('locale', '=', 'fr')
          .execute();
      }
      if (body.nameAr === null) {
        await tx.db.deleteFrom('catalog.product_translations').where('product_id', '=', id).where('locale', '=', 'ar').execute();
      } else if (body.nameAr !== undefined || body.descriptionAr !== undefined) {
        const current = await tx.db.selectFrom('catalog.product_translations').select('name').where('product_id', '=', id).where('locale', '=', 'ar').executeTakeFirst();
        if (current) {
          await tx.db
            .updateTable('catalog.product_translations')
            .set({ ...(body.nameAr !== undefined && { name: body.nameAr }), ...(body.descriptionAr !== undefined && { description: body.descriptionAr }) })
            .where('product_id', '=', id)
            .where('locale', '=', 'ar')
            .execute();
        } else if (body.nameAr) {
          await tx.db.insertInto('catalog.product_translations').values({ product_id: id, locale: 'ar', name: body.nameAr, description: body.descriptionAr ?? null }).execute();
        } else {
          throw new AppError('VALIDATION_FAILED', undefined, { errors: [{ path: 'body.nameAr', message: 'Nom arabe obligatoire avant la description', code: 'required' }] });
        }
      }
      return this.loadProduct(tx, id);
    });
  }

  /** Publication sur la boutique et l'application : seul un produit actif se publie (contrainte de la base). */
  publish(ctx: RequestContext, id: string, published: boolean): Promise<Catalog.ProductDetail> {
    assertAllowed(ctx, 'catalog.publish', {});
    return this.uow.run(ctx, { reason: published ? 'Publication du produit' : 'Retrait de la boutique' }, async (tx) => {
      const p = await tx.db.selectFrom('catalog.products').select(['status']).where('id', '=', id).executeTakeFirst();
      if (!p) throw notFound('product');
      if (published && p.status !== 'ACTIVE') throw new AppError('BUSINESS_RULE_VIOLATED', 'Seul un produit actif peut être publié');
      await tx.db.updateTable('catalog.products').set({ is_published: published, version: sql<number>`version + 1` }).where('id', '=', id).execute();
      return this.loadProduct(tx, id);
    });
  }

  /**
   * Suppression définitive d'un produit créé par erreur (ajout BigPod).
   * Refusée dès que le produit a servi (stock, commandes, achats, retours, avis) :
   * son historique reste, on le désactive à la place.
   */
  deleteProduct(ctx: RequestContext, id: string): Promise<void> {
    assertAllowed(ctx, 'catalog.manage', {});
    return this.uow.run(ctx, { reason: 'Suppression d’un produit créé par erreur' }, async (tx) => {
      const p = await tx.db.selectFrom('catalog.products').select('id').where('id', '=', id).executeTakeFirst();
      if (!p) throw notFound('product');
      const variantIds = (await tx.db.selectFrom('catalog.product_variants').select('id').where('product_id', '=', id).execute()).map((v) => v.id);
      const used = await sql<{ used: boolean }>`
        select exists (select 1 from ecommerce.product_reviews where product_id = ${id})
          or exists (select 1 from inventory.stock_balances where variant_id = any(${variantIds}::uuid[]))
          or exists (select 1 from inventory.stock_movements where variant_id = any(${variantIds}::uuid[]))
          or exists (select 1 from inventory.stock_reservations where variant_id = any(${variantIds}::uuid[]))
          or exists (select 1 from inventory.stock_adjustment_lines where variant_id = any(${variantIds}::uuid[]))
          or exists (select 1 from inventory.stock_count_lines where variant_id = any(${variantIds}::uuid[]))
          or exists (select 1 from inventory.stock_transfer_lines where variant_id = any(${variantIds}::uuid[]))
          or exists (select 1 from inventory.product_batches where variant_id = any(${variantIds}::uuid[]))
          or exists (select 1 from sales.order_lines where variant_id = any(${variantIds}::uuid[]))
          or exists (select 1 from sales.return_lines where variant_id = any(${variantIds}::uuid[]))
          or exists (select 1 from purchasing.purchase_order_lines where variant_id = any(${variantIds}::uuid[]))
          or exists (select 1 from purchasing.goods_receipt_lines where variant_id = any(${variantIds}::uuid[]))
          or exists (select 1 from distribution.reconciliation_lines where variant_id = any(${variantIds}::uuid[])) as used`.execute(tx.db);
      if (used.rows[0]?.used) {
        throw new AppError('BUSINESS_RULE_VIOLATED', 'Ce produit a déjà servi (stock, commandes ou achats) : désactivez-le à la place');
      }
      if (variantIds.length) {
        await tx.db.deleteFrom('ecommerce.cart_items').where('variant_id', 'in', variantIds).execute();
        await tx.db.deleteFrom('ecommerce.wishlist_items').where('variant_id', 'in', variantIds).execute();
        await tx.db.deleteFrom('catalog.price_list_items').where('variant_id', 'in', variantIds).execute();
        await tx.db.deleteFrom('catalog.product_barcodes').where('variant_id', 'in', variantIds).execute();
        await tx.db.deleteFrom('catalog.product_images').where('variant_id', 'in', variantIds).execute();
        await tx.db.deleteFrom('catalog.product_units').where('variant_id', 'in', variantIds).execute();
      }
      await tx.db.deleteFrom('catalog.product_images').where('product_id', '=', id).execute();
      await tx.db.deleteFrom('catalog.product_variants').where('product_id', '=', id).execute();
      await tx.db.deleteFrom('catalog.product_translations').where('product_id', '=', id).execute();
      await tx.db.deleteFrom('catalog.products').where('id', '=', id).execute();
    });
  }

  // ------------------------------------------------------------------ variantes, conditionnements, codes-barres

  addVariant(ctx: RequestContext, productId: string, body: Catalog.CreateVariantBody): Promise<Catalog.ProductDetail> {
    assertAllowed(ctx, 'catalog.manage', {});
    return this.uow.run(ctx, { reason: `Nouvelle variante ${body.sku}` }, async (tx) => {
      const p = await tx.db.selectFrom('catalog.products').select(['base_unit_id']).where('id', '=', productId).executeTakeFirst();
      if (!p) throw notFound('product');
      await this.insertVariant(tx, productId, p.base_unit_id, body, false);
      await this.touch(tx, productId);
      return this.loadProduct(tx, productId);
    });
  }

  updateVariant(ctx: RequestContext, variantId: string, body: Catalog.UpdateVariantBody): Promise<Catalog.ProductDetail> {
    assertAllowed(ctx, 'catalog.manage', {});
    return this.uow.run(ctx, { reason: 'Modification d’une variante' }, async (tx) => {
      const v = await this.variant(tx, variantId);
      if (body.status && body.status !== 'ACTIVE' && v.is_default) {
        throw new AppError('BUSINESS_RULE_VIOLATED', 'La variante par défaut reste active : désactivez le produit à la place');
      }
      await tx.db
        .updateTable('catalog.product_variants')
        .set({
          ...(body.attributes !== undefined && { attributes: JSON.stringify(body.attributes) }),
          ...(body.weightKg !== undefined && { weight_kg: body.weightKg }),
          ...(body.status !== undefined && { status: body.status }),
        })
        .where('id', '=', variantId)
        .execute();
      await this.touch(tx, v.product_id);
      return this.loadProduct(tx, v.product_id);
    });
  }

  addUnit(ctx: RequestContext, variantId: string, body: Catalog.AddProductUnitBody): Promise<Catalog.ProductDetail> {
    assertAllowed(ctx, 'catalog.manage', {});
    return this.uow.run(ctx, { reason: 'Nouveau conditionnement' }, async (tx) => {
      const v = await this.variant(tx, variantId);
      const unit = await tx.db
        .insertInto('catalog.product_units')
        .values({ variant_id: variantId, unit_id: body.unitId, factor: body.factor, is_sales_unit: body.isSalesUnit, is_purchase_unit: body.isPurchaseUnit })
        .returning('id')
        .executeTakeFirstOrThrow();
      if (body.barcode) await tx.db.insertInto('catalog.product_barcodes').values({ variant_id: variantId, product_unit_id: unit.id, barcode: body.barcode }).execute();
      await this.touch(tx, v.product_id);
      return this.loadProduct(tx, v.product_id);
    });
  }

  addBarcode(ctx: RequestContext, variantId: string, body: Catalog.AddBarcodeBody): Promise<Catalog.ProductDetail> {
    assertAllowed(ctx, 'catalog.manage', {});
    return this.uow.run(ctx, { reason: `Code-barres ${body.barcode}` }, async (tx) => {
      const v = await this.variant(tx, variantId);
      if (body.productUnitId) {
        const owned = await tx.db.selectFrom('catalog.product_units').select('id').where('id', '=', body.productUnitId).where('variant_id', '=', variantId).executeTakeFirst();
        if (!owned) throw new AppError('INVALID_REFERENCE', 'Conditionnement d’une autre variante');
      }
      await tx.db.insertInto('catalog.product_barcodes').values({ variant_id: variantId, product_unit_id: body.productUnitId ?? null, barcode: body.barcode }).execute();
      await this.touch(tx, v.product_id);
      return this.loadProduct(tx, v.product_id);
    });
  }

  removeBarcode(ctx: RequestContext, variantId: string, barcodeId: string): Promise<Catalog.ProductDetail> {
    assertAllowed(ctx, 'catalog.manage', {});
    return this.uow.run(ctx, { reason: 'Retrait d’un code-barres' }, async (tx) => {
      const v = await this.variant(tx, variantId);
      const r = await tx.db.deleteFrom('catalog.product_barcodes').where('id', '=', barcodeId).where('variant_id', '=', variantId).executeTakeFirst();
      if (!r.numDeletedRows) throw notFound('barcode');
      await this.touch(tx, v.product_id);
      return this.loadProduct(tx, v.product_id);
    });
  }

  // ------------------------------------------------------------------ référentiels

  categories(ctx: RequestContext): Promise<Catalog.Category[]> {
    return this.uow.read(ctx, async (db) => {
      const rows = await sql<{ id: string; parent_id: string | null; slug: string; name_fr: string | null; name_ar: string | null; sort: number; is_published: boolean; products: string }>`
        SELECT c.id, c.parent_id, c.slug, fr.name AS name_fr, ar.name AS name_ar, c.sort, c.is_published,
               (SELECT count(*) FROM catalog.products p WHERE p.category_id = c.id AND p.status <> 'ARCHIVED') AS products
        FROM catalog.categories c
        LEFT JOIN catalog.category_translations fr ON fr.category_id = c.id AND fr.locale = 'fr'
        LEFT JOIN catalog.category_translations ar ON ar.category_id = c.id AND ar.locale = 'ar'
        WHERE c.company_id = ${companyOf(ctx)}::uuid
        ORDER BY c.sort, fr.name`.execute(db);
      return rows.rows.map((c) => ({
        id: c.id,
        parentId: c.parent_id,
        slug: c.slug,
        nameFr: c.name_fr ?? c.slug,
        nameAr: c.name_ar,
        sort: c.sort,
        isPublished: c.is_published,
        productCount: Number(c.products),
      }));
    });
  }

  createCategory(ctx: RequestContext, body: Catalog.CreateCategoryBody): Promise<{ id: string }> {
    const companyId = companyOf(ctx);
    assertAllowed(ctx, 'catalog.manage', {});
    return this.uow.run(ctx, { reason: `Catégorie ${body.slug}` }, async (tx) => {
      const c = await tx.db
        .insertInto('catalog.categories')
        .values({ company_id: companyId, slug: body.slug, parent_id: body.parentId ?? null, sort: body.sort, is_published: body.isPublished })
        .returning('id')
        .executeTakeFirstOrThrow();
      await tx.db
        .insertInto('catalog.category_translations')
        .values([{ category_id: c.id, locale: 'fr', name: body.nameFr }, ...(body.nameAr ? [{ category_id: c.id, locale: 'ar', name: body.nameAr }] : [])])
        .execute();
      return { id: c.id };
    });
  }

  updateCategory(ctx: RequestContext, id: string, body: Catalog.UpdateCategoryBody): Promise<void> {
    assertAllowed(ctx, 'catalog.manage', {});
    return this.uow.run(ctx, { reason: 'Modification d’une catégorie' }, async (tx) => {
      if (body.parentId === id) throw new AppError('BUSINESS_RULE_VIOLATED', 'Une catégorie ne peut pas être sa propre parente');
      const r = await tx.db
        .updateTable('catalog.categories')
        .set({
          ...(body.parentId !== undefined && { parent_id: body.parentId }),
          ...(body.sort !== undefined && { sort: body.sort }),
          ...(body.isPublished !== undefined && { is_published: body.isPublished }),
        })
        .where('id', '=', id)
        .executeTakeFirst();
      if (!r.numUpdatedRows) throw notFound('category');
      if (body.nameFr) await tx.db.updateTable('catalog.category_translations').set({ name: body.nameFr }).where('category_id', '=', id).where('locale', '=', 'fr').execute();
      if (body.nameAr === null) await tx.db.deleteFrom('catalog.category_translations').where('category_id', '=', id).where('locale', '=', 'ar').execute();
      else if (body.nameAr) {
        await tx.db
          .insertInto('catalog.category_translations')
          .values({ category_id: id, locale: 'ar', name: body.nameAr })
          .onConflict((oc) => oc.columns(['category_id', 'locale']).doUpdateSet({ name: body.nameAr! }))
          .execute();
      }
    });
  }

  brands(ctx: RequestContext): Promise<Catalog.Brand[]> {
    return this.uow.read(ctx, async (db) => {
      const rows = await sql<{ id: string; name: string; slug: string; products: string }>`
        SELECT b.id, b.name, b.slug, (SELECT count(*) FROM catalog.products p WHERE p.brand_id = b.id AND p.status <> 'ARCHIVED') AS products
        FROM catalog.brands b WHERE b.company_id = ${companyOf(ctx)}::uuid ORDER BY b.name`.execute(db);
      return rows.rows.map((b) => ({ id: b.id, name: b.name, slug: b.slug, productCount: Number(b.products) }));
    });
  }

  createBrand(ctx: RequestContext, body: Catalog.CreateBrandBody): Promise<{ id: string }> {
    const companyId = companyOf(ctx);
    assertAllowed(ctx, 'catalog.manage', {});
    return this.uow.run(ctx, { reason: `Marque ${body.name}` }, async (tx) => {
      const b = await tx.db.insertInto('catalog.brands').values({ company_id: companyId, name: body.name, slug: body.slug }).returning('id').executeTakeFirstOrThrow();
      return { id: b.id };
    });
  }

  units(ctx: RequestContext): Promise<Catalog.Unit[]> {
    return this.uow.read(ctx, async (db) => {
      const rows = await db.selectFrom('catalog.units').select(['id', 'code', 'name', 'kind', 'decimals']).orderBy('kind').orderBy('code').execute();
      const usage = await sql<{ id: string; n: string }>`
        SELECT u.id, (SELECT count(*) FROM catalog.product_units pu WHERE pu.unit_id = u.id)
                   + (SELECT count(*) FROM catalog.products p WHERE p.base_unit_id = u.id) AS n
        FROM catalog.units u`.execute(db);
      const used = new Map(usage.rows.map((r) => [r.id, Number(r.n)]));
      return rows.map((u) => ({ id: u.id, code: u.code, name: u.name, kind: u.kind, decimals: u.decimals, usage: used.get(u.id) ?? 0 }));
    });
  }

  /** Nouvelle unité (Palette, Rouleau, Bidon…) : elle apparaît dans les listes « Unité ». */
  createUnit(ctx: RequestContext, body: Catalog.CreateUnitBody): Promise<{ id: string }> {
    assertAllowed(ctx, 'catalog.manage', {});
    return this.uow.run(ctx, { reason: `Unité ${body.code}` }, async (tx) => {
      const taken = await tx.db.selectFrom('catalog.units').select('id').where('code', '=', body.code).executeTakeFirst();
      if (taken) throw new AppError('CONFLICT', `Le code ${body.code} existe déjà`);
      const u = await tx.db
        .insertInto('catalog.units')
        .values({ code: body.code, name: body.name, kind: body.kind, decimals: body.decimals })
        .returning('id')
        .executeTakeFirstOrThrow();
      return { id: u.id };
    });
  }

  /** Renommer une unité (le code et le type restent : des quantités en dépendent). */
  updateUnit(ctx: RequestContext, id: string, body: Catalog.UpdateUnitBody): Promise<void> {
    assertAllowed(ctx, 'catalog.manage', {});
    return this.uow.run(ctx, { reason: 'Modification d’une unité' }, async (tx) => {
      const r = await tx.db.updateTable('catalog.units').set({ name: body.name }).where('id', '=', id).executeTakeFirst();
      if (!r.numUpdatedRows) throw notFound('unit');
    });
  }

  /** Supprimer une unité : seulement si aucun produit ni conditionnement ne l'utilise. */
  deleteUnit(ctx: RequestContext, id: string): Promise<void> {
    assertAllowed(ctx, 'catalog.manage', {});
    return this.uow.run(ctx, { reason: 'Suppression d’une unité' }, async (tx) => {
      const used = await sql<{ n: string }>`
        SELECT (SELECT count(*) FROM catalog.product_units WHERE unit_id = ${id}::uuid)
             + (SELECT count(*) FROM catalog.products WHERE base_unit_id = ${id}::uuid) AS n`.execute(tx.db);
      if (Number(used.rows[0]?.n ?? 0) > 0) throw new AppError('BUSINESS_RULE_VIOLATED', 'Unité utilisée par des produits : elle ne peut pas être supprimée');
      const r = await tx.db.deleteFrom('catalog.units').where('id', '=', id).executeTakeFirst();
      if (!r.numDeletedRows) throw notFound('unit');
    });
  }

  taxRates(ctx: RequestContext): Promise<Catalog.TaxRate[]> {
    return this.uow.read(ctx, async (db) => {
      const rows = await sql<{ id: string; code: string; rate: string; valid_from: string; valid_to: string | null; products: string }>`
        SELECT t.id, t.code, t.rate::text AS rate, t.valid_from::text AS valid_from, t.valid_to::text AS valid_to,
               (SELECT count(*) FROM catalog.products p WHERE p.tax_rate_id = t.id) AS products
        FROM catalog.tax_rates t WHERE t.company_id = ${companyOf(ctx)}::uuid
        ORDER BY t.code, t.valid_from DESC`.execute(db);
      return rows.rows.map((t) => ({ id: t.id, code: t.code, rate: t.rate, validFrom: t.valid_from, validTo: t.valid_to, productCount: Number(t.products) }));
    });
  }

  /**
   * Nouveau taux : pour un code existant, la période ouverte est close la veille et les
   * produits basculent sur le nouveau taux (les ventes passées gardent leur taux figé
   * dans les lignes). Un nouveau taux d'un code existant ne peut pas être futur : il
   * s'applique dès sa création.
   */
  createTaxRate(ctx: RequestContext, body: Catalog.CreateTaxRateBody): Promise<{ id: string }> {
    const companyId = companyOf(ctx);
    assertAllowed(ctx, 'prices.manage', {});
    return this.uow.run(ctx, { reason: body.reason }, async (tx) => {
      const open = await tx.db
        .selectFrom('catalog.tax_rates')
        .select(['id', 'valid_from'])
        .where('company_id', '=', companyId)
        .where('code', '=', body.code)
        .where('valid_to', 'is', null)
        .forUpdate()
        .executeTakeFirst();
      const today = new Date().toISOString().slice(0, 10);
      if (open && body.validFrom > today) throw new AppError('BUSINESS_RULE_VIOLATED', 'Le nouveau taux d’un code existant prend effet aujourd’hui au plus tard');
      if (open) {
        await sql`UPDATE catalog.tax_rates SET valid_to = ${body.validFrom}::date - 1 WHERE id = ${open.id}::uuid`.execute(tx.db);
      }
      const created = await tx.db
        .insertInto('catalog.tax_rates')
        .values({ company_id: companyId, code: body.code, rate: body.rate, valid_from: body.validFrom })
        .returning('id')
        .executeTakeFirstOrThrow();
      if (open) await tx.db.updateTable('catalog.products').set({ tax_rate_id: created.id }).where('tax_rate_id', '=', open.id).execute();
      return { id: created.id };
    });
  }

  // ------------------------------------------------------------------ outils

  private async insertVariant(
    tx: TxContext,
    productId: string,
    baseUnitId: string,
    v: { sku: string; attributes: Record<string, string>; weightKg?: string | undefined; barcode?: string | undefined },
    isDefault: boolean,
  ): Promise<string> {
    const variant = await tx.db
      .insertInto('catalog.product_variants')
      .values({ product_id: productId, sku: v.sku, attributes: JSON.stringify(v.attributes), weight_kg: v.weightKg ?? null, is_default: isDefault, status: 'ACTIVE' })
      .returning('id')
      .executeTakeFirstOrThrow();
    const unit = await tx.db
      .insertInto('catalog.product_units')
      .values({ variant_id: variant.id, unit_id: baseUnitId, factor: '1', is_sales_unit: true, is_purchase_unit: true })
      .returning('id')
      .executeTakeFirstOrThrow();
    if (v.barcode) await tx.db.insertInto('catalog.product_barcodes').values({ variant_id: variant.id, product_unit_id: unit.id, barcode: v.barcode }).execute();
    return variant.id;
  }

  private async assertTaxAndUnit(tx: TxContext, taxRateId: string, unitId: string | null): Promise<void> {
    const tax = await tx.db.selectFrom('catalog.tax_rates').select(['valid_to']).where('id', '=', taxRateId).executeTakeFirst();
    if (!tax) throw new AppError('INVALID_REFERENCE', 'Taux de TVA inconnu');
    if (tax.valid_to !== null) throw new AppError('INVALID_REFERENCE', 'Ce taux de TVA n’est plus en vigueur');
    if (unitId) {
      const unit = await tx.db.selectFrom('catalog.units').select('id').where('id', '=', unitId).executeTakeFirst();
      if (!unit) throw new AppError('INVALID_REFERENCE', 'Unité inconnue');
    }
  }

  private async variant(tx: TxContext, id: string) {
    const v = await tx.db.selectFrom('catalog.product_variants').select(['id', 'product_id', 'is_default']).where('id', '=', id).executeTakeFirst();
    if (!v) throw notFound('variant');
    return v;
  }

  private async touch(tx: TxContext, productId: string): Promise<void> {
    await tx.db.updateTable('catalog.products').set({ version: sql<number>`version + 1` }).where('id', '=', productId).execute();
    tx.outbox.publish('catalog.product.updated', { productId }, { aggregateId: productId });
  }

  private async loadProduct(tx: Pick<TxContext, 'db'>, id: string): Promise<Catalog.ProductDetail> {
    const p = await tx.db
      .selectFrom('catalog.products as p')
      .innerJoin('catalog.units as u', 'u.id', 'p.base_unit_id')
      .select(['p.id', 'p.code', 'p.slug', 'p.category_id', 'p.brand_id', 'p.tax_rate_id', 'p.base_unit_id', 'u.code as unit_code', 'p.tracking', 'p.status', 'p.is_published', 'p.version', 'p.updated_at'])
      .where('p.id', '=', id)
      .executeTakeFirst();
    if (!p) throw notFound('product');
    const translations = await tx.db.selectFrom('catalog.product_translations').select(['locale', 'name', 'description']).where('product_id', '=', id).execute();
    const fr = translations.find((t) => t.locale === 'fr');
    const ar = translations.find((t) => t.locale === 'ar');
    const variants = await tx.db
      .selectFrom('catalog.product_variants')
      .select(['id', 'sku', 'attributes', 'weight_kg', 'is_default', 'status'])
      .where('product_id', '=', id)
      .orderBy('is_default', 'desc')
      .orderBy('sku')
      .execute();
    const ids = variants.map((v) => v.id);
    const units = ids.length
      ? await tx.db
          .selectFrom('catalog.product_units as pu')
          .innerJoin('catalog.units as u', 'u.id', 'pu.unit_id')
          .select(['pu.id', 'pu.variant_id', 'pu.unit_id', 'u.code', 'u.name', 'pu.factor', 'pu.is_sales_unit', 'pu.is_purchase_unit'])
          .where('pu.variant_id', 'in', ids)
          .orderBy('pu.factor')
          .execute()
      : [];
    const barcodes = ids.length
      ? await tx.db.selectFrom('catalog.product_barcodes').select(['id', 'variant_id', 'barcode', 'product_unit_id']).where('variant_id', 'in', ids).orderBy('barcode').execute()
      : [];
    return {
      id: p.id,
      code: p.code,
      slug: p.slug,
      categoryId: p.category_id,
      brandId: p.brand_id,
      taxRateId: p.tax_rate_id,
      baseUnitId: p.base_unit_id,
      baseUnitCode: p.unit_code,
      tracking: p.tracking as Catalog.ProductDetail['tracking'],
      status: p.status as Catalog.ProductDetail['status'],
      isPublished: p.is_published,
      version: p.version,
      nameFr: fr?.name ?? p.code,
      descriptionFr: fr?.description ?? null,
      nameAr: ar?.name ?? null,
      descriptionAr: ar?.description ?? null,
      updatedAt: p.updated_at.toISOString(),
      variants: variants.map((v) => ({
        id: v.id,
        sku: v.sku,
        attributes: (v.attributes ?? {}) as Record<string, string>,
        weightKg: v.weight_kg,
        isDefault: v.is_default,
        status: v.status as Catalog.VariantDetail['status'],
        units: units
          .filter((u) => u.variant_id === v.id)
          .map((u) => ({ id: u.id, unitId: u.unit_id, unitCode: u.code, unitName: u.name, factor: u.factor, isSalesUnit: u.is_sales_unit, isPurchaseUnit: u.is_purchase_unit })),
        barcodes: barcodes.filter((b) => b.variant_id === v.id).map((b) => ({ id: b.id, barcode: b.barcode, productUnitId: b.product_unit_id })),
      })),
    };
  }
}
