import { z } from 'zod';
import { MoneyString, Uuid } from './common';

/** Transfert entre comptes de trésorerie (tiroir → coffre, coffre → banque) : action sensible. */
export const CashTransferBody = z
  .strictObject({
    fromAccountId: Uuid,
    toAccountId: Uuid,
    amount: MoneyString,
    reason: z.string().trim().min(3).max(500),
  })
  .refine((b) => b.fromAccountId !== b.toAccountId, { message: 'Comptes identiques', path: ['toAccountId'] });
export type CashTransferBody = z.infer<typeof CashTransferBody>;

export const CashTransferResult = z.object({
  transferGroupId: Uuid,
  fromBalance: MoneyString,
  toBalance: MoneyString,
});
export type CashTransferResult = z.infer<typeof CashTransferResult>;

export const CashAccountBalance = z.object({
  cashAccountId: Uuid,
  type: z.enum(['POS_DRAWER', 'DISTRIBUTOR_WALLET', 'SAFE', 'BANK']),
  name: z.string(),
  branchId: Uuid.nullable(),
  balance: MoneyString,
});
export type CashAccountBalance = z.infer<typeof CashAccountBalance>;
