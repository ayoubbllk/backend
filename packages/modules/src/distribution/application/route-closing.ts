import { Injectable } from '@nestjs/common';
import type { Distribution } from '@erp/contracts';
import { AppError, Money, Quantity, type RequestContext, requireUserId } from '@erp/kernel';
import { sql } from 'kysely';
import { notFound, UnitOfWork } from '../../platform';
import { deviceTime } from './device-time';
import { algiersDate, type Db, distributorOf, routeInProgress } from './route-access';

/**
 * Fin de journée du distributeur : dépenses déclarées pendant la tournée, puis
 * clôture (espèces comptées, stock restant). Tout part « en attente » : l'ERP
 * valide les dépenses et le rapprochement (validateur ≠ distributeur).
 */
@Injectable()
export class RouteClosing {
  constructor(private readonly uow: UnitOfWork) {}

  expenseCategories(ctx: RequestContext): Promise<Distribution.ExpenseCategory[]> {
    return this.uow.read(ctx, (db) =>
      db.selectFrom('finance.expense_categories').select(['id', 'code', 'name']).where('company_id', '=', ctx.companyId!).orderBy('name').execute(),
    );
  }

  submitExpense(ctx: RequestContext, body: Distribution.RouteExpenseBody): Promise<Distribution.RouteExpense> {
    return this.uow.run(ctx, { idempotency: { key: body.clientOperationId, scope: 'distribution.expense', request: body } }, async (tx) => {
      const distributor = await distributorOf(tx.db, ctx);
      const route = await routeInProgress(tx.db, distributor.id);
      const category = await tx.db
        .selectFrom('finance.expense_categories')
        .select('id')
        .where('id', '=', body.categoryId)
        .where('company_id', '=', ctx.companyId!)
        .executeTakeFirst();
      if (!category) throw notFound('expense_category');
      const e = await tx.db
        .insertInto('finance.expenses')
        .values({
          company_id: ctx.companyId!,
          branch_id: route.branchId,
          category_id: body.categoryId,
          route_id: route.id,
          expense_date: algiersDate(deviceTime(body.occurredAt, new Date())),
          description: body.description ?? null,
          amount: Money.of(body.amount).toString(),
          // Payée avec les espèces de la tournée : l'ERP valide puis sort l'argent du portefeuille.
          cash_account_id: distributor.walletAccountId,
          attachment_id: body.attachmentId ?? null,
          status: 'SUBMITTED',
        })
        .returning(['id', 'category_id', 'amount', 'expense_date', 'description', 'status'])
        .executeTakeFirstOrThrow();
      tx.outbox.publish('distribution.expense.submitted', { expenseId: e.id, routeId: route.id, amount: e.amount }, { aggregateId: e.id, branchId: route.branchId });
      return toExpense(e);
    });
  }

  expenses(ctx: RequestContext, routeId: string): Promise<Distribution.RouteExpense[]> {
    return this.uow.read(ctx, async (db) => {
      await this.ownRoute(db, ctx, routeId);
      const rows = await db
        .selectFrom('finance.expenses')
        .select(['id', 'category_id', 'amount', 'expense_date', 'description', 'status'])
        .where('route_id', '=', routeId)
        .orderBy('created_at')
        .execute();
      return rows.map(toExpense);
    });
  }

  /** Ce que l'écran de clôture affiche : arrêts, espèces attendues, stock calculé. */
  closingData(ctx: RequestContext, routeId: string): Promise<Distribution.ClosingData> {
    return this.uow.read(ctx, async (db) => {
      const route = await this.ownRoute(db, ctx, routeId);
      const stops = await db
        .selectFrom('distribution.route_stops')
        .select([
          sql<number>`count(*)::int`.as('total'),
          sql<number>`(count(*) FILTER (WHERE status = 'DONE'))::int`.as('done'),
          sql<number>`(count(*) FILTER (WHERE status IN ('FAILED','SKIPPED')))::int`.as('failed'),
          sql<number>`(count(*) FILTER (WHERE status IN ('PENDING','ARRIVED')))::int`.as('pending'),
        ])
        .where('route_id', '=', routeId)
        .executeTakeFirstOrThrow();
      const pending = await this.pendingDeliveries(db, routeId);
      const cash = await sql<{ expected: string }>`
        SELECT coalesce(sum(CASE e.direction WHEN 'IN' THEN e.amount ELSE -e.amount END), 0) AS expected
        FROM finance.cash_ledger_entries e
        WHERE e.cash_account_id = ${route.wallet}::uuid AND e.entry_at >= ${route.since.toISOString()}::timestamptz`.execute(db);
      const expenses = await db
        .selectFrom('finance.expenses')
        .select(sql<string>`coalesce(sum(amount), 0)`.as('total'))
        .where('route_id', '=', routeId)
        .where('status', '<>', 'REJECTED')
        .executeTakeFirstOrThrow();
      const stock = await sql<{
        variant_id: string;
        sku: string;
        name: string;
        loaded: string;
        returned: string;
        sold_direct: string;
        delivered: string;
        damaged: string;
        unloaded: string;
        remaining_expected: string;
      }>`
        SELECT c.variant_id, pv.sku, coalesce(t.name, tf.name, p.code) AS name, c.loaded, c.returned, c.sold_direct,
               c.delivered, c.damaged, c.unloaded, c.remaining_expected
        FROM distribution.compute_route_reconciliation(${routeId}::uuid) c
        JOIN catalog.product_variants pv ON pv.id = c.variant_id
        JOIN catalog.products p ON p.id = pv.product_id
        LEFT JOIN catalog.product_translations t ON t.product_id = p.id AND t.locale = ${ctx.locale}
        LEFT JOIN catalog.product_translations tf ON tf.product_id = p.id AND tf.locale = 'fr'
        ORDER BY 3`.execute(db);
      const expected = Money.of(cash.rows[0]?.expected ?? '0');
      return {
        routeId,
        routeNumber: route.number,
        status: route.status as Distribution.ClosingData['status'],
        stops,
        pendingDeliveries: pending,
        cashExpected: (expected.isNegative() ? Money.zero() : expected).toString(),
        expensesSubmitted: Money.of(expenses.total).toString(),
        stock: stock.rows.map((s) => ({
          variantId: s.variant_id,
          sku: s.sku,
          productName: s.name,
          loaded: Quantity.of(s.loaded).toString(),
          returned: Quantity.of(s.returned).toString(),
          soldDirect: Quantity.of(s.sold_direct).toString(),
          delivered: Quantity.of(s.delivered).toString(),
          damaged: Quantity.of(s.damaged).toString(),
          unloaded: Quantity.of(s.unloaded).toString(),
          remainingExpected: Quantity.of(s.remaining_expected).toString(),
        })),
      };
    });
  }

