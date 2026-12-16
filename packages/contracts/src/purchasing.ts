import { z } from 'zod';
import { CursorQuery, IsoDate, IsoDateTime, MoneyString, QuantityString, Uuid } from './common';

/** Lot D — achats : fournisseurs, commandes, réceptions avec frais d'approche, factures, paiements. */

const Reason = z.string().trim().min(3).max(500);
const UnitPrice = z.string().regex(/^\d{1,10}(\.\d{1,4})?$/, 'Prix décimal positif, 4 décimales au plus');

// ---------------------------------------------------------------- fournisseurs

export const SupplierStatus = z.enum(['ACTIVE', 'BLOCKED', 'ARCHIVED']);

export const SupplierListQuery = CursorQuery.extend({
  search: z.string().trim().min(1).max(100).optional(),
  status: SupplierStatus.optional(),
});
export type SupplierListQuery = z.infer<typeof SupplierListQuery>;

export const Supplier = z.object({
  id: Uuid,
  code: z.string(),
  name: z.string(),
  nif: z.string().nullable(),
  nis: z.string().nullable(),
  rc: z.string().nullable(),
  country: z.string(),
  currencyCode: z.string(),
  paymentTermsDays: z.number().int(),
  status: SupplierStatus,
  openOrders: z.number().int(),
  balanceDue: z.string().describe('Factures validées non réglées'),
  overdue: z.string(),
  createdAt: IsoDateTime,
});
export type Supplier = z.infer<typeof Supplier>;

const SupplierFields = {
  name: z.string().trim().min(2).max(200),
  nif: z.string().trim().regex(/^\d{15}$/, 'NIF : 15 chiffres').nullable().optional(),
  nis: z.string().trim().regex(/^\d{15}$/, 'NIS : 15 chiffres').nullable().optional(),
  rc: z.string().trim().min(4).max(30).nullable().optional(),
  country: z.string().regex(/^[A-Z]{2}$/).optional(),
  currencyCode: z.string().regex(/^[A-Z]{3}$/).optional(),
  paymentTermsDays: z.number().int().min(0).max(365).optional(),
};

export const CreateSupplierBody = z.strictObject({ code: z.string().regex(/^[A-Z0-9_-]{2,20}$/), ...SupplierFields });
export type CreateSupplierBody = z.infer<typeof CreateSupplierBody>;

export const UpdateSupplierBody = z.strictObject({ ...SupplierFields, name: SupplierFields.name.optional(), status: SupplierStatus.optional() });
export type UpdateSupplierBody = z.infer<typeof UpdateSupplierBody>;

// ---------------------------------------------------------------- commandes

export const PoStatus = z.enum(['DRAFT', 'SUBMITTED', 'APPROVED', 'REJECTED', 'SENT', 'PARTIALLY_RECEIVED', 'RECEIVED', 'CLOSED', 'CANCELLED']);

export const PoListQuery = CursorQuery.extend({
  status: PoStatus.optional(),
  supplierId: Uuid.optional(),
  search: z.string().trim().min(1).max(60).optional(),
});
export type PoListQuery = z.infer<typeof PoListQuery>;

export const PoLine = z.object({
  id: Uuid,
  variantId: Uuid,
  sku: z.string(),
  name: z.string(),
  productUnitId: Uuid,
  unitCode: z.string(),
  factor: z.string(),
  tracking: z.string(),
  quantity: z.string(),
  qtyReceived: z.string(),
  unitPrice: z.string(),
  taxRate: z.string(),
  lineTotal: z.string(),
});

export const PurchaseOrder = z.object({
  id: Uuid,
  number: z.string(),
  status: PoStatus,
  branchId: Uuid,
  branchName: z.string(),
  supplierId: Uuid,
  supplierName: z.string(),
  currencyCode: z.string(),
  exchangeRate: z.string(),
  expectedDate: IsoDate.nullable(),
  subtotal: z.string(),
  taxTotal: z.string(),
  grandTotal: z.string(),
  createdBy: Uuid.nullable(),
  createdByName: z.string(),
  approvedByName: z.string().nullable(),
  createdAt: IsoDateTime,
  version: z.number().int(),
  lineCount: z.number().int(),
  receivedPercent: z.number(),
  lines: z.array(PoLine),
});
export type PurchaseOrder = z.infer<typeof PurchaseOrder>;

