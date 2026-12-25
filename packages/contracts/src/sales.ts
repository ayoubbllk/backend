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
  withoutArtisan: z.enum(['true']).optional().describe('true : seulement les clients sans profil artisan (inscription d’un artisan)'),
});
export type CustomerListQuery = z.infer<typeof CustomerListQuery>;

export const CustomerBalance = z.object({
  customerId: Uuid,
  balance: z.string().regex(/^-?\d{1,12}(\.\d{1,2})?$/).describe('Signé : négatif quand la société doit au client (avoir non remboursé)'),
  creditLimit: MoneyString,
  availableCredit: z.string().regex(/^-?\d{1,12}(\.\d{1,2})?$/),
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

export const OrderChannel = z.enum(['POS', 'WEB', 'MOBILE', 'DISTRIBUTION', 'BACKOFFICE']);
export const OrderStatus = z.enum([
  'DRAFT', 'PENDING', 'CONFIRMED', 'PREPARING', 'READY', 'OUT_FOR_DELIVERY',
  'DELIVERED', 'COMPLETED', 'CANCELLED', 'PARTIALLY_RETURNED', 'RETURNED',
]);

export const OrderListQuery = CursorQuery.extend({
  status: OrderStatus.optional(),
  channel: OrderChannel.optional(),
  customerId: Uuid.optional(),
  search: z.string().trim().min(2).max(100).optional(),
});
export type OrderListQuery = z.infer<typeof OrderListQuery>;

/** Ligne de la liste des commandes (tous canaux) : lecture directe, sans les lignes. */
export const OrderSummary = z.object({
  id: Uuid,
  number: z.string(),
  channel: OrderChannel,
  status: OrderStatus,
  paymentStatus: z.string(),
  customerId: Uuid.nullable(),
  customerName: z.string().nullable(),
  storeName: z.string().nullable(),
  branchName: z.string(),
  grandTotal: MoneyString,
  createdAt: IsoDateTime,
});
export type OrderSummary = z.infer<typeof OrderSummary>;

export const DashboardQuery = z.strictObject({
  period: z.enum(['today', '7d', '30d']).default('today'),
});
export type DashboardQuery = z.infer<typeof DashboardQuery>;

/** Indicateurs du tableau de bord, calculés sur la période et le périmètre « sales.read ». */
export const DashboardSummary = z.object({
  period: z.enum(['today', '7d', '30d']),
  from: IsoDateTime,
  to: IsoDateTime,
  revenue: MoneyString,
  orderCount: z.number().int(),
  averageBasket: MoneyString,
  collected: MoneyString,
  previousRevenue: MoneyString,
  byChannel: z.array(z.object({ channel: OrderChannel, revenue: MoneyString, orderCount: z.number().int() })),
  byHour: z.array(z.object({ hour: z.number().int(), revenue: MoneyString })),
  statusCounts: z.record(z.string(), z.number().int()),
});
export type DashboardSummary = z.infer<typeof DashboardSummary>;

// ============================================================================ Lot E — ventes et facturation

const Reason = z.string().trim().min(3).max(500);
const SignedMoney = z.string().regex(/^-?\d{1,12}(\.\d{1,2})?$/);

// ---------------------------------------------------------------- commandes back-office

export const BoLineInput = z.strictObject({
  variantId: Uuid,
  productUnitId: Uuid,
  quantity: QuantityString,
  discountAmount: MoneyString.optional().describe('Remise manuelle sur la ligne (permission sales.discount)'),
});

export const CreateBoOrderBody = z.strictObject({
  customerId: Uuid,
  branchId: Uuid,
  fulfillLocationId: Uuid.describe('Magasin ou dépôt qui livre'),
  addressId: Uuid.optional().describe('Adresse de livraison du client'),
  lines: z.array(BoLineInput).min(1).max(200),
});
export type CreateBoOrderBody = z.infer<typeof CreateBoOrderBody>;

export const UpdateBoOrderBody = z.strictObject({
  fulfillLocationId: Uuid.optional(),
  addressId: Uuid.nullable().optional(),
  lines: z.array(BoLineInput).min(1).max(200).optional(),
});
export type UpdateBoOrderBody = z.infer<typeof UpdateBoOrderBody>;

export const OrderAction = z.enum(['confirm', 'prepare', 'ready', 'deliver', 'cancel', 'invoice']);
export const OrderActionBody = z.strictObject({ reason: Reason.optional() });
export type OrderActionBody = z.infer<typeof OrderActionBody>;

export const OrderFull = z.object({
  id: Uuid,
  number: z.string(),
  channel: OrderChannel,
  status: OrderStatus,
  paymentStatus: z.string(),
  fulfillmentStatus: z.string(),
  branchId: Uuid,
  branchName: z.string(),
  storeId: Uuid.nullable(),
  storeName: z.string().nullable(),
  customerId: Uuid.nullable(),
  customerName: z.string().nullable(),
  priceListName: z.string(),
  pricesIncludeTax: z.boolean(),
  fulfillLocationId: Uuid.nullable(),
  fulfillLocationCode: z.string().nullable(),
  shipping: z.record(z.string(), z.unknown()).nullable(),
  totals: Totals,
  paid: MoneyString,
  credited: MoneyString,
  version: z.number().int(),
  createdAt: IsoDateTime,
  confirmedAt: IsoDateTime.nullable(),
  createdByName: z.string(),
  lines: z.array(
    z.object({
      id: Uuid,
      lineNo: z.number().int(),
      variantId: Uuid,
      productUnitId: Uuid,
      sku: z.string(),
      name: z.string(),
      unitCode: z.string(),
      quantity: z.string(),
      quantityBase: z.string(),
      unitPrice: MoneyString,
      discountAmount: MoneyString,
      taxRate: z.string(),
      lineTotal: MoneyString,
      unitCost: z.string(),
      reserved: z.string(),
      returned: z.string(),
    }),
  ),
  invoices: z.array(z.object({ id: Uuid, number: z.string().nullable(), type: z.enum(['INVOICE', 'CREDIT_NOTE']), grandTotal: MoneyString, issueDate: z.string(), status: z.string() })),
  payments: z.array(z.object({ id: Uuid, number: z.string(), direction: z.enum(['IN', 'OUT']), method: z.string(), amount: MoneyString, status: z.string(), createdAt: IsoDateTime })),
  returns: z.array(z.object({ id: Uuid, number: z.string(), status: z.string(), createdAt: IsoDateTime })),
  history: z.array(z.object({ from: z.string().nullable(), to: z.string(), at: IsoDateTime, by: z.string(), reason: z.string().nullable() })),
});
export type OrderFull = z.infer<typeof OrderFull>;

// ---------------------------------------------------------------- factures et avoirs

export const InvoiceType = z.enum(['INVOICE', 'CREDIT_NOTE']);

export const InvoiceListQuery = CursorQuery.extend({
  type: InvoiceType.optional(),
  customerId: Uuid.optional(),
  unpaid: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
  search: z.string().trim().min(1).max(60).optional(),
});
export type InvoiceListQuery = z.infer<typeof InvoiceListQuery>;

export const InvoiceSummary = z.object({
  id: Uuid,
  number: z.string().nullable(),
  type: InvoiceType,
  status: z.string(),
  issueDate: z.string(),
  dueDate: z.string().nullable(),
  orderId: Uuid.nullable(),
  orderNumber: z.string().nullable(),
  customerId: Uuid.nullable(),
  customerName: z.string().nullable(),
  originalInvoiceNumber: z.string().nullable(),
  subtotal: MoneyString,
  taxTotal: MoneyString,
  stampDuty: MoneyString,
  grandTotal: MoneyString,
  paid: MoneyString,
  credited: MoneyString,
  remaining: SignedMoney,
});
export type InvoiceSummary = z.infer<typeof InvoiceSummary>;

export const InvoiceDetail = InvoiceSummary.extend({
  series: z.string().nullable(),
  chainHash: z.string().nullable(),
  customerSnapshot: z.record(z.string(), z.unknown()),
  lines: z.array(z.object({ id: Uuid, orderLineId: Uuid.nullable(), description: z.string(), quantity: z.string(), unitPrice: MoneyString, taxRate: z.string(), lineTotal: MoneyString, credited: z.string() })),
  creditNotes: z.array(z.object({ id: Uuid, number: z.string().nullable(), grandTotal: MoneyString, issueDate: z.string() })),
  payments: z.array(z.object({ id: Uuid, number: z.string(), method: z.string(), amount: MoneyString, createdAt: IsoDateTime })),
});
export type InvoiceDetail = z.infer<typeof InvoiceDetail>;

export const CreditNoteBody = z.strictObject({
  lines: z.array(z.strictObject({ invoiceLineId: Uuid, quantity: QuantityString })).min(1).max(200),
  reason: Reason,
});
export type CreditNoteBody = z.infer<typeof CreditNoteBody>;

// ---------------------------------------------------------------- encaissements clients

export const CustomerPaymentBody = z.strictObject({
  customerId: Uuid,
  cashAccountId: Uuid,
  method: z.enum(['CASH', 'CHEQUE', 'TRANSFER', 'CIB_EDAHABIA', 'OTHER']),
  reference: z.string().trim().min(1).max(60).optional(),
  allocations: z.array(z.strictObject({ invoiceId: Uuid, amount: MoneyString })).min(1).max(50),
});
export type CustomerPaymentBody = z.infer<typeof CustomerPaymentBody>;

export const CustomerPayment = z.object({
  id: Uuid,
  number: z.string(),
  customerId: Uuid,
  customerName: z.string(),
  method: z.string(),
  amount: MoneyString,
  cashAccountName: z.string(),
  reference: z.string().nullable(),
  createdAt: IsoDateTime,
  createdByName: z.string(),
  allocations: z.array(z.object({ invoiceId: Uuid.nullable(), invoiceNumber: z.string().nullable(), orderNumber: z.string().nullable(), amount: MoneyString })),
});
export type CustomerPayment = z.infer<typeof CustomerPayment>;

export const CustomerPaymentListQuery = CursorQuery.extend({ customerId: Uuid.optional() });
export type CustomerPaymentListQuery = z.infer<typeof CustomerPaymentListQuery>;

// ---------------------------------------------------------------- relevé client

export const StatementQuery = z.strictObject({
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
});
export type StatementQuery = z.infer<typeof StatementQuery>;

export const Statement = z.object({
  customerId: Uuid,
  customerName: z.string(),
  from: z.string(),
  to: z.string(),
  openingBalance: SignedMoney,
  closingBalance: SignedMoney,
  entries: z.array(z.object({ id: Uuid, at: IsoDateTime, type: z.string(), reference: z.string().nullable(), debit: MoneyString, credit: MoneyString, balance: SignedMoney, dueDate: z.string().nullable() })),
  aging: z.object({ notDue: MoneyString, d30: MoneyString, d60: MoneyString, d90: MoneyString, over90: MoneyString }),
});
export type Statement = z.infer<typeof Statement>;

export const CustomerAddress = z.object({
  id: Uuid,
  label: z.string().nullable(),
  wilayaCode: z.number().int(),
  commune: z.string(),
  addressLine: z.string(),
  phone: z.string().nullable(),
  isDefault: z.boolean(),
  /** Point GPS de l'adresse (choisi sur la carte de l'ERP), pour l'itinéraire du distributeur. */
  location: z.object({ lat: z.number(), lng: z.number() }).nullable().optional(),
});
export type CustomerAddress = z.infer<typeof CustomerAddress>;

export const CreateAddressBody = z.strictObject({
  label: z.string().trim().min(1).max(60).optional(),
  wilayaCode: z.number().int().min(1).max(58),
  commune: z.string().trim().min(2).max(100),
  addressLine: z.string().trim().min(3).max(300),
  phone: z.string().regex(/^\+\d{8,15}$/).optional(),
  isDefault: z.boolean().default(false),
  /** Point GPS facultatif (carte de l'ERP). */
  location: z.strictObject({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }).optional(),
});
export type CreateAddressBody = z.infer<typeof CreateAddressBody>;
export const AddressParam = z.strictObject({ id: Uuid, childId: Uuid });

// ---------------------------------------------------------------- retours et remboursements

export const ReturnStatus = z.enum(['REQUESTED', 'APPROVED', 'RECEIVED', 'INSPECTED', 'ACCEPTED', 'REJECTED', 'REFUNDED']);
export const ReturnCondition = z.enum(['UNKNOWN', 'NEW', 'OPENED', 'DAMAGED', 'DEFECTIVE', 'EXPIRED']);
export const ReturnDecision = z.enum(['RESTOCK', 'DAMAGED', 'SUPPLIER_RETURN']);

export const CreateReturnBody = z.strictObject({
  orderId: Uuid,
  reason: Reason,
  lines: z.array(z.strictObject({ orderLineId: Uuid, quantity: QuantityString })).min(1).max(200),
});
export type CreateReturnBody = z.infer<typeof CreateReturnBody>;

export const InspectReturnBody = z.strictObject({
  lines: z.array(z.strictObject({ lineId: Uuid, condition: ReturnCondition, decision: ReturnDecision })).min(1),
});
export type InspectReturnBody = z.infer<typeof InspectReturnBody>;

export const ReturnAction = z.enum(['approve', 'receive', 'accept', 'reject']);

export const SalesReturn = z.object({
  id: Uuid,
  number: z.string(),
  status: ReturnStatus,
  orderId: Uuid,
  orderNumber: z.string(),
  customerId: Uuid.nullable(),
  customerName: z.string().nullable(),
  locationCode: z.string(),
  createdAt: IsoDateTime,
  createdByName: z.string(),
  creditNoteId: Uuid.nullable(),
  creditNoteNumber: z.string().nullable(),
  creditAmount: MoneyString,
  refundableAmount: MoneyString,
  lines: z.array(z.object({ id: Uuid, orderLineId: Uuid, sku: z.string(), name: z.string(), quantity: z.string(), unitPrice: MoneyString, condition: ReturnCondition, decision: ReturnDecision.nullable() })),
  refunds: z.array(z.object({ id: Uuid, amount: MoneyString, status: z.string(), requestedByName: z.string(), approvedByName: z.string().nullable() })),
});
export type SalesReturn = z.infer<typeof SalesReturn>;

export const ReturnListQuery = CursorQuery.extend({ status: ReturnStatus.optional(), orderId: Uuid.optional() });
export type ReturnListQuery = z.infer<typeof ReturnListQuery>;

export const RefundStatus = z.enum(['REQUESTED', 'APPROVED', 'REJECTED', 'PAID', 'CANCELLED']);
export const Refund = z.object({
  id: Uuid,
  status: RefundStatus,
  amount: MoneyString,
  reason: z.string(),
  returnId: Uuid.nullable(),
  returnNumber: z.string().nullable(),
  creditNoteNumber: z.string().nullable(),
  orderNumber: z.string().nullable(),
  customerName: z.string().nullable(),
  requestedBy: Uuid,
  requestedByName: z.string(),
  approvedByName: z.string().nullable(),
  createdAt: IsoDateTime,
});
export type Refund = z.infer<typeof Refund>;
export const RefundListQuery = CursorQuery.extend({ status: RefundStatus.optional() });
export type RefundListQuery = z.infer<typeof RefundListQuery>;

export const RequestRefundBody = z.strictObject({ returnId: Uuid, amount: MoneyString, reason: Reason });
export type RequestRefundBody = z.infer<typeof RequestRefundBody>;
export const DecideRefundBody = z.strictObject({ approve: z.boolean(), reason: Reason });
export type DecideRefundBody = z.infer<typeof DecideRefundBody>;
export const PayRefundBody = z.strictObject({ cashAccountId: Uuid, method: z.enum(['CASH', 'CHEQUE', 'TRANSFER', 'OTHER']), reference: z.string().trim().min(1).max(60).optional() });
export type PayRefundBody = z.infer<typeof PayRefundBody>;

export const RequestOverrideBody = z.strictObject({ requestedPrice: MoneyString, reason: z.string().trim().min(3).max(500) });
export type RequestOverrideBody = z.infer<typeof RequestOverrideBody>;
export const OrderLineParam = z.strictObject({ id: Uuid, childId: Uuid });