  /**
   * Clôture : la base fige le stock calculé et les espèces attendues
   * (distribution.submit_reconciliation), la tournée passe SUBMITTED. Renvoyer
   * une clôture déjà faite rend le même résultat.
   */
  submit(ctx: RequestContext, routeId: string, body: Distribution.SubmitClosingBody): Promise<Distribution.ClosingResult> {
    return this.uow.run(ctx, { idempotency: { key: routeId, scope: 'distribution.route.submit', request: body } }, async (tx) => {
      const distributor = await distributorOf(tx.db, ctx);
      await routeInProgress(tx.db, distributor.id, routeId);
      const pending = await this.pendingDeliveries(tx.db, routeId);
      if (pending > 0) {
        throw new AppError('INVALID_TRANSITION', 'Des livraisons ne sont ni confirmées ni en échec', { pendingDeliveries: pending });
      }
      const { rows } = await sql<{ id: string }>`
        SELECT distribution.submit_reconciliation(${routeId}::uuid, ${Money.of(body.cashDeclared).toString()}::numeric, ${requireUserId(ctx)}::uuid) AS id`.execute(tx.db);
      const recoId = rows[0]!.id;

      for (const c of body.counted) {
        const updated = await tx.db
          .updateTable('distribution.reconciliation_lines')
          .set({ remaining_counted: Quantity.of(c.quantity).toString() })
          .where('reconciliation_id', '=', recoId)
          .where('variant_id', '=', c.variantId)
          .returning('id')
          .executeTakeFirst();
        if (!updated) throw new AppError('INVALID_REFERENCE', 'Article absent de la tournée', { variantId: c.variantId });
      }

      const reco = await tx.db
        .selectFrom('distribution.reconciliations')
        .select(['id', 'status', 'cash_expected', 'cash_declared', 'cash_difference'])
        .where('id', '=', recoId)
        .executeTakeFirstOrThrow();
      const route = await tx.db.selectFrom('distribution.routes').select('branch_id').where('id', '=', routeId).executeTakeFirstOrThrow();
      tx.outbox.publish(
        'distribution.route.submitted',
        { routeId, reconciliationId: recoId, cashDifference: reco.cash_difference ?? '0' },
        { aggregateId: routeId, branchId: route.branch_id },
      );
      return {
        reconciliationId: reco.id,
        status: reco.status,
        cashExpected: Money.of(reco.cash_expected).toString(),
        cashDeclared: Money.of(reco.cash_declared).toString(),
        cashDifference: Money.of(reco.cash_difference ?? '0').toString(),
      };
    });
  }

  private async pendingDeliveries(db: Db, routeId: string): Promise<number> {
    const row = await db
      .selectFrom('distribution.delivery_assignments')
      .select(sql<number>`count(*)::int`.as('n'))
      .where('route_id', '=', routeId)
      .where('status', '=', 'ASSIGNED')
      .executeTakeFirstOrThrow();
    return row.n;
  }

  private async ownRoute(db: Db, ctx: RequestContext, routeId: string) {
    const distributor = await distributorOf(db, ctx);
    const r = await db
      .selectFrom('distribution.routes')
      .select(['id', 'number', 'status', 'started_at', 'created_at'])
      .where('id', '=', routeId)
      .where('distributor_id', '=', distributor.id)
      .executeTakeFirst();
    if (!r) throw notFound('route');
    return { number: r.number, status: r.status, wallet: distributor.walletAccountId, since: r.started_at ?? r.created_at };
  }
}

function toExpense(e: { id: string; category_id: string; amount: string; expense_date: string; description: string | null; status: string }): Distribution.RouteExpense {
  return {
    id: e.id,
    categoryId: e.category_id,
    amount: Money.of(e.amount).toString(),
    expenseDate: e.expense_date,
    description: e.description,
    status: e.status,
  };
}
