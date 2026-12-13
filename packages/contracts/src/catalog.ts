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
