import { z } from 'zod';
import { IsoDateTime, MoneyString, QuantityString, Uuid } from './common';

export const PriceListType = z.enum(['PUBLIC_B2C', 'PRO_B2B', 'ARTISAN_STANDARD', 'ARTISAN_PREMIUM', 'NEGOTIATED']);
export const PriceListStatus = z.enum(['ACTIVE', 'INACTIVE', 'ARCHIVED']);
export const Channel = z.enum(['POS', 'WEB', 'MOBILE', 'DISTRIBUTION', 'BACKOFFICE']);
const Reason = z.string().trim().min(3).max(500);

export const PriceList = z.object({
  id: Uuid,
  code: z.string(),
  name: z.string(),
  type: PriceListType,
  priority: z.number().int(),
  branchId: Uuid.nullable(),
  branchName: z.string().nullable(),
  pricesIncludeTax: z.boolean(),
  status: PriceListStatus,
  version: z.number().int(),
  activeItemCount: z.number().int(),
  assignmentCount: z.number().int(),
});
export type PriceList = z.infer<typeof PriceList>;

export const CreatePriceListBody = z.strictObject({
  code: z.string().trim().regex(/^[A-Z0-9_]{2,40}$/, 'Code : majuscules, chiffres et _'),
  name: z.string().trim().min(2).max(120),
  type: PriceListType,
  priority: z.number().int().min(0).max(1000).default(0),
  branchId: Uuid.optional(),
  pricesIncludeTax: z.boolean(),
});
export type CreatePriceListBody = z.infer<typeof CreatePriceListBody>;

export const UpdatePriceListBody = z
  .strictObject({ name: z.string().trim().min(2).max(120), priority: z.number().int().min(0).max(1000), status: PriceListStatus })
  .partial()
  .refine((b) => Object.keys(b).length > 0, 'Au moins un champ à modifier');
export type UpdatePriceListBody = z.infer<typeof UpdatePriceListBody>;

export const PriceItemQuery = z.strictObject({
  search: z.string().trim().min(2).max(100).optional(),
  variantId: Uuid.optional(),
  history: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
});
export type PriceItemQuery = z.infer<typeof PriceItemQuery>;

/** Prix daté : un changement ouvre une nouvelle période et clôt la précédente, jamais d'écrasement. */
export const PriceItem = z.object({
  id: Uuid,
  priceListId: Uuid,
  priceListCode: z.string(),
  priceListName: z.string(),
  variantId: Uuid,
  sku: z.string(),
  name: z.string(),
  productUnitId: Uuid.nullable(),
  unitCode: z.string().nullable(),
  minQty: z.string(),
  unitPrice: MoneyString,
  validFrom: IsoDateTime,
  validTo: IsoDateTime.nullable(),
  current: z.boolean(),
});
export type PriceItem = z.infer<typeof PriceItem>;

export const SetPriceBody = z.strictObject({
  variantId: Uuid,
  productUnitId: Uuid.optional().describe('Prix d’un conditionnement (sinon unité de base)'),
  minQty: QuantityString.default('1').describe('Palier : prix applicable à partir de cette quantité'),
  unitPrice: MoneyString,
  validFrom: IsoDateTime.optional().describe('Par défaut : maintenant'),
  reason: Reason,
});
export type SetPriceBody = z.infer<typeof SetPriceBody>;

export const EndPriceBody = z.strictObject({ reason: Reason });

export const PriceAssignment = z.object({
  id: Uuid,
  customerId: Uuid.nullable(),
  customerName: z.string().nullable(),
  segment: z.string().nullable(),
  branchId: Uuid.nullable(),
  branchName: z.string().nullable(),
  priority: z.number().int(),
  validFrom: IsoDateTime,
  validTo: IsoDateTime.nullable(),
});
export type PriceAssignment = z.infer<typeof PriceAssignment>;

/** Attribution d'une liste à un client (prix négociés) ou à un segment de clientèle. */
export const CreateAssignmentBody = z
  .strictObject({
    customerId: Uuid.optional(),
    segment: z.string().trim().min(2).max(50).optional(),
    branchId: Uuid.optional(),
    priority: z.number().int().min(0).max(1000).default(0),
    validUntil: IsoDateTime.optional(),
  })
  .refine((b) => (b.customerId ? 1 : 0) + (b.segment ? 1 : 0) === 1, { message: 'Un client ou un segment, exactement', path: ['customerId'] });
export type CreateAssignmentBody = z.infer<typeof CreateAssignmentBody>;

export const ResolveQuery = z.strictObject({
  variantId: Uuid,
  customerId: Uuid.optional(),
  branchId: Uuid.optional(),
  quantity: QuantityString.default('1'),
  channel: Channel.default('BACKOFFICE'),
});
export type ResolveQuery = z.infer<typeof ResolveQuery>;

/** Prix tel que le moteur serveur le calcule : la même résolution que la caisse, la boutique et le mobile. */
export const ResolvedPrice = z.object({
  variantId: Uuid,
  priceListId: Uuid.nullable(),
  priceListCode: z.string().nullable(),
  priceListType: z.string().nullable(),
  unitPrice: MoneyString.nullable(),
  minQty: z.string().nullable(),
  pricesIncludeTax: z.boolean().nullable(),
  promotion: z.object({ code: z.string(), discount: MoneyString }).nullable(),
  netLineTotal: MoneyString.nullable(),
});
export type ResolvedPrice = z.infer<typeof ResolvedPrice>;

