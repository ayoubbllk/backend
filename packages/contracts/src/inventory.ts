import { z } from 'zod';
import { CursorQuery, IsoDate, IsoDateTime, MoneyString, QuantityString, SignedQuantityString, Uuid } from './common';

export const StockListQuery = CursorQuery.extend({
  locationId: Uuid.optional(),
  variantId: Uuid.optional(),
  search: z.string().trim().min(1).max(100).optional().describe('Désignation, SKU ou code produit'),
  onlyAvailable: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
});
export type StockListQuery = z.infer<typeof StockListQuery>;

export const StockLine = z.object({
  locationId: Uuid,
  locationCode: z.string(),
  locationType: z.string(),
  branchId: Uuid.nullable(),
  variantId: Uuid,
  sku: z.string(),
  name: z.string(),
  batchId: Uuid.nullable(),
  batchNumber: z.string().nullable(),
  expiryDate: IsoDate.nullable(),
  onHand: z.string(),
  reserved: z.string(),
  available: z.string(),
  avgCost: z.string(),
  stockValue: z.string(),
});
export type StockLine = z.infer<typeof StockLine>;

export const AdjustmentReason = z.enum(['DAMAGE', 'LOSS', 'FOUND', 'EXPIRY', 'CORRECTION', 'OPENING']);

export const CreateStockAdjustmentBody = z.strictObject({
  locationId: Uuid,
  reason: AdjustmentReason,
  comment: z.string().trim().min(3).max(500),
  lines: z
    .array(
      z.strictObject({
        variantId: Uuid,
        batchId: Uuid.optional(),
        qtyDelta: SignedQuantityString,
        unitCost: MoneyString.optional().describe('Coût d’une entrée (obligatoire pour un stock initial)'),
      }),
    )
    .min(1)
    .max(500),
});
export type CreateStockAdjustmentBody = z.infer<typeof CreateStockAdjustmentBody>;

export const StockAdjustment = z.object({
  id: Uuid,
  number: z.string(),
  locationId: Uuid,
  reason: z.string(),
  status: z.enum(['DRAFT', 'SUBMITTED', 'APPROVED', 'REJECTED', 'POSTED']),
  requestedBy: Uuid,
  approvedBy: Uuid.nullable(),
  createdAt: IsoDateTime,
  lines: z.array(z.object({ id: Uuid, variantId: Uuid, batchId: Uuid.nullable(), qtyDelta: z.string(), unitCost: z.string() })),
});
export type StockAdjustment = z.infer<typeof StockAdjustment>;

export const DecideAdjustmentBody = z.strictObject({
  reason: z.string().trim().min(3).max(500),
});
export type DecideAdjustmentBody = z.infer<typeof DecideAdjustmentBody>;

