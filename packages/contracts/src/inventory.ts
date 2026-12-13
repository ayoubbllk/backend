import { z } from 'zod';
import { CursorQuery, IsoDateTime, MoneyString, SignedQuantityString, Uuid } from './common';

export const StockListQuery = CursorQuery.extend({
  locationId: Uuid.optional(),
  variantId: Uuid.optional(),
  onlyAvailable: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
});
export type StockListQuery = z.infer<typeof StockListQuery>;

export const StockLine = z.object({
  locationId: Uuid,
  locationCode: z.string(),
  locationType: z.string(),
  branchId: Uuid.nullable(),
  variantId: Uuid,
  batchId: Uuid.nullable(),
  onHand: z.string(),
  reserved: z.string(),
  available: z.string(),
  avgCost: z.string(),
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
