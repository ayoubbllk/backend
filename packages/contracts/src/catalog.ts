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

// ------------------------------------------------------------------ administration du catalogue (ERP)

const Slug = z.string().trim().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'Slug : minuscules, chiffres et tirets');
const ProductCode = z.string().trim().regex(/^[A-Z0-9][A-Z0-9._-]{1,39}$/, 'Code : majuscules, chiffres, point, tiret ou _');
const Sku = z.string().trim().regex(/^[A-Z0-9][A-Z0-9._-]{1,39}$/, 'SKU : majuscules, chiffres, point, tiret ou _');
const Barcode = z.string().trim().regex(/^[0-9A-Za-z-]{4,64}$/, 'Code-barres : 4 à 64 caractères');
const Weight = z.string().regex(/^\d{1,6}(\.\d{1,3})?$/, 'Poids en kg, 3 décimales au plus');
const Attributes = z.record(z.string().trim().min(1).max(40), z.string().trim().min(1).max(80));
export const ProductStatus = z.enum(['DRAFT', 'ACTIVE', 'INACTIVE', 'ARCHIVED']);
export const VariantStatus = z.enum(['ACTIVE', 'INACTIVE', 'ARCHIVED']);
export const Tracking = z.enum(['NONE', 'BATCH', 'BATCH_EXPIRY', 'SERIAL']);

export const ProductListQuery = CursorQuery.extend({
  search: z.string().trim().min(2).max(100).optional(),
  categoryId: Uuid.optional(),
  brandId: Uuid.optional(),
  status: ProductStatus.optional(),
});
export type ProductListQuery = z.infer<typeof ProductListQuery>;

export const ProductSummary = z.object({
  id: Uuid,
  code: z.string(),
  name: z.string(),
  categoryId: Uuid,
  categoryName: z.string(),
  brandName: z.string().nullable(),
  status: ProductStatus,
  isPublished: z.boolean(),
  taxRate: z.string(),
  baseUnitCode: z.string(),
  variantCount: z.number().int(),
  defaultSku: z.string().nullable(),
  publicPrice: MoneyString.nullable(),
});
export type ProductSummary = z.infer<typeof ProductSummary>;

export const ProductUnit = z.object({
  id: Uuid,
  unitId: Uuid,
  unitCode: z.string(),
  unitName: z.string(),
  factor: z.string(),
  isSalesUnit: z.boolean(),
  isPurchaseUnit: z.boolean(),
});
export type ProductUnit = z.infer<typeof ProductUnit>;

export const VariantDetail = z.object({
  id: Uuid,
  sku: z.string(),
  attributes: z.record(z.string(), z.string()),
  weightKg: z.string().nullable(),
  isDefault: z.boolean(),
  status: VariantStatus,
  units: z.array(ProductUnit),
  barcodes: z.array(z.object({ id: Uuid, barcode: z.string(), productUnitId: Uuid.nullable() })),
});
export type VariantDetail = z.infer<typeof VariantDetail>;

export const ProductDetail = z.object({
  id: Uuid,
  code: z.string(),
  slug: z.string(),
  categoryId: Uuid,
  brandId: Uuid.nullable(),
  taxRateId: Uuid,
  baseUnitId: Uuid,
  baseUnitCode: z.string(),
  tracking: Tracking,
  status: ProductStatus,
  isPublished: z.boolean(),
  version: z.number().int(),
  nameFr: z.string(),
  descriptionFr: z.string().nullable(),
  nameAr: z.string().nullable(),
  descriptionAr: z.string().nullable(),
  variants: z.array(VariantDetail),
  updatedAt: z.string(),
});
export type ProductDetail = z.infer<typeof ProductDetail>;

export const CreateProductBody = z.strictObject({
  code: ProductCode,
  nameFr: z.string().trim().min(2).max(200),
  nameAr: z.string().trim().min(2).max(200).optional(),
  descriptionFr: z.string().trim().max(5000).optional(),
  categoryId: Uuid,
  brandId: Uuid.optional(),
  taxRateId: Uuid,
  baseUnitId: Uuid,
  tracking: Tracking.default('NONE'),
  sku: Sku.optional().describe('SKU de la variante par défaut (code produit sinon)'),
  barcode: Barcode.optional(),
  weightKg: Weight.optional(),
});
export type CreateProductBody = z.infer<typeof CreateProductBody>;

/** Modification d'une fiche (If-Match = version). Le code et l'unité de base sont figés : ils identifient le produit et son stock. */
export const UpdateProductBody = z
  .strictObject({
    nameFr: z.string().trim().min(2).max(200),
    nameAr: z.string().trim().min(2).max(200).nullable(),
    descriptionFr: z.string().trim().max(5000).nullable(),
    descriptionAr: z.string().trim().max(5000).nullable(),
    categoryId: Uuid,
    brandId: Uuid.nullable(),
    taxRateId: Uuid,
    tracking: Tracking,
    status: ProductStatus,
  })
  .partial()
  .refine((b) => Object.keys(b).length > 0, 'Au moins un champ à modifier');
export type UpdateProductBody = z.infer<typeof UpdateProductBody>;

export const PublishBody = z.strictObject({ published: z.boolean() });
export type PublishBody = z.infer<typeof PublishBody>;

export const CreateVariantBody = z.strictObject({
  sku: Sku,
  attributes: Attributes.default({}),
  weightKg: Weight.optional(),
  barcode: Barcode.optional(),
});
export type CreateVariantBody = z.infer<typeof CreateVariantBody>;

export const UpdateVariantBody = z
  .strictObject({ attributes: Attributes, weightKg: Weight.nullable(), status: VariantStatus })
  .partial()
  .refine((b) => Object.keys(b).length > 0, 'Au moins un champ à modifier');