// ------------------------------------------------------------------ promotions et coupons

export const PromotionType = z.enum(['PERCENT', 'AMOUNT', 'BUY_X_GET_Y', 'FREE_SHIPPING']);
export const PromotionStatus = z.enum(['DRAFT', 'ACTIVE', 'PAUSED', 'ENDED']);

export const PromotionTarget = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('ALL') }),
  z.object({ kind: z.literal('CATEGORIES'), ids: z.array(Uuid).min(1).max(200) }),
  z.object({ kind: z.literal('VARIANTS'), ids: z.array(Uuid).min(1).max(500) }),
]);

/** Règles d'une promotion, validées selon son type (colonne jsonb promotions.rules). */
export const PromotionRules = z.object({
  target: PromotionTarget.default({ kind: 'ALL' }),
  percent: z.string().regex(/^\d{1,2}(\.\d{1,2})?$/).optional().describe('PERCENT : remise en %'),
  amountPerUnit: MoneyString.optional().describe('AMOUNT : remise par unité'),
  minQty: QuantityString.optional().describe('Quantité minimale sur la ligne'),
  buyQty: z.number().int().min(1).optional().describe('BUY_X_GET_Y'),
  getQty: z.number().int().min(1).optional().describe('BUY_X_GET_Y'),
  minOrderAmount: MoneyString.optional().describe('FREE_SHIPPING : montant minimal de commande'),
});
export type PromotionRules = z.infer<typeof PromotionRules>;

export const Promotion = z.object({
  id: Uuid,
  code: z.string(),
  type: PromotionType,
  rules: PromotionRules,
  validFrom: IsoDateTime,
  validTo: IsoDateTime.nullable(),
  channels: z.array(Channel),
  maxUses: z.number().int().nullable(),
  status: PromotionStatus,
  couponCount: z.number().int(),
  automatic: z.boolean().describe('Sans coupon : appliquée d’office par le moteur de prix'),
});
export type Promotion = z.infer<typeof Promotion>;

export const CreatePromotionBody = z
  .strictObject({
    code: z.string().trim().regex(/^[A-Z0-9_-]{3,40}$/, 'Code : majuscules, chiffres, - ou _'),
    type: PromotionType,
    rules: PromotionRules,
    validFrom: IsoDateTime,
    validTo: IsoDateTime.optional(),
    channels: z.array(Channel).min(1),
    maxUses: z.number().int().min(1).optional(),
  })
  .superRefine((b, ctx) => {
    if (b.type === 'PERCENT' && !(b.rules.percent && Number(b.rules.percent) > 0 && Number(b.rules.percent) < 100)) {
      ctx.addIssue({ code: 'custom', path: ['rules', 'percent'], message: 'Pourcentage entre 0 et 100 exclus' });
    }
    if (b.type === 'AMOUNT' && !(b.rules.amountPerUnit && Number(b.rules.amountPerUnit) > 0)) {
      ctx.addIssue({ code: 'custom', path: ['rules', 'amountPerUnit'], message: 'Remise par unité obligatoire' });
    }
    if (b.type === 'BUY_X_GET_Y' && !(b.rules.buyQty && b.rules.getQty)) {
      ctx.addIssue({ code: 'custom', path: ['rules', 'buyQty'], message: 'Quantités achetée et offerte obligatoires' });
    }
    if (b.validTo && b.validTo <= b.validFrom) ctx.addIssue({ code: 'custom', path: ['validTo'], message: 'La fin doit suivre le début' });
  });
export type CreatePromotionBody = z.infer<typeof CreatePromotionBody>;

export const SetPromotionStatusBody = z.strictObject({ status: PromotionStatus, reason: Reason });
export type SetPromotionStatusBody = z.infer<typeof SetPromotionStatusBody>;

export const Coupon = z.object({
  id: Uuid,
  code: z.string(),
  maxUses: z.number().int().nullable(),
  maxUsesPerCustomer: z.number().int().nullable(),
  usedCount: z.number().int(),
});
export type Coupon = z.infer<typeof Coupon>;

export const CreateCouponBody = z.strictObject({
  code: z.string().trim().regex(/^[A-Za-z0-9_-]{4,40}$/, 'Code : 4 à 40 caractères, lettres, chiffres, - ou _'),
  maxUses: z.number().int().min(1).optional(),
  maxUsesPerCustomer: z.number().int().min(1).optional(),
});
export type CreateCouponBody = z.infer<typeof CreateCouponBody>;

// ------------------------------------------------------------------ dérogations de prix

export const OverrideStatus = z.enum(['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED']);

export const PriceOverride = z.object({
  id: Uuid,
  orderId: Uuid,
  orderNumber: z.string(),
  lineNo: z.number().int(),
  sku: z.string(),
  name: z.string(),
  quantity: z.string(),
  listPrice: MoneyString,
  requestedPrice: MoneyString,
  reason: z.string(),
  requestedBy: Uuid,
  requestedByLabel: z.string(),
  status: OverrideStatus,
  approvedBy: Uuid.nullable(),
  createdAt: IsoDateTime,
});
export type PriceOverride = z.infer<typeof PriceOverride>;

export const OverrideListQuery = z.strictObject({ status: OverrideStatus.optional() });
export const DecideOverrideBody = z.strictObject({ approve: z.boolean(), reason: Reason });
export type DecideOverrideBody = z.infer<typeof DecideOverrideBody>;