export const PoLineInput = z.strictObject({
  variantId: Uuid,
  productUnitId: Uuid,
  quantity: QuantityString,
  unitPrice: UnitPrice,
});

export const CreatePoBody = z.strictObject({
  supplierId: Uuid,
  branchId: Uuid,
  currencyCode: z.string().regex(/^[A-Z]{3}$/).default('DZD'),
  exchangeRate: z.string().regex(/^\d{1,8}(\.\d{1,6})?$/).default('1'),
  expectedDate: IsoDate.optional(),
  lines: z.array(PoLineInput).min(1).max(500),
});
export type CreatePoBody = z.infer<typeof CreatePoBody>;

export const UpdatePoBody = z.strictObject({
  expectedDate: IsoDate.nullable().optional(),
  exchangeRate: z.string().regex(/^\d{1,8}(\.\d{1,6})?$/).optional(),
  lines: z.array(PoLineInput).min(1).max(500).optional(),
});
export type UpdatePoBody = z.infer<typeof UpdatePoBody>;

export const PoAction = z.enum(['submit', 'approve', 'reject', 'redraft', 'send', 'cancel', 'close']);
export const PoActionBody = z.strictObject({ reason: Reason.optional() });
export type PoActionBody = z.infer<typeof PoActionBody>;

// ---------------------------------------------------------------- réceptions

export const ReceiptStatus = z.enum(['DRAFT', 'VALIDATED', 'CANCELLED']);
export const LandedCostType = z.enum(['CUSTOMS', 'FREIGHT', 'TRANSIT', 'INSURANCE', 'OTHER']);
export const AllocationMethod = z.enum(['VALUE', 'QTY', 'WEIGHT']);

export const ReceiptLine = z.object({
  id: Uuid,
  poLineId: Uuid.nullable(),
  variantId: Uuid,
  sku: z.string(),
  name: z.string(),
  batchId: Uuid.nullable(),
  batchNumber: z.string().nullable(),
  expiryDate: IsoDate.nullable(),
  quantityBase: z.string(),
  unitCostBase: z.string(),
  landedCostAlloc: z.string(),
  totalUnitCost: z.string(),
  lineValue: z.string(),
});

export const LandedCost = z.object({
  id: Uuid,
  type: LandedCostType,
  amount: z.string(),
  allocationMethod: AllocationMethod,
  supplierId: Uuid.nullable(),
  supplierName: z.string().nullable(),
});

export const GoodsReceipt = z.object({
  id: Uuid,
  number: z.string(),
  status: ReceiptStatus,
  purchaseOrderId: Uuid.nullable(),
  purchaseOrderNumber: z.string().nullable(),
  supplierId: Uuid,
  supplierName: z.string(),
  locationId: Uuid,
  locationCode: z.string(),
  receivedAt: IsoDateTime,
  createdByName: z.string(),
  validatedByName: z.string().nullable(),
  goodsValue: z.string(),
  landedTotal: z.string(),
  invoiced: z.boolean(),
  lines: z.array(ReceiptLine),
  landedCosts: z.array(LandedCost),
});
export type GoodsReceipt = z.infer<typeof GoodsReceipt>;

export const ReceiptListQuery = CursorQuery.extend({
  status: ReceiptStatus.optional(),
  supplierId: Uuid.optional(),
  purchaseOrderId: Uuid.optional(),
  notInvoiced: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
});
export type ReceiptListQuery = z.infer<typeof ReceiptListQuery>;

export const CreateReceiptBody = z.strictObject({
  purchaseOrderId: Uuid,
  locationId: Uuid,
  lines: z
    .array(
      z.strictObject({
        poLineId: Uuid,
        quantity: QuantityString.describe('Dans l’unité de la ligne de commande'),
        batchNumber: z.string().trim().min(1).max(60).optional(),
        expiryDate: IsoDate.optional(),
      }),
    )
    .min(1)
    .max(500),
});
export type CreateReceiptBody = z.infer<typeof CreateReceiptBody>;

