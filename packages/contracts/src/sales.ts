import { z } from 'zod';
import { CursorQuery, IsoDateTime, MoneyString, QuantityString, Totals, Uuid } from './common';

const Phone = z.string().regex(/^\+\d{8,15}$/, 'Téléphone au format international (+213…)');
const TaxId = z.string().regex(/^[0-9A-Za-z/-]{5,30}$/);

export const CustomerType = z.enum(['INDIVIDUAL', 'BUSINESS', 'ARTISAN']);
export const CustomerStatus = z.enum(['ACTIVE', 'BLOCKED', 'ARCHIVED']);

export const CreateCustomerBody = z.strictObject({
  type: CustomerType,
  displayName: z.string().trim().min(2).max(200),
  phone: Phone.optional(),
  email: z.email().max(254).optional(),
  segment: z.string().trim().max(50).optional(),
  nif: TaxId.optional(),
  nis: TaxId.optional(),
  rc: TaxId.optional(),
  artImposition: TaxId.optional(),
  defaultPriceListId: Uuid.optional(),
  paymentTermsDays: z.number().int().min(0).max(365).default(0),
});
export type CreateCustomerBody = z.infer<typeof CreateCustomerBody>;

/** Modification partielle d'une fiche : `If-Match` obligatoire. */
export const UpdateCustomerBody = z
  .strictObject({
    displayName: z.string().trim().min(2).max(200),
    phone: Phone.nullable(),
    email: z.email().max(254).nullable(),
    segment: z.string().trim().max(50).nullable(),
    nif: TaxId.nullable(),
    nis: TaxId.nullable(),
    rc: TaxId.nullable(),
    artImposition: TaxId.nullable(),
    defaultPriceListId: Uuid.nullable(),
    paymentTermsDays: z.number().int().min(0).max(365),
    status: CustomerStatus,
  })
  .partial()
  .refine((b) => Object.keys(b).length > 0, 'Au moins un champ à modifier');
export type UpdateCustomerBody = z.infer<typeof UpdateCustomerBody>;

/** Plafond de crédit : action sensible, permission dédiée et motif obligatoire. */
export const SetCreditLimitBody = z.strictObject({
  creditLimit: MoneyString,
  reason: z.string().trim().min(3).max(500),
});
export type SetCreditLimitBody = z.infer<typeof SetCreditLimitBody>;

export const Customer = z.object({
  id: Uuid,
  code: z.string(),
  type: CustomerType,
  displayName: z.string(),
  phone: z.string().nullable(),
  email: z.string().nullable(),
  segment: z.string().nullable(),
  nif: z.string().nullable(),
  nis: z.string().nullable(),
  rc: z.string().nullable(),
  artImposition: z.string().nullable(),
  defaultPriceListId: Uuid.nullable(),
  creditLimit: MoneyString,
  paymentTermsDays: z.number().int(),
  status: CustomerStatus,
  version: z.number().int(),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type Customer = z.infer<typeof Customer>;

export const CustomerListQuery = CursorQuery.extend({
  search: z.string().trim().min(2).max(100).optional(),
  type: CustomerType.optional(),
  status: CustomerStatus.optional(),
});
export type CustomerListQuery = z.infer<typeof CustomerListQuery>;

export const CustomerBalance = z.object({
  customerId: Uuid,
  balance: MoneyString,
  creditLimit: MoneyString,
  availableCredit: MoneyString,
});
export type CustomerBalance = z.infer<typeof CustomerBalance>;

export const OrderDetail = z.object({
  id: Uuid,
  number: z.string(),
  channel: z.enum(['POS', 'WEB', 'MOBILE', 'DISTRIBUTION', 'BACKOFFICE']),
  status: z.string(),
  paymentStatus: z.string(),
  fulfillmentStatus: z.string(),
  branchId: Uuid,
  storeId: Uuid.nullable(),
  customerId: Uuid.nullable(),
  currency: z.string(),
  totals: Totals,
  version: z.number().int(),
  createdAt: IsoDateTime,
  confirmedAt: IsoDateTime.nullable(),
  lines: z.array(
    z.object({
      id: Uuid,
      lineNo: z.number().int(),
      variantId: Uuid,
      sku: z.string(),
      name: z.string(),
      quantity: QuantityString,
      unitPrice: MoneyString,
      discountAmount: MoneyString,
      taxRate: z.string(),
      lineTotal: MoneyString,
    }),
  ),
});
export type OrderDetail = z.infer<typeof OrderDetail>;
