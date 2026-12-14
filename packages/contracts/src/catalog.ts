import { z } from 'zod';
import { CursorQuery, MoneyString, Uuid } from './common';

export const VariantListQuery = CursorQuery.extend({
  search: z.string().trim().min(2).max(100).optional(),
  categoryId: Uuid.optional(),
  status: z.enum(['ACTIVE', 'INACTIVE', 'ARCHIVED']).optional(),
});
export type VariantListQuery = z.infer<typeof VariantListQuery>;

export const VariantSummary = z.object({
  variantId: Uuid,
  productId: Uuid,
  sku: z.string(),
  name: z.string(),
  productCode: z.string(),
  categoryId: Uuid,
  status: z.string(),
  baseUnitCode: z.string(),
  tracking: z.enum(['NONE', 'BATCH', 'BATCH_EXPIRY', 'SERIAL']),
});
export type VariantSummary = z.infer<typeof VariantSummary>;

export const BarcodeParams = z.strictObject({ barcode: z.string().regex(/^[0-9A-Za-z-]{4,64}$/) });
export const BarcodeQuery = z.strictObject({ terminalId: Uuid, customerId: Uuid.optional() });

export const BarcodeLookupResponse = z.object({
  variantId: Uuid,
  productUnitId: Uuid,
  sku: z.string(),
  name: z.string(),
  unitCode: z.string(),
  unitFactor: z.string(),
  unitPrice: MoneyString,
  taxRate: z.string(),
  pricesIncludeTax: z.boolean(),
  priceListId: Uuid,
});
export type BarcodeLookupResponse = z.infer<typeof BarcodeLookupResponse>;

export const ShopProductQuery = CursorQuery.extend({
  search: z.string().trim().min(2).max(100).optional(),
  category: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/).optional(),
});
export type ShopProductQuery = z.infer<typeof ShopProductQuery>;

export const ShopProduct = z.object({
  productId: Uuid,
  slug: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  variants: z.array(z.object({ variantId: Uuid, sku: z.string(), price: MoneyString.nullable() })),
});
export type ShopProduct = z.infer<typeof ShopProduct>;

const Slug = z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/).max(200);

export const ShopCategory = z.object({
  id: Uuid,
  slug: z.string(),
  name: z.string(),
  parentId: Uuid.nullable(),
  sort: z.number().int(),
});
export type ShopCategory = z.infer<typeof ShopCategory>;

export const ShopProductParams = z.strictObject({ slug: Slug });

/** Fiche produit : chaque variante liste ses unités de vente (productUnitId à envoyer au panier). */
export const ShopProductDetail = z.object({
  productId: Uuid,
  slug: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  category: z.object({ id: Uuid, slug: z.string(), name: z.string() }),
  imageAttachmentIds: z.array(Uuid).describe('Pièces jointes ; URL signée à demander séparément'),
  variants: z.array(
    z.object({
      variantId: Uuid,
      sku: z.string(),
      isDefault: z.boolean(),
      attributes: z.record(z.string(), z.unknown()),
      price: MoneyString.nullable().describe('Prix public indicatif pour 1 unité de base, recalculé au checkout'),
      units: z.array(
        z.object({
          productUnitId: Uuid,
          unitCode: z.string(),
          unitName: z.string(),
          factor: z.string().describe('Nombre d’unités de base dans cette unité'),
          decimals: z.number().int().describe('Décimales autorisées pour la quantité'),
        }),
      ),
    }),
  ),
});
export type ShopProductDetail = z.infer<typeof ShopProductDetail>;
