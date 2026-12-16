import { z } from 'zod';
import { CursorQuery, IsoDate, IsoDateTime, MoneyString, Uuid } from './common';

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
  balance: z.string().regex(/^-?\d{1,12}(\.\d{1,2})?$/).describe('Solde signé : une banque peut être à découvert'),
});
export type CashAccountBalance = z.infer<typeof CashAccountBalance>;

// ============================================================================ Lot F — finance

const Reason = z.string().trim().min(3).max(500);
const Signed = z.string().regex(/^-?\d{1,12}(\.\d{1,2})?$/);
export const AccountType = z.enum(['POS_DRAWER', 'DISTRIBUTOR_WALLET', 'SAFE', 'BANK']);

/** Compte de trésorerie avec son solde, ses mouvements du jour et son agence. */
export const CashAccount = z.object({
  id: Uuid,
  type: AccountType,
  name: z.string(),
  status: z.enum(['ACTIVE', 'FROZEN', 'CLOSED']),
  branchId: Uuid.nullable(),
  branchName: z.string().nullable(),
  bankName: z.string().nullable(),
  accountRefMasked: z.string().nullable(),
  currencyCode: z.string(),
  balance: Signed,
  inToday: MoneyString,
  outToday: MoneyString,
  lastMovementAt: IsoDateTime.nullable(),
  entryCount: z.number().int(),
});
export type CashAccount = z.infer<typeof CashAccount>;

export const CreateCashAccountBody = z
  .strictObject({
    type: z.enum(['SAFE', 'BANK']),
    name: z.string().trim().min(2).max(100),
    branchId: Uuid.optional().describe('Vide : compte de la société (siège)'),
    bankName: z.string().trim().min(2).max(100).optional(),
    accountRefMasked: z.string().trim().regex(/^[0-9 *X-]{4,30}$/, 'Référence masquée (jamais le RIB complet), ex. ****1234').optional(),
  })
  .refine((b) => b.type !== 'BANK' || !!b.bankName, { message: 'Nom de la banque obligatoire', path: ['bankName'] });
export type CreateCashAccountBody = z.infer<typeof CreateCashAccountBody>;

export const UpdateCashAccountBody = z.strictObject({
  name: z.string().trim().min(2).max(100).optional(),
  status: z.enum(['ACTIVE', 'FROZEN', 'CLOSED']).optional(),
  reason: Reason,
});
export type UpdateCashAccountBody = z.infer<typeof UpdateCashAccountBody>;

export const OpeningBalanceBody = z.strictObject({ amount: MoneyString, reason: Reason });
export type OpeningBalanceBody = z.infer<typeof OpeningBalanceBody>;

export const LedgerQuery = CursorQuery.extend({
  from: IsoDate.optional().describe('Défaut : 30 jours'),
  to: IsoDate.optional(),
  direction: z.enum(['IN', 'OUT']).optional(),
  sourceType: z.enum(['PAYMENT', 'TRANSFER', 'POS_SESSION', 'ROUTE', 'EXPENSE', 'ADJUSTMENT', 'OPENING']).optional(),
});
export type LedgerQuery = z.infer<typeof LedgerQuery>;

/** Écriture du registre de trésorerie (insertion seule) avec sa pièce d'origine. */
export const LedgerEntry = z.object({
  id: Uuid,
  at: IsoDateTime,
  direction: z.enum(['IN', 'OUT']),
  amount: MoneyString,
  sourceType: z.string(),
  sourceId: Uuid,
  reference: z.string().nullable(),
  label: z.string(),
  counterpartAccount: z.string().nullable(),
  createdByName: z.string(),
});
export type LedgerEntry = z.infer<typeof LedgerEntry>;

export const LedgerPage = z.object({
  account: CashAccount,
  openingBalance: Signed.describe('Solde avant la première écriture de la période'),
  periodIn: MoneyString,
  periodOut: MoneyString,
  items: z.array(LedgerEntry),
  nextCursor: z.string().nullable(),
});
export type LedgerPage = z.infer<typeof LedgerPage>;

// ---------------------------------------------------------------- paiements (journal)