export const AddLandedCostBody = z.strictObject({
  type: LandedCostType,
  amount: MoneyString,
  allocationMethod: AllocationMethod.default('VALUE'),
  supplierId: Uuid.optional().describe('Transitaire, transporteur…'),
});
export type AddLandedCostBody = z.infer<typeof AddLandedCostBody>;

export const LandedCostParam = z.strictObject({ id: Uuid, childId: Uuid });

// ---------------------------------------------------------------- factures fournisseurs

export const SupplierInvoiceStatus = z.enum(['RECEIVED', 'VALIDATED', 'PARTIALLY_PAID', 'PAID', 'DISPUTED', 'CANCELLED']);

export const SupplierInvoiceListQuery = CursorQuery.extend({
  status: SupplierInvoiceStatus.optional(),
  supplierId: Uuid.optional(),
  dueOnly: z.enum(['true', 'false']).transform((v) => v === 'true').optional().describe('Validées non soldées'),
});
export type SupplierInvoiceListQuery = z.infer<typeof SupplierInvoiceListQuery>;

export const SupplierInvoice = z.object({
  id: Uuid,
  number: z.string(),
  supplierId: Uuid,
  supplierName: z.string(),
  invoiceDate: IsoDate,
  dueDate: IsoDate.nullable(),
  total: z.string(),
  paid: z.string(),
  remaining: z.string(),
  status: SupplierInvoiceStatus,
  receipts: z.array(z.object({ id: Uuid, number: z.string(), value: z.string() })),
  receiptsValue: z.string().describe('Valeur des réceptions rapprochées (marchandises + frais d’approche du fournisseur, TTC)'),
  matchGap: z.string().describe('Total facture − valeur rapprochée'),
  createdAt: IsoDateTime,
});
export type SupplierInvoice = z.infer<typeof SupplierInvoice>;

export const CreateSupplierInvoiceBody = z.strictObject({
  supplierId: Uuid,
  number: z.string().trim().min(1).max(40),
  invoiceDate: IsoDate,
  dueDate: IsoDate.optional(),
  total: MoneyString,
  receiptIds: z.array(Uuid).max(100).default([]),
});
export type CreateSupplierInvoiceBody = z.infer<typeof CreateSupplierInvoiceBody>;

export const ValidateInvoiceBody = z.strictObject({ reason: Reason.optional().describe('Obligatoire si la facture ne correspond pas aux réceptions') });
export type ValidateInvoiceBody = z.infer<typeof ValidateInvoiceBody>;

// ---------------------------------------------------------------- paiements fournisseurs

export const SupplierPaymentStatus = z.enum(['PENDING', 'CONFIRMED', 'CANCELLED']);

export const SupplierPayment = z.object({
  id: Uuid,
  number: z.string(),
  supplierId: Uuid,
  supplierName: z.string(),
  method: z.string(),
  amount: z.string(),
  status: z.string(),
  cashAccountId: Uuid,
  cashAccountName: z.string(),
  reference: z.string().nullable(),
  createdBy: Uuid.nullable(),
  createdByName: z.string(),
  createdAt: IsoDateTime,
  allocations: z.array(z.object({ invoiceId: Uuid, invoiceNumber: z.string(), amount: z.string() })),
});
export type SupplierPayment = z.infer<typeof SupplierPayment>;

export const SupplierPaymentListQuery = CursorQuery.extend({ status: SupplierPaymentStatus.optional(), supplierId: Uuid.optional() });
export type SupplierPaymentListQuery = z.infer<typeof SupplierPaymentListQuery>;

export const CreateSupplierPaymentBody = z.strictObject({
  supplierId: Uuid,
  cashAccountId: Uuid,
  method: z.enum(['CASH', 'CHEQUE', 'TRANSFER', 'OTHER']),
  reference: z.string().trim().min(1).max(60).optional(),
  allocations: z.array(z.strictObject({ invoiceId: Uuid, amount: MoneyString })).min(1).max(50),
});
export type CreateSupplierPaymentBody = z.infer<typeof CreateSupplierPaymentBody>;

export const DecidePaymentBody = z.strictObject({ approve: z.boolean(), reason: Reason });
export type DecidePaymentBody = z.infer<typeof DecidePaymentBody>;
