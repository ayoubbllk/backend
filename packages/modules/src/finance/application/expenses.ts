import { Injectable } from '@nestjs/common';
import type { Finance } from '@erp/contracts';
import { AppError, Money, type RequestContext, requireUserId } from '@erp/kernel';
import { sql } from 'kysely';
import { assertAllowedInBranch, decodeCursor, encodeCursor, notFound, type TxContext, UnitOfWork } from '../../platform';
import { FinanceApi } from './finance-api';

/**
 * Dépenses (cadrage §5.6) : déclarées avec leur catégorie, le compte qui paiera et
 * un justificatif décrit ; approuvées ou refusées par une autre personne
 * (expenses.approve) ; payées ensuite (payments.record) : sortie au registre de
 * trésorerie, solde contrôlé pour les espèces.
 */
@Injectable()
export class Expenses {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly finance: FinanceApi,
  ) {}

  categories(ctx: RequestContext): Promise<Finance.ExpenseCategory[]> {
    return this.uow.read(ctx, async (db) => {
      const rows = await sql<{ id: string; code: string; name: string; n: number }>`
        SELECT c.id, c.code, c.name, (SELECT count(*)::int FROM finance.expenses x WHERE x.category_id = c.id) AS n
        FROM finance.expense_categories c ORDER BY c.name`.execute(db);
      return rows.rows.map((r) => ({ id: r.id, code: r.code, name: r.name, expenseCount: r.n }));
    });
  }

  createCategory(ctx: RequestContext, body: Finance.CreateExpenseCategoryBody): Promise<Finance.ExpenseCategory[]> {
    return this.uow
      .run(ctx, { reason: 'Catégorie de dépense' }, async (tx) => {
        const exists = await tx.db.selectFrom('finance.expense_categories').select('id').where('code', '=', body.code).executeTakeFirst();
        if (exists) throw new AppError('CONFLICT', 'Code déjà utilisé', { field: 'code' });
        await tx.db.insertInto('finance.expense_categories').values({ company_id: ctx.companyId!, code: body.code, name: body.name }).execute();
      })
      .then(() => this.categories(ctx));
  }

  list(ctx: RequestContext, query: Finance.ExpenseListQuery, mineOnly = false): Promise<{ items: Finance.Expense[]; nextCursor: string | null }> {
    const branches = ctx.grants.branchesFor('finance.read');
    const mine = mineOnly ? requireUserId(ctx) : null;
    return this.uow.read(ctx, async (db) => {
      const after = decodeCursor(query.cursor, 2);
      const rows = await sql<ExpenseRow>`
        ${expenseSelect()}
        WHERE true
          ${mine ? sql`AND x.created_by = ${mine}::uuid` : branches === '*' ? sql`` : sql`AND (x.branch_id IS NULL OR x.branch_id = ANY(${branches as string[]}::uuid[]))`}
          ${query.status ? sql`AND x.status = ${query.status}` : sql``}
          ${query.categoryId ? sql`AND x.category_id = ${query.categoryId}::uuid` : sql``}
          ${query.from ? sql`AND x.expense_date >= ${query.from}::date` : sql``}
          ${query.to ? sql`AND x.expense_date <= ${query.to}::date` : sql``}
          ${after ? sql`AND (x.created_at, x.id) < (${after[0]}::timestamptz, ${after[1]}::uuid)` : sql``}
        ORDER BY x.created_at DESC, x.id DESC
        LIMIT ${query.limit + 1}`.execute(db);
      const page = rows.rows.slice(0, query.limit);
      const last = page[page.length - 1];
      return { items: page.map(mapExpense), nextCursor: rows.rows.length > query.limit && last ? encodeCursor([last.created_at.toISOString(), last.id]) : null };
    });
  }

  summary(ctx: RequestContext): Promise<Finance.ExpenseSummary> {
    const branches = ctx.grants.branchesFor('finance.read');
    return this.uow.read(ctx, async (db) => {
      const scope = branches === '*' ? sql`` : sql`AND (x.branch_id IS NULL OR x.branch_id = ANY(${(branches.length ? branches : ['00000000-0000-0000-0000-000000000000']) as string[]}::uuid[]))`;
      const head = await sql<{ pending_n: number; pending_amount: string; topay_n: number; topay_amount: string; paid_month: string }>`
        SELECT count(*) FILTER (WHERE x.status = 'SUBMITTED')::int AS pending_n,
               coalesce(sum(x.amount) FILTER (WHERE x.status = 'SUBMITTED'), 0)::text AS pending_amount,
               count(*) FILTER (WHERE x.status = 'APPROVED')::int AS topay_n,
               coalesce(sum(x.amount) FILTER (WHERE x.status = 'APPROVED'), 0)::text AS topay_amount,
               coalesce(sum(x.amount) FILTER (WHERE x.status = 'PAID' AND x.expense_date >= date_trunc('month', current_date)), 0)::text AS paid_month
        FROM finance.expenses x WHERE true ${scope}`.execute(db);
      const byCat = await sql<{ name: string; amount: string }>`
        SELECT c.name, sum(x.amount)::text AS amount FROM finance.expenses x JOIN finance.expense_categories c ON c.id = x.category_id
        WHERE x.status = 'PAID' AND x.expense_date >= date_trunc('month', current_date) ${scope}
        GROUP BY c.name ORDER BY sum(x.amount) DESC`.execute(db);
      const h = head.rows[0]!;
      return {
        pendingCount: h.pending_n,
        pendingAmount: Money.of(h.pending_amount).toString(),
        toPayCount: h.topay_n,
        toPayAmount: Money.of(h.topay_amount).toString(),
        paidThisMonth: Money.of(h.paid_month).toString(),
        byCategory: byCat.rows.map((r) => ({ categoryName: r.name, amount: Money.of(r.amount).toString() })),
      };
    });
  }

  create(ctx: RequestContext, body: Finance.CreateExpenseBody): Promise<Finance.Expense> {
    return this.uow.run(ctx, { reason: body.description }, async (tx) => {
      const account = await this.finance.account(tx, body.cashAccountId);
      if (!account || account.status !== 'ACTIVE') throw new AppError('INVALID_REFERENCE', undefined, { field: 'cashAccountId' });
      assertAllowedInBranch(ctx, 'expenses.submit', account.branch_id);
      if (body.expenseDate > new Date().toISOString().slice(0, 10)) throw new AppError('BUSINESS_RULE_VIOLATED', 'Date de dépense dans le futur');
      const row = await tx.db
        .insertInto('finance.expenses')
        .values({
          company_id: ctx.companyId!,
          branch_id: account.branch_id,
          category_id: body.categoryId,
          expense_date: body.expenseDate,
          description: body.description,
          amount: Money.of(body.amount).toString(),
          cash_account_id: account.id,
          status: 'SUBMITTED',
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      return this.load(tx, row.id);
    });
  }

  decide(ctx: RequestContext, id: string, body: Finance.DecideExpenseBody): Promise<Finance.Expense> {
    const userId = requireUserId(ctx);
    return this.uow.run(ctx, { reason: body.reason }, async (tx) => {
      const expense = await this.lock(tx, id, 'SUBMITTED');
      assertAllowedInBranch(ctx, 'expenses.approve', expense.branch_id);
      if (expense.created_by === userId) throw new AppError('SEGREGATION_OF_DUTIES');
      await tx.db.updateTable('finance.expenses').set({ status: body.approve ? 'APPROVED' : 'REJECTED', approved_by: userId }).where('id', '=', id).execute();
      return this.load(tx, id);
    });
  }

  /** Paiement d'une dépense approuvée : sortie de trésorerie (solde contrôlé pour les espèces). */
  pay(ctx: RequestContext, id: string): Promise<Finance.Expense> {
    return this.uow.run(ctx, { reason: 'Paiement de la dépense' }, async (tx) => {
      const expense = await this.lock(tx, id, 'APPROVED');
      const account = await this.finance.account(tx, expense.cash_account_id);
      if (!account || account.status !== 'ACTIVE') throw new AppError('INVALID_REFERENCE', 'Compte de paiement inactif');
      assertAllowedInBranch(ctx, 'payments.record', account.branch_id);
      const amount = Money.of(expense.amount);
      if (account.type !== 'BANK') {
        const balance = await this.finance.balance(tx, account.id);
        if (balance.lt(amount)) throw new AppError('CASH_INSUFFICIENT', undefined, { balance: balance.toString(), amount: amount.toString() });
      }
      await tx.db
        .insertInto('finance.cash_ledger_entries')
        .values({ company_id: ctx.companyId!, cash_account_id: account.id, direction: 'OUT', amount: amount.toString(), source_type: 'EXPENSE', source_id: id, created_by: requireUserId(ctx) })
        .execute();
      await tx.db.updateTable('finance.expenses').set({ status: 'PAID' }).where('id', '=', id).execute();
      return this.load(tx, id);
    });
  }

  private async lock(tx: TxContext, id: string, status: string) {
    const row = await tx.db
      .selectFrom('finance.expenses')
      .select(['id', 'status', 'branch_id', 'created_by', 'cash_account_id', 'amount'])
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst();
    if (!row) throw notFound('expense');
    if (row.status !== status) throw new AppError('INVALID_TRANSITION', undefined, { status: row.status });
    return row;
  }

  private async load(tx: Pick<TxContext, 'db'>, id: string): Promise<Finance.Expense> {
    const row = (await sql<ExpenseRow>`${expenseSelect()} WHERE x.id = ${id}::uuid`.execute(tx.db)).rows[0];
    if (!row) throw notFound('expense');
    return mapExpense(row);
  }
}

interface ExpenseRow {
  id: string; status: Finance.Expense['status']; expense_date: string; category_id: string; category_name: string; description: string | null; amount: string; cash_account_id: string;
  account_name: string; branch_id: string | null; branch_name: string | null; created_by: string | null; created_name: string; approved_name: string | null; created_at: Date;
}

function expenseSelect() {
  return sql`
    SELECT x.id, x.status, x.expense_date::text, x.category_id, c.name AS category_name, x.description, x.amount::text, x.cash_account_id, a.name AS account_name,
           x.branch_id, b.name AS branch_name, x.created_by, coalesce(uc.email, uc.phone, '—') AS created_name,
           CASE WHEN ua.id IS NULL THEN NULL ELSE coalesce(ua.email, ua.phone, '—') END AS approved_name, x.created_at
    FROM finance.expenses x
    JOIN finance.expense_categories c ON c.id = x.category_id
    JOIN finance.cash_accounts a ON a.id = x.cash_account_id
    LEFT JOIN core.branches b ON b.id = x.branch_id
    LEFT JOIN core.users uc ON uc.id = x.created_by
    LEFT JOIN core.users ua ON ua.id = x.approved_by`;
}

function mapExpense(r: ExpenseRow): Finance.Expense {
  return {
    id: r.id,
    status: r.status,
    expenseDate: r.expense_date,
    categoryId: r.category_id,
    categoryName: r.category_name,
    description: r.description,
    amount: Money.of(r.amount).toString(),
    cashAccountId: r.cash_account_id,
    cashAccountName: r.account_name,
    branchId: r.branch_id,
    branchName: r.branch_name,
    createdBy: r.created_by,
    createdByName: r.created_name,
    approvedByName: r.approved_name,
    createdAt: r.created_at.toISOString(),
  };
}
