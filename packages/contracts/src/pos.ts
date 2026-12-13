import { z } from 'zod';
import { IsoDateTime, MoneyString, QuantityString, Totals, Uuid } from './common';

export const OpenPosSessionBody = z.strictObject({
  terminalId: Uuid,
  openingFloat: MoneyString,
});
export type OpenPosSessionBody = z.infer<typeof OpenPosSessionBody>;

export const PosSessionResponse = z.object({
  id: Uuid,
  terminalId: Uuid,
  status: z.enum(['OPEN', 'CLOSING', 'CLOSED', 'APPROVED']),
  openedAt: IsoDateTime,
  openedBy: Uuid,
  openingFloat: MoneyString,
});
export type PosSessionResponse = z.infer<typeof PosSessionResponse>;

export const CurrentSessionQuery = z.strictObject({ terminalId: Uuid });

export const PosPaymentMethod = z.enum(['CASH', 'CIB_EDAHABIA', 'QR_CODE', 'CHEQUE', 'TRANSFER']);
export type PosPaymentMethod = z.infer<typeof PosPaymentMethod>;

export const PosSaleLine = z.strictObject({
  variantId: Uuid,
  productUnitId: Uuid,
  quantity: QuantityString,
  /** Prix affiché par la caisse : un écart avec le prix calculé renvoie PRICE_CHANGED. */
  expectedUnitPrice: MoneyString.optional(),
  discountAmount: MoneyString.optional(),
});
export type PosSaleLine = z.infer<typeof PosSaleLine>;

export const PosPayment = z
  .strictObject({
    method: PosPaymentMethod,
    amount: MoneyString.describe('Montant affecté à la vente'),
    tendered: MoneyString.optional().describe('Espèces remises par le client (rendu de monnaie)'),
    authCode: z.string().max(32).optional(),
    cardLast4: z.string().regex(/^\d{4}$/).optional(),
    reference: z.string().max(64).optional(),
  })
  .refine((p) => p.method === 'CASH' || p.tendered === undefined, { message: 'tendered est réservé aux espèces', path: ['tendered'] })
  .refine((p) => p.method !== 'CIB_EDAHABIA' || p.authCode !== undefined, { message: "Numéro d'autorisation TPE requis", path: ['authCode'] });
export type PosPayment = z.infer<typeof PosPayment>;

/** Confirmation renforcée : PIN personnel d'un responsable saisi sur le poste. */
export const ManagerApproval = z.strictObject({
  userId: Uuid,
  pin: z.string().regex(/^\d{4,8}$/),
});
export type ManagerApproval = z.infer<typeof ManagerApproval>;

export const ConfirmPosSaleBody = z.strictObject({
  terminalId: Uuid,
  customerId: Uuid.optional(),
  lines: z.array(PosSaleLine).min(1).max(200),
  payments: z.array(PosPayment).max(10),
  issueInvoice: z.boolean().default(false),
  /** Requise si une remise dépasse le plafond du caissier. */
  approval: ManagerApproval.optional(),
});
export type ConfirmPosSaleBody = z.infer<typeof ConfirmPosSaleBody>;

export const PosSaleResult = z.object({
  orderId: Uuid,
  orderNumber: z.string(),
  ticketNumber: z.string(),
  sessionId: Uuid,
  paymentStatus: z.enum(['UNPAID', 'PARTIALLY_PAID', 'PAID']),
  totals: Totals,
  paid: MoneyString,
  change: MoneyString,
  invoice: z.object({ id: Uuid, number: z.string() }).nullable(),
  lines: z.array(
    z.object({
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
  createdAt: IsoDateTime,
});
export type PosSaleResult = z.infer<typeof PosSaleResult>;

export const ClosePosSessionBody = z.strictObject({
  denominations: z
    .array(z.strictObject({ denomination: MoneyString, count: z.number().int().min(0).max(100000) }))
    .max(30)
    .refine((list) => new Set(list.map((d) => d.denomination)).size === list.length, 'Coupure en double'),
});
export type ClosePosSessionBody = z.infer<typeof ClosePosSessionBody>;

/** Comptage à l'aveugle : le caissier ne voit jamais le montant attendu. */
export const ClosePosSessionResponse = z.object({
  id: Uuid,
  status: z.literal('CLOSED'),
  countedCash: MoneyString,
  closedAt: IsoDateTime,
});
export type ClosePosSessionResponse = z.infer<typeof ClosePosSessionResponse>;

export const ApprovePosSessionBody = z.strictObject({
  safeAccountId: Uuid.optional().describe('Coffre qui reçoit les espèces comptées'),
  reason: z.string().trim().min(3).max(500).optional(),
});
export type ApprovePosSessionBody = z.infer<typeof ApprovePosSessionBody>;

export const ApprovePosSessionResponse = z.object({
  id: Uuid,
  status: z.literal('APPROVED'),
  expectedCash: MoneyString,
  countedCash: MoneyString,
  difference: MoneyString,
  transferGroupId: Uuid.nullable(),
});
export type ApprovePosSessionResponse = z.infer<typeof ApprovePosSessionResponse>;