export type UpdateVariantBody = z.infer<typeof UpdateVariantBody>;

/** Conditionnement : 1 carton = 12 pièces (facteur vers l'unité de base). */
export const AddProductUnitBody = z.strictObject({
  unitId: Uuid,
  factor: z
    .string()
    .regex(/^\d{1,6}(\.\d{1,4})?$/, 'Facteur décimal, 4 décimales au plus')
    .refine((v) => Number(v) > 0, 'Facteur strictement positif'),
  isSalesUnit: z.boolean().default(true),
  isPurchaseUnit: z.boolean().default(false),
  barcode: Barcode.optional(),
});
export type AddProductUnitBody = z.infer<typeof AddProductUnitBody>;

export const AddBarcodeBody = z.strictObject({ barcode: Barcode, productUnitId: Uuid.optional() });
export type AddBarcodeBody = z.infer<typeof AddBarcodeBody>;

export const VariantChildParam = z.strictObject({ id: Uuid, childId: Uuid });

export const Category = z.object({
  id: Uuid,
  parentId: Uuid.nullable(),
  slug: z.string(),
  nameFr: z.string(),
  nameAr: z.string().nullable(),
  sort: z.number().int(),
  isPublished: z.boolean(),
  productCount: z.number().int(),
});
export type Category = z.infer<typeof Category>;

export const CreateCategoryBody = z.strictObject({
  slug: Slug,
  nameFr: z.string().trim().min(2).max(120),
  nameAr: z.string().trim().min(2).max(120).optional(),
  parentId: Uuid.optional(),
  sort: z.number().int().min(0).max(10000).default(0),
  isPublished: z.boolean().default(true),
});
export type CreateCategoryBody = z.infer<typeof CreateCategoryBody>;

export const UpdateCategoryBody = z
  .strictObject({
    nameFr: z.string().trim().min(2).max(120),
    nameAr: z.string().trim().min(2).max(120).nullable(),
    parentId: Uuid.nullable(),
    sort: z.number().int().min(0).max(10000),
    isPublished: z.boolean(),
  })
  .partial()
  .refine((b) => Object.keys(b).length > 0, 'Au moins un champ à modifier');
export type UpdateCategoryBody = z.infer<typeof UpdateCategoryBody>;

export const Brand = z.object({ id: Uuid, name: z.string(), slug: z.string(), productCount: z.number().int() });
export type Brand = z.infer<typeof Brand>;
export const CreateBrandBody = z.strictObject({ name: z.string().trim().min(2).max(120), slug: Slug });
export type CreateBrandBody = z.infer<typeof CreateBrandBody>;

export const Unit = z.object({
  id: Uuid,
  code: z.string(),
  name: z.string(),
  kind: z.string(),
  decimals: z.number().int(),
  /** Produits et conditionnements qui l'utilisent (0 = supprimable). */
  usage: z.number().int().optional(),
});
export type Unit = z.infer<typeof Unit>;

/** Unité ajoutée par l'admin (Catalogue → Unités). */
export const UnitKind = z.enum(['COUNT', 'WEIGHT', 'VOLUME', 'LENGTH']);
export const CreateUnitBody = z.strictObject({
  code: z.string().trim().toUpperCase().regex(/^[A-Z0-9_]{1,10}$/, 'Code : 1 à 10 lettres, chiffres ou _'),
  name: z.string().trim().min(2).max(60),
  kind: UnitKind.default('COUNT'),
  decimals: z.number().int().min(0).max(3).default(0),
});
export type CreateUnitBody = z.infer<typeof CreateUnitBody>;
export const UpdateUnitBody = z.strictObject({ name: z.string().trim().min(2).max(60) });
export type UpdateUnitBody = z.infer<typeof UpdateUnitBody>;

/** Taux de TVA daté : un nouveau taux ouvre une période et clôt la précédente (aucun chevauchement en base). */
export const TaxRate = z.object({
  id: Uuid,
  code: z.string(),
  rate: z.string(),
  validFrom: z.string(),
  validTo: z.string().nullable(),
  productCount: z.number().int(),
});
export type TaxRate = z.infer<typeof TaxRate>;

export const CreateTaxRateBody = z.strictObject({
  code: z.string().trim().regex(/^[A-Z0-9_]{2,20}$/, 'Code : majuscules, chiffres et _'),
  rate: z
    .string()
    .regex(/^\d{1,3}(\.\d{1,2})?$/, 'Taux en pourcentage, 2 décimales au plus')
    .refine((v) => Number(v) <= 100, 'Taux entre 0 et 100'),
  validFrom: z.iso.date(),
  reason: z.string().trim().min(3).max(500),
});
export type CreateTaxRateBody = z.infer<typeof CreateTaxRateBody>;


export const ShopCategory = z.object({
  id: Uuid,
  slug: z.string(),
  name: z.string(),
  parentId: Uuid.nullable(),
  sort: z.number().int(),
});
export type ShopCategory = z.infer<typeof ShopCategory>;

export const ShopProductParams = z.strictObject({ slug: Slug });

/** Scan d'un code-barres dans l'application : retrouve le produit publié (code-barres, sinon SKU). */
export const ShopBarcodeParams = z.strictObject({ code: z.string().trim().regex(/^[0-9A-Za-z._-]{2,64}$/, 'Code-barres invalide') });
export const ShopBarcodeMatch = z.object({ productId: Uuid, slug: z.string(), name: z.string() });
export type ShopBarcodeMatch = z.infer<typeof ShopBarcodeMatch>;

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