export const PaymentJournalQuery = CursorQuery.extend({
  direction: z.enum(['IN', 'OUT']).optional(),
  partyType: z.enum(['CUSTOMER', 'SUPPLIER', 'EMPLOYEE', 'OTHER']).optional(),
  method: z.enum(['CASH', 'CHEQUE', 'TRANSFER', 'CIB_EDAHABIA', 'QR_CODE', 'COD', 'OTHER']).optional(),
  status: z.enum(['INITIATED', 'PENDING', 'CONFIRMED', 'FAILED', 'CANCELLED', 'REFUNDED']).optional(),
  cashAccountId: Uuid.optional(),
  from: IsoDate.optional(),
  to: IsoDate.optional(),
  search: z.string().trim().min(1).max(60).optional(),
});
export type PaymentJournalQuery = z.infer<typeof PaymentJournalQuery>;

export const PaymentRow = z.object({
  id: Uuid,
  number: z.string(),
  direction: z.enum(['IN', 'OUT']),
  partyType: z.string(),
  partyName: z.string().nullable(),
  method: z.string(),
  amount: MoneyString,
  status: z.string(),
  cashAccountName: z.string(),
  reference: z.string().nullable(),
  documents: z.array(z.string()).describe('Factures, commandes ou factures fournisseurs réglées'),
  createdAt: IsoDateTime,
  createdByName: z.string(),
});
export type PaymentRow = z.infer<typeof PaymentRow>;

export const PaymentJournal = z.object({
  items: z.array(PaymentRow),
  nextCursor: z.string().nullable(),
  totals: z.object({ confirmedIn: MoneyString, confirmedOut: MoneyString }),
});
export type PaymentJournal = z.infer<typeof PaymentJournal>;

// ---------------------------------------------------------------- dépenses

export const ExpenseCategory = z.object({ id: Uuid, code: z.string(), name: z.string(), expenseCount: z.number().int() });
export type ExpenseCategory = z.infer<typeof ExpenseCategory>;
export const CreateExpenseCategoryBody = z.strictObject({ code: z.string().regex(/^[A-Z0-9_]{2,20}$/), name: z.string().trim().min(2).max(100) });
export type CreateExpenseCategoryBody = z.infer<typeof CreateExpenseCategoryBody>;

export const ExpenseStatus = z.enum(['DRAFT', 'SUBMITTED', 'APPROVED', 'REJECTED', 'PAID']);

export const Expense = z.object({
  id: Uuid,
  status: ExpenseStatus,
  expenseDate: IsoDate,
  categoryId: Uuid,
  categoryName: z.string(),
  description: z.string().nullable(),
  amount: MoneyString,
  cashAccountId: Uuid,
  cashAccountName: z.string(),
  branchId: Uuid.nullable(),
  branchName: z.string().nullable(),
  createdBy: Uuid.nullable(),
  createdByName: z.string(),
  approvedByName: z.string().nullable(),
  createdAt: IsoDateTime,
});
export type Expense = z.infer<typeof Expense>;

export const ExpenseListQuery = CursorQuery.extend({
  status: ExpenseStatus.optional(),
  categoryId: Uuid.optional(),
  from: IsoDate.optional(),
  to: IsoDate.optional(),
});
export type ExpenseListQuery = z.infer<typeof ExpenseListQuery>;

export const CreateExpenseBody = z.strictObject({
  categoryId: Uuid,
  cashAccountId: Uuid.describe('Compte qui paiera la dépense'),
  amount: MoneyString,
  expenseDate: IsoDate,
  description: z.string().trim().min(3).max(500),
});
export type CreateExpenseBody = z.infer<typeof CreateExpenseBody>;

export const DecideExpenseBody = z.strictObject({ approve: z.boolean(), reason: Reason });
export type DecideExpenseBody = z.infer<typeof DecideExpenseBody>;

export const ExpenseSummary = z.object({
  pendingCount: z.number().int(),
  pendingAmount: MoneyString,
  toPayCount: z.number().int(),
  toPayAmount: MoneyString,
  paidThisMonth: MoneyString,
  byCategory: z.array(z.object({ categoryName: z.string(), amount: MoneyString })),
});
export type ExpenseSummary = z.infer<typeof ExpenseSummary>;