export const AdjustmentListQuery = z.strictObject({
  status: z.enum(['DRAFT', 'SUBMITTED', 'APPROVED', 'REJECTED', 'POSTED']).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export type AdjustmentListQuery = z.infer<typeof AdjustmentListQuery>;

/** Ajustement vu dans la file de validation : emplacement, demandeur et lignes lisibles. */
export const StockAdjustmentSummary = z.object({
  id: Uuid,
  number: z.string(),
  locationId: Uuid,
  locationCode: z.string(),
  reason: z.string(),
  status: z.enum(['DRAFT', 'SUBMITTED', 'APPROVED', 'REJECTED', 'POSTED']),
  requestedBy: Uuid,
  requestedByName: z.string(),
  createdAt: IsoDateTime,
  lines: z.array(z.object({ variantId: Uuid, sku: z.string(), name: z.string(), qtyDelta: z.string() })),
});
export type StockAdjustmentSummary = z.infer<typeof StockAdjustmentSummary>;

// ============================================================================ Lot C — stock complet

export const LocationType = z.enum(['WAREHOUSE', 'STORE', 'VEHICLE', 'TRANSIT', 'QUARANTINE', 'DAMAGED', 'SUPPLIER', 'CUSTOMER', 'ADJUSTMENT']);

/** Emplacement de stock avec son site, son agence et sa valeur au CMUP. */
export const StockLocation = z.object({
  id: Uuid,
  code: z.string(),
  type: LocationType,
  status: z.enum(['ACTIVE', 'INACTIVE', 'ARCHIVED']),
  isSellable: z.boolean(),
  branchId: Uuid.nullable(),
  branchName: z.string().nullable(),
  siteName: z.string().nullable(),
  articleCount: z.number().int(),
  stockValue: z.string(),
});
export type StockLocation = z.infer<typeof StockLocation>;

export const MovementReason = z.enum(['RECEIPT', 'SALE', 'TRANSFER', 'LOAD', 'UNLOAD', 'RETURN', 'ADJUSTMENT', 'DAMAGE', 'COUNT']);

export const MovementListQuery = CursorQuery.extend({
  locationId: Uuid.optional(),
  variantId: Uuid.optional(),
  reason: MovementReason.optional(),
  from: IsoDate.optional().describe('Jour de début inclus (défaut : 30 jours)'),
  to: IsoDate.optional().describe('Jour de fin inclus'),
});
export type MovementListQuery = z.infer<typeof MovementListQuery>;

/** Ligne du journal de stock en partie double (origine → destination). */
export const StockMovement = z.object({
  id: Uuid,
  occurredAt: IsoDateTime,
  variantId: Uuid,
  sku: z.string(),
  name: z.string(),
  batchNumber: z.string().nullable(),
  fromLocationId: Uuid,
  fromCode: z.string(),
  fromType: LocationType,
  toLocationId: Uuid,
  toCode: z.string(),
  toType: LocationType,
  quantity: z.string(),
  unitCost: z.string(),
  reason: MovementReason,
  sourceType: z.string(),
  sourceId: Uuid,
  sourceNumber: z.string().nullable(),
  createdByName: z.string(),
});
export type StockMovement = z.infer<typeof StockMovement>;

// ---------------------------------------------------------------- transferts

export const TransferStatus = z.enum(['DRAFT', 'VALIDATED', 'IN_TRANSIT', 'RECEIVED', 'CANCELLED']);

export const TransferListQuery = CursorQuery.extend({
  status: TransferStatus.optional(),
  locationId: Uuid.optional().describe('Origine ou destination'),
});
export type TransferListQuery = z.infer<typeof TransferListQuery>;

export const TransferLine = z.object({
  id: Uuid,
  variantId: Uuid,
  sku: z.string(),
  name: z.string(),
  batchId: Uuid.nullable(),
  batchNumber: z.string().nullable(),
  qtySent: z.string(),
  qtyReceived: z.string().nullable(),
  availableAtSource: z.string(),
});

export const StockTransfer = z.object({
  id: Uuid,
  number: z.string(),
  type: z.enum(['INTERNAL', 'VEHICLE_LOAD', 'VEHICLE_UNLOAD']),
  status: TransferStatus,
  fromLocationId: Uuid,
  fromCode: z.string(),
  toLocationId: Uuid,
  toCode: z.string(),
  requestedBy: Uuid,
  requestedByName: z.string(),
  validatedByName: z.string().nullable(),
  shippedAt: IsoDateTime.nullable(),
  receivedAt: IsoDateTime.nullable(),
  createdAt: IsoDateTime,
  lineCount: z.number().int(),
  lines: z.array(TransferLine),
});
export type StockTransfer = z.infer<typeof StockTransfer>;

export const TransferLineInput = z.strictObject({
  variantId: Uuid,
  batchId: Uuid.optional(),
  quantity: QuantityString,
});

export const CreateTransferBody = z
  .strictObject({
    fromLocationId: Uuid,
    toLocationId: Uuid,
    lines: z.array(TransferLineInput).min(1).max(500),
  })
  .refine((b) => b.fromLocationId !== b.toLocationId, { message: 'Origine et destination doivent différer', path: ['toLocationId'] });
export type CreateTransferBody = z.infer<typeof CreateTransferBody>;

const ZeroOrMoreQty = z.string().regex(/^\d{1,11}(\.\d{1,3})?$/, 'Quantité décimale positive ou nulle, 3 décimales au plus');

export const ReceiveTransferBody = z.strictObject({
  lines: z.array(z.strictObject({ lineId: Uuid, qtyReceived: ZeroOrMoreQty })).min(1),
  reason: z.string().trim().min(3).max(500).optional().describe('Obligatoire si une quantité reçue diffère de la quantité expédiée'),
});
export type ReceiveTransferBody = z.infer<typeof ReceiveTransferBody>;

export const ReasonBody = z.strictObject({ reason: z.string().trim().min(3).max(500) });
export type ReasonBody = z.infer<typeof ReasonBody>;

// ---------------------------------------------------------------- inventaires

export const CountStatus = z.enum(['DRAFT', 'IN_PROGRESS', 'COUNTED', 'VALIDATED', 'POSTED', 'CANCELLED']);

export const CountListQuery = CursorQuery.extend({ status: CountStatus.optional(), locationId: Uuid.optional() });
export type CountListQuery = z.infer<typeof CountListQuery>;

export const CountLine = z.object({
  id: Uuid,
  variantId: Uuid,
  sku: z.string(),
  name: z.string(),
  categoryName: z.string(),
  batchId: Uuid.nullable(),
  batchNumber: z.string().nullable(),
  expectedQty: z.string(),
  countedQty: z.string().nullable(),
  difference: z.string().nullable(),
  unitCost: z.string(),
});

export const StockCount = z.object({
  id: Uuid,
  number: z.string(),
  status: CountStatus,
  locationId: Uuid,
  locationCode: z.string(),
  countedBy: Uuid,
  countedByName: z.string(),
  validatedByName: z.string().nullable(),
  countedAt: IsoDateTime.nullable(),
  createdAt: IsoDateTime,
  lineCount: z.number().int(),
  countedLines: z.number().int(),
  differenceLines: z.number().int(),
  differenceValue: z.string().describe('Valeur des écarts au CMUP (positif = surplus)'),
  lines: z.array(CountLine),
});
export type StockCount = z.infer<typeof StockCount>;

export const CreateCountBody = z.strictObject({
  locationId: Uuid,
  categoryId: Uuid.optional().describe('Inventaire tournant : une seule catégorie'),
  includeZero: z.boolean().default(false).describe('Inclure les articles actifs sans stock dans cet emplacement'),
});
export type CreateCountBody = z.infer<typeof CreateCountBody>;

export const RecordCountBody = z.strictObject({
  lines: z
    .array(z.strictObject({ lineId: Uuid, countedQty: ZeroOrMoreQty.nullable() }))
    .min(1)
    .max(1000),
});
export type RecordCountBody = z.infer<typeof RecordCountBody>;

export const AddCountLineBody = z.strictObject({ variantId: Uuid, batchId: Uuid.optional(), countedQty: ZeroOrMoreQty });
export type AddCountLineBody = z.infer<typeof AddCountLineBody>;

// ---------------------------------------------------------------- lots et réservations

export const BatchListQuery = CursorQuery.extend({
  variantId: Uuid.optional(),
  search: z.string().trim().min(1).max(100).optional(),
  expiringWithinDays: z.coerce.number().int().min(0).max(3650).optional(),
  onlyInStock: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
});
export type BatchListQuery = z.infer<typeof BatchListQuery>;

export const Batch = z.object({
  id: Uuid,
  variantId: Uuid,
  sku: z.string(),
  name: z.string(),
  batchNumber: z.string(),
  expiryDate: IsoDate.nullable(),
  daysToExpiry: z.number().int().nullable(),
  onHand: z.string(),
  locations: z.array(z.object({ locationId: Uuid, locationCode: z.string(), onHand: z.string() })),
  createdAt: IsoDateTime,
});
export type Batch = z.infer<typeof Batch>;

export const CreateBatchBody = z.strictObject({
  variantId: Uuid,
  batchNumber: z.string().trim().min(1).max(60),
  expiryDate: IsoDate.optional(),
});
export type CreateBatchBody = z.infer<typeof CreateBatchBody>;

export const ReservationListQuery = CursorQuery.extend({
  status: z.enum(['ACTIVE', 'CONSUMED', 'RELEASED', 'EXPIRED']).optional(),
  locationId: Uuid.optional(),
});
export type ReservationListQuery = z.infer<typeof ReservationListQuery>;

export const Reservation = z.object({
  id: Uuid,
  status: z.enum(['ACTIVE', 'CONSUMED', 'RELEASED', 'EXPIRED']),
  variantId: Uuid,
  sku: z.string(),
  name: z.string(),
  batchNumber: z.string().nullable(),
  locationId: Uuid,
  locationCode: z.string(),
  quantity: z.string(),
  orderId: Uuid.nullable(),
  orderNumber: z.string().nullable(),
  customerName: z.string().nullable(),
  expiresAt: IsoDateTime.nullable(),
  createdAt: IsoDateTime,
});
export type Reservation = z.infer<typeof Reservation>;
