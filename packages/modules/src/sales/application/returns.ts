import { Injectable } from '@nestjs/common';
import type { Sales } from '@erp/contracts';
import { AppError, Decimal, Money, Quantity, type RequestContext, requireUserId } from '@erp/kernel';
import { sql } from 'kysely';
import { FinanceApi } from '../../finance';
import { InventoryApi } from '../../inventory';
import { assertAllowed, assertAllowedInBranch, decodeCursor, DocumentNumbering, encodeCursor, notFound, type TxContext, UnitOfWork } from '../../platform';
import { orderMoney, refreshPaymentStatus } from './order-money';
import { issueCreditNote } from './receivables';
import { SalesApi } from './sales-api';

type Status = Sales.SalesReturn['status'];
const RETURNABLE = ['DELIVERED', 'COMPLETED', 'PARTIALLY_RETURNED'];

/**
 * Retours clients (cadrage §5.5) — un retour unique pour tous les canaux :
 * demande → approbation → réception en QUARANTAINE (au coût de sortie d'origine) →
 * inspection (état et décision par ligne) → acceptation : remise en stock vendable,
 * en casse ou maintien en quarantaine (retour fournisseur), avoir sur la facture,
 * statut de la commande. Remboursement : demande, approbation par une autre
 * personne (contrainte ck_refunds_sod de la base), versement depuis la trésorerie.
 */
@Injectable()
export class SalesReturns {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly numbering: DocumentNumbering,
    private readonly inventory: InventoryApi,
    private readonly finance: FinanceApi,
    private readonly sales: SalesApi,
  ) {}

  list(ctx: RequestContext, query: Sales.ReturnListQuery): Promise<{ items: Sales.SalesReturn[]; nextCursor: string | null }> {
    const branches = ctx.grants.branchesFor('sales.read');
    return this.uow.read(ctx, async (db) => {
      if (branches !== '*' && branches.length === 0) return { items: [], nextCursor: null };
      const after = decodeCursor(query.cursor, 2);
      const rows = await sql<{ id: string; created_at: Date }>`
        SELECT r.id, r.created_at FROM sales.returns r JOIN sales.orders o ON o.id = r.order_id
        WHERE true
          ${branches === '*' ? sql`` : sql`AND o.branch_id = ANY(${branches as string[]}::uuid[])`}
          ${query.status ? sql`AND r.status = ${query.status}` : sql``}
          ${query.orderId ? sql`AND r.order_id = ${query.orderId}::uuid` : sql``}
          ${after ? sql`AND (r.created_at, r.id) < (${after[0]}::timestamptz, ${after[1]}::uuid)` : sql``}
        ORDER BY r.created_at DESC, r.id DESC
        LIMIT ${query.limit + 1}`.execute(db);
      const page = rows.rows.slice(0, query.limit);
      const items = await this.loadMany({ db }, page.map((r) => r.id));
      const last = page[page.length - 1];
      return { items, nextCursor: rows.rows.length > query.limit && last ? encodeCursor([last.created_at.toISOString(), last.id]) : null };
    });
  }

  get(ctx: RequestContext, id: string): Promise<Sales.SalesReturn> {
    return this.uow.read(ctx, async (db) => {
      const [r] = await this.loadMany({ db }, [id]);
      if (!r) throw notFound('return');
      return r;
    });
  }

  create(ctx: RequestContext, body: Sales.CreateReturnBody): Promise<Sales.SalesReturn> {
    return this.uow.run(ctx, { reason: body.reason }, async (tx) => {
      const order = await tx.db
        .selectFrom('sales.orders')
        .select(['id', 'status', 'branch_id', 'store_id', 'customer_id', 'sales_channel'])
        .where('id', '=', body.orderId)
        .forUpdate()
        .executeTakeFirst();
      if (!order) throw new AppError('INVALID_REFERENCE', undefined, { field: 'orderId' });
      assertAllowed(ctx, 'returns.manage', { branchId: order.branch_id, storeId: order.store_id });
      if (!RETURNABLE.includes(order.status)) throw new AppError('BUSINESS_RULE_VIOLATED', 'Seule une commande livrée peut faire l’objet d’un retour', { status: order.status });
      const lines = await sql<{ id: string; variant_id: string; quantity: string; open_returns: string }>`
        SELECT l.id, l.variant_id, l.quantity::text,
               coalesce((SELECT sum(rl.quantity) FROM sales.return_lines rl JOIN sales.returns rt ON rt.id = rl.return_id
                         WHERE rl.order_line_id = l.id AND rt.status <> 'REJECTED'), 0)::text AS open_returns
        FROM sales.order_lines l WHERE l.order_id = ${order.id}::uuid`.execute(tx.db);
      const byId = new Map(lines.rows.map((l) => [l.id, l]));
      for (const [index, l] of body.lines.entries()) {
        const ol = byId.get(l.orderLineId);
        if (!ol) throw new AppError('INVALID_REFERENCE', undefined, { field: `lines.${index}.orderLineId` });
        if (new Decimal(l.quantity).gt(new Decimal(ol.quantity).minus(ol.open_returns))) {
          throw new AppError('BUSINESS_RULE_VIOLATED', 'Quantité supérieure au restant retournable de la ligne', { field: `lines.${index}.quantity` });
        }
      }
      const quarantine = await sql<{ id: string }>`
        SELECT id FROM inventory.stock_locations
        WHERE company_id = ${ctx.companyId}::uuid AND type = 'QUARANTINE' AND status = 'ACTIVE' AND branch_id = ${order.branch_id}::uuid
        ORDER BY (store_id IS NOT DISTINCT FROM ${order.store_id}::uuid
                  OR code = (SELECT s.code || '-QUAR' FROM core.stores s WHERE s.id = ${order.store_id}::uuid)) DESC, created_at LIMIT 1`.execute(tx.db);
      if (!quarantine.rows[0]) throw new AppError('CONFIG_MISSING', 'Aucun emplacement de quarantaine dans l’agence', { branchId: order.branch_id });
      const branch = await tx.db.selectFrom('core.branches').select('code').where('id', '=', order.branch_id).executeTakeFirstOrThrow();
      const number = await this.numbering.next(tx, 'RETURN', branch.code);
      const row = await tx.db
        .insertInto('sales.returns')
        .values({ company_id: ctx.companyId!, number, order_id: order.id, channel: order.sales_channel, customer_id: order.customer_id, status: 'REQUESTED', receive_location_id: quarantine.rows[0].id })
        .returning('id')
        .executeTakeFirstOrThrow();
      await tx.db
        .insertInto('sales.return_lines')
        .values(body.lines.map((l) => ({ return_id: row.id, order_line_id: l.orderLineId, variant_id: byId.get(l.orderLineId)!.variant_id, quantity: l.quantity })))
        .execute();
      return this.reload(tx, row.id);
    });
  }

  inspect(ctx: RequestContext, id: string, body: Sales.InspectReturnBody): Promise<Sales.SalesReturn> {
    return this.uow.run(ctx, { reason: 'Inspection du retour' }, async (tx) => {
      const head = await this.lock(tx, id, ['RECEIVED', 'INSPECTED']);
      assertAllowed(ctx, 'returns.manage', { branchId: head.branch_id, storeId: head.store_id });
      for (const l of body.lines) {
        const updated = await tx.db.updateTable('sales.return_lines').set({ condition: l.condition, decision: l.decision }).where('id', '=', l.lineId).where('return_id', '=', id).executeTakeFirst();
        if (Number(updated.numUpdatedRows) === 0) throw new AppError('INVALID_REFERENCE', undefined, { lineId: l.lineId });
      }
      const missing = await sql<{ n: number }>`SELECT count(*)::int AS n FROM sales.return_lines WHERE return_id = ${id}::uuid AND decision IS NULL`.execute(tx.db);
      if ((missing.rows[0]?.n ?? 0) === 0 && head.status === 'RECEIVED') await tx.db.updateTable('sales.returns').set({ status: 'INSPECTED' }).where('id', '=', id).execute();
      return this.reload(tx, id);
    });
  }

  act(ctx: RequestContext, id: string, action: 'approve' | 'receive' | 'accept' | 'reject', reason?: string): Promise<Sales.SalesReturn> {
    if (action === 'reject' && !reason) throw new AppError('VALIDATION_FAILED', undefined, { errors: [{ path: 'body.reason', message: 'Motif obligatoire', code: 'invalid' }] });
    return this.uow.run(ctx, { reason: reason ?? `Retour : ${action}` }, async (tx) => {
      if (action === 'approve') {
        const head = await this.lock(tx, id, ['REQUESTED']);
        assertAllowed(ctx, 'returns.manage', { branchId: head.branch_id, storeId: head.store_id });
        await tx.db.updateTable('sales.returns').set({ status: 'APPROVED' }).where('id', '=', id).execute();
      } else if (action === 'receive') {
        const head = await this.lock(tx, id, ['REQUESTED', 'APPROVED']);
        assertAllowed(ctx, 'returns.manage', { branchId: head.branch_id, storeId: head.store_id });
        const lines = await this.movableLines(tx, id);
        const customer = await this.inventory.virtualLocation(tx, 'CUSTOMER');
        await this.inventory.move(tx, {
          from: customer,
          to: head.receive_location_id,
          reason: 'RETURN',
          sourceType: 'RETURN',
          sourceId: id,
          lines: lines.map((l) => ({ variantId: l.variant_id, batchId: l.batch_id, quantity: Quantity.of(l.quantity_base), unitCost: Number(l.unit_cost) > 0 ? l.unit_cost : null })),
        });
        await tx.db.updateTable('sales.returns').set({ status: 'RECEIVED' }).where('id', '=', id).execute();
      } else if (action === 'accept') {
        await this.accept(tx, id);
      } else {
        const head = await this.lock(tx, id, ['REQUESTED', 'APPROVED', 'INSPECTED']);
        assertAllowed(ctx, 'returns.manage', { branchId: head.branch_id, storeId: head.store_id });
        if (head.status === 'INSPECTED') {
          // Marchandise rendue au client : sortie de la quarantaine au même coût.
          const lines = await this.movableLines(tx, id);
          const customer = await this.inventory.virtualLocation(tx, 'CUSTOMER');
          await this.inventory.move(tx, {
            from: head.receive_location_id,
            to: customer,
            reason: 'RETURN',
            sourceType: 'RETURN',
            sourceId: id,
            lines: lines.map((l) => ({ variantId: l.variant_id, batchId: l.batch_id, quantity: Quantity.of(l.quantity_base) })),
          });
        }
        await tx.db.updateTable('sales.returns').set({ status: 'REJECTED' }).where('id', '=', id).execute();
      }
      return this.reload(tx, id);
    });
  }

  /** Acceptation : affectation physique selon la décision, avoir si la commande est facturée, statut de la commande. */
  private async accept(tx: TxContext, id: string): Promise<void> {
    const head = await this.lock(tx, id, ['INSPECTED']);
    assertAllowed(tx.ctx, 'returns.manage', { branchId: head.branch_id, storeId: head.store_id });
    const lines = await this.movableLines(tx, id);
    const damaged = await sql<{ id: string }>`
      SELECT id FROM inventory.stock_locations WHERE company_id = ${tx.ctx.companyId}::uuid AND type = 'DAMAGED' AND status = 'ACTIVE'
        AND branch_id = ${head.branch_id}::uuid ORDER BY created_at LIMIT 1`.execute(tx.db);
    const groups = new Map<string, typeof lines>();
    for (const l of lines) {
      const target = l.decision === 'RESTOCK' ? l.fulfill_location_id : l.decision === 'DAMAGED' ? damaged.rows[0]?.id : null;
      // SUPPLIER_RETURN, ou casse sans emplacement de casse dans l'agence : la marchandise reste en quarantaine (non vendable).
      if (!target) continue;
      groups.set(target, [...(groups.get(target) ?? []), l]);
    }
    for (const [target, group] of groups) {
      await this.inventory.move(tx, {
        from: head.receive_location_id,
        to: target,
        reason: target === damaged.rows[0]?.id ? 'DAMAGE' : 'RETURN',
        sourceType: 'RETURN',
        sourceId: id,
        lines: group.map((l) => ({ variantId: l.variant_id, batchId: l.batch_id, quantity: Quantity.of(l.quantity_base) })),
      });
    }

    const invoice = await tx.db
      .selectFrom('sales.invoices')
      .select(['id'])
      .where('order_id', '=', head.order_id)
      .where('type', '=', 'INVOICE')
      .where('status', '=', 'ISSUED')
      .executeTakeFirst();
    if (invoice) {
      const invoiceLines = await tx.db.selectFrom('sales.invoice_lines').select(['id', 'order_line_id']).where('invoice_id', '=', invoice.id).execute();
      const byOrderLine = new Map(invoiceLines.map((l) => [l.order_line_id, l.id]));
      await issueCreditNote(
        tx,
        this.numbering,
        this.sales,
        invoice.id,
        lines.map((l) => ({ invoiceLineId: byOrderLine.get(l.order_line_id)!, quantity: l.quantity })),
        { returnId: id, returnNumber: head.number },
      );
    } else if (head.customer_id && head.channel === 'POS') {
      // Vente en caisse non facturée : la dette a été inscrite au registre à la vente, on la crédite du retour.
      const value = await sql<{ v: string }>`
        SELECT coalesce(sum(round(ol.line_total * rl.quantity / ol.quantity, 2)), 0)::text AS v
        FROM sales.return_lines rl JOIN sales.order_lines ol ON ol.id = rl.order_line_id WHERE rl.return_id = ${id}::uuid`.execute(tx.db);
      await this.sales.lockBalanceAndCheckCredit(tx, head.customer_id, Money.zero());
      await this.sales.postLedger(tx, [{ customerId: head.customer_id, type: 'ADJUSTMENT', credit: Money.of(value.rows[0]!.v), sourceType: 'RETURN', sourceId: id }]);
    }

    await tx.db.updateTable('sales.returns').set({ status: 'ACCEPTED' }).where('id', '=', id).execute();
    const totals = await sql<{ ordered: string; returned: string }>`
      SELECT (SELECT sum(quantity) FROM sales.order_lines WHERE order_id = ${head.order_id}::uuid)::text AS ordered,
             (SELECT coalesce(sum(rl.quantity), 0) FROM sales.return_lines rl JOIN sales.returns rt ON rt.id = rl.return_id
              WHERE rt.order_id = ${head.order_id}::uuid AND rt.status IN ('ACCEPTED','REFUNDED'))::text AS returned`.execute(tx.db);
    const all = new Decimal(totals.rows[0]!.returned).gte(totals.rows[0]!.ordered);
    await tx.db
      .updateTable('sales.orders')
      .set({ status: all ? 'RETURNED' : 'PARTIALLY_RETURNED', ...(all ? { fulfillment_status: 'RETURNED' } : {}) })
      .where('id', '=', head.order_id)
      .execute();
    await refreshPaymentStatus(tx, head.order_id);
  }

  // ------------------------------------------------------------------ remboursements

  refunds(ctx: RequestContext, query: Sales.RefundListQuery): Promise<{ items: Sales.Refund[]; nextCursor: string | null }> {
    return this.uow.read(ctx, async (db) => {
      const after = decodeCursor(query.cursor, 2);
      const rows = await sql<{ id: string; created_at: Date }>`
        SELECT rf.id, rf.created_at FROM sales.refunds rf
        WHERE true ${query.status ? sql`AND rf.status = ${query.status}` : sql``}
          ${after ? sql`AND (rf.created_at, rf.id) < (${after[0]}::timestamptz, ${after[1]}::uuid)` : sql``}
        ORDER BY rf.created_at DESC, rf.id DESC LIMIT ${query.limit + 1}`.execute(db);
      const page = rows.rows.slice(0, query.limit);
      const items = await this.loadRefunds({ db }, page.map((r) => r.id));
      const last = page[page.length - 1];
      return { items, nextCursor: rows.rows.length > query.limit && last ? encodeCursor([last.created_at.toISOString(), last.id]) : null };
    });
  }

  requestRefund(ctx: RequestContext, body: Sales.RequestRefundBody): Promise<Sales.Refund> {
    const userId = requireUserId(ctx);
    return this.uow.run(ctx, { reason: body.reason }, async (tx) => {
      const head = await this.lock(tx, body.returnId, ['ACCEPTED']);
      assertAllowed(ctx, 'refunds.request', { branchId: head.branch_id, storeId: head.store_id });
      const [ret] = await this.loadMany(tx, [body.returnId]);
      if (new Decimal(body.amount).gt(ret!.refundableAmount)) {
        throw new AppError('BUSINESS_RULE_VIOLATED', `Montant supérieur au remboursable (${ret!.refundableAmount} DA)`, { refundable: ret!.refundableAmount });
      }
      const payment = await sql<{ id: string }>`
        SELECT p.id FROM finance.payments p JOIN finance.payment_allocations a ON a.payment_id = p.id
        WHERE p.status = 'CONFIRMED' AND p.direction = 'IN'
          AND (a.order_id = ${head.order_id}::uuid OR a.invoice_id IN (SELECT i.id FROM sales.invoices i WHERE i.order_id = ${head.order_id}::uuid))
        ORDER BY p.created_at DESC LIMIT 1`.execute(tx.db);
      if (!payment.rows[0]) throw new AppError('BUSINESS_RULE_VIOLATED', 'Commande non encaissée : l’avoir réduit l’encours du client, il n’y a rien à rembourser');
      const row = await tx.db
        .insertInto('sales.refunds')
        .values({
          company_id: ctx.companyId!,
          return_id: body.returnId,
          credit_note_id: ret!.creditNoteId,
          original_payment_id: payment.rows[0].id,
          amount: body.amount,
          reason: body.reason,
          requested_by: userId,
          status: 'REQUESTED',
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const [refund] = await this.loadRefunds(tx, [row.id]);
      return refund!;
    });
  }

  decideRefund(ctx: RequestContext, id: string, body: Sales.DecideRefundBody): Promise<Sales.Refund> {
    const userId = requireUserId(ctx);
    return this.uow.run(ctx, { reason: body.reason }, async (tx) => {
      const refund = await this.lockRefund(tx, id, ['REQUESTED']);
      assertAllowed(ctx, 'refunds.approve', { branchId: refund.branch_id, storeId: refund.store_id });
      if (refund.requested_by === userId) throw new AppError('SEGREGATION_OF_DUTIES');
      await tx.db.updateTable('sales.refunds').set(body.approve ? { status: 'APPROVED', approved_by: userId } : { status: 'REJECTED' }).where('id', '=', id).execute();
      const [loaded] = await this.loadRefunds(tx, [id]);
      return loaded!;
    });
  }

  payRefund(ctx: RequestContext, id: string, body: Sales.PayRefundBody, idempotencyKey: string): Promise<Sales.Refund> {
    return this.uow.run(ctx, { idempotency: { key: idempotencyKey, scope: 'sales.refund_payment', request: { id, ...body } }, reason: 'Versement du remboursement' }, async (tx) => {
      const refund = await this.lockRefund(tx, id, ['APPROVED']);
      const account = await this.finance.account(tx, body.cashAccountId);
      if (!account || account.type === 'DISTRIBUTOR_WALLET') throw new AppError('INVALID_REFERENCE', undefined, { field: 'cashAccountId' });
      assertAllowedInBranch(ctx, 'payments.record', account.branch_id);
      if (!refund.customer_id) throw new AppError('BUSINESS_RULE_VIOLATED', 'Remboursement d’un client non identifié : passer par la caisse');
      const payment = await this.finance.recordRefundPayment(tx, {
        customerId: refund.customer_id,
        cashAccountId: body.cashAccountId,
        method: body.method,
        reference: body.reference ?? null,
        amount: Money.of(refund.amount),
        idempotencyKey: `refund:${id}`,
      });
      await this.sales.lockBalanceAndCheckCredit(tx, refund.customer_id, Money.zero());
      await this.sales.postLedger(tx, [{ customerId: refund.customer_id, type: 'REFUND', debit: Money.of(refund.amount), sourceType: 'REFUND', sourceId: payment.id }]);
      await tx.db.updateTable('sales.refunds').set({ status: 'PAID', refund_payment_id: payment.id }).where('id', '=', id).execute();
      if (refund.return_id) await tx.db.updateTable('sales.returns').set({ status: 'REFUNDED' }).where('id', '=', refund.return_id).where('status', '=', 'ACCEPTED').execute();
      if (refund.order_id) await refreshPaymentStatus(tx, refund.order_id);
      const [loaded] = await this.loadRefunds(tx, [id]);
      return loaded!;
    });
  }

  private async lockRefund(tx: TxContext, id: string, allowed: string[]) {
    const r = await sql<{ id: string; status: string; requested_by: string; amount: string; return_id: string | null; customer_id: string | null; order_id: string | null; branch_id: string | null; store_id: string | null }>`
      SELECT rf.id, rf.status, rf.requested_by, rf.amount::text, rf.return_id, rt.customer_id, rt.order_id, o.branch_id, o.store_id
      FROM sales.refunds rf LEFT JOIN sales.returns rt ON rt.id = rf.return_id LEFT JOIN sales.orders o ON o.id = rt.order_id
      WHERE rf.id = ${id}::uuid FOR UPDATE OF rf`.execute(tx.db);
    const row = r.rows[0];
    if (!row) throw notFound('refund');
    if (!allowed.includes(row.status)) throw new AppError('INVALID_TRANSITION', undefined, { status: row.status });
    return row;
  }

  private async movableLines(tx: TxContext, id: string) {
    const rows = await sql<{ id: string; order_line_id: string; variant_id: string; batch_id: string | null; quantity: string; quantity_base: string; unit_cost: string; fulfill_location_id: string; decision: string | null }>`
      SELECT rl.id, rl.order_line_id, rl.variant_id, ol.batch_id, rl.quantity::text,
             (rl.quantity * ol.quantity_base / ol.quantity)::numeric(14,3)::text AS quantity_base,
             ol.unit_cost_snapshot::text AS unit_cost, ol.fulfill_location_id, rl.decision
      FROM sales.return_lines rl JOIN sales.order_lines ol ON ol.id = rl.order_line_id
      WHERE rl.return_id = ${id}::uuid ORDER BY rl.id`.execute(tx.db);
    return rows.rows;
  }

  private async lock(tx: TxContext, id: string, allowed: Status[]) {
    const r = await sql<{ id: string; number: string; status: Status; order_id: string; customer_id: string | null; channel: string; receive_location_id: string; branch_id: string; store_id: string | null }>`
      SELECT r.id, r.number, r.status, r.order_id, r.customer_id, r.channel, r.receive_location_id, o.branch_id, o.store_id
      FROM sales.returns r JOIN sales.orders o ON o.id = r.order_id WHERE r.id = ${id}::uuid FOR UPDATE OF r`.execute(tx.db);
    const row = r.rows[0];
    if (!row) throw notFound('return');
    if (!allowed.includes(row.status)) throw new AppError('INVALID_TRANSITION', undefined, { status: row.status });
    return row;
  }

  private async reload(tx: TxContext, id: string): Promise<Sales.SalesReturn> {
    const [r] = await this.loadMany(tx, [id]);
    return r!;
  }

  private async loadMany(tx: Pick<TxContext, 'db'>, ids: string[]): Promise<Sales.SalesReturn[]> {
    if (ids.length === 0) return [];
    const heads = await sql<{
      id: string; number: string; status: Status; order_id: string; order_number: string; customer_id: string | null; customer_name: string | null; location_code: string;
      created_at: Date; created_name: string; credit_id: string | null; credit_number: string | null; credit_total: string | null; returned_value: string; paid_order: string;
    }>`
      SELECT r.id, r.number, r.status, r.order_id, o.number AS order_number, r.customer_id, c.display_name AS customer_name, l.code AS location_code, r.created_at,
             coalesce(u.email, u.phone, '—') AS created_name, cn.id AS credit_id, cn.number AS credit_number, cn.grand_total::text AS credit_total,
             (SELECT coalesce(sum(round(ol.line_total * rl.quantity / ol.quantity, 2)), 0) FROM sales.return_lines rl JOIN sales.order_lines ol ON ol.id = rl.order_line_id
              WHERE rl.return_id = r.id)::text AS returned_value,
             '0' AS paid_order
      FROM sales.returns r
      JOIN sales.orders o ON o.id = r.order_id
      JOIN inventory.stock_locations l ON l.id = r.receive_location_id
      LEFT JOIN sales.customers c ON c.id = r.customer_id
      LEFT JOIN core.users u ON u.id = r.created_by
      LEFT JOIN sales.invoices cn ON cn.type = 'CREDIT_NOTE' AND cn.status = 'ISSUED' AND cn.customer_snapshot->>'returnId' = r.id::text
      WHERE r.id = ANY(${ids}::uuid[])`.execute(tx.db);
    const lines = await sql<{ id: string; return_id: string; order_line_id: string; sku: string; name: string; quantity: string; unit_price: string; condition: Sales.SalesReturn['lines'][number]['condition']; decision: Sales.SalesReturn['lines'][number]['decision'] }>`
      SELECT rl.id, rl.return_id, rl.order_line_id, ol.sku_snapshot AS sku, ol.name_snapshot AS name, rl.quantity::text, ol.unit_price::text, rl.condition, rl.decision
      FROM sales.return_lines rl JOIN sales.order_lines ol ON ol.id = rl.order_line_id WHERE rl.return_id = ANY(${ids}::uuid[]) ORDER BY rl.id`.execute(tx.db);
    const refunds = await sql<{ id: string; return_id: string; amount: string; status: string; requested_name: string; approved_name: string | null }>`
      SELECT rf.id, rf.return_id, rf.amount::text, rf.status, coalesce(ur.email, ur.phone, '—') AS requested_name,
             CASE WHEN ua.id IS NULL THEN NULL ELSE coalesce(ua.email, ua.phone, '—') END AS approved_name
      FROM sales.refunds rf JOIN core.users ur ON ur.id = rf.requested_by LEFT JOIN core.users ua ON ua.id = rf.approved_by
      WHERE rf.return_id = ANY(${ids}::uuid[]) ORDER BY rf.created_at`.execute(tx.db);
    const order = new Map(ids.map((id, i) => [id, i]));
    const result: Sales.SalesReturn[] = [];
    for (const h of heads.rows.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0))) {
      const own = refunds.rows.filter((r) => r.return_id === h.id);
      const engaged = own.filter((r) => ['REQUESTED', 'APPROVED', 'PAID'].includes(r.status)).reduce((s, r) => s.plus(r.amount), new Decimal(0));
      const credit = new Decimal(h.credit_total ?? h.returned_value);
      const money = await orderMoney(tx, h.order_id);
      const refundable = h.status === 'ACCEPTED' ? Decimal.max(0, Decimal.min(credit, money.paid.amount.minus(money.refunded.amount)).minus(engaged)) : new Decimal(0);
      result.push({
        id: h.id,
        number: h.number,
        status: h.status,
        orderId: h.order_id,
        orderNumber: h.order_number,
        customerId: h.customer_id,
        customerName: h.customer_name,
        locationCode: h.location_code,
        createdAt: h.created_at.toISOString(),
        createdByName: h.created_name,
        creditNoteId: h.credit_id,
        creditNoteNumber: h.credit_number,
        creditAmount: credit.toFixed(2),
        refundableAmount: refundable.toFixed(2),
        lines: lines.rows.filter((l) => l.return_id === h.id).map((l) => ({ id: l.id, orderLineId: l.order_line_id, sku: l.sku, name: l.name, quantity: Quantity.of(l.quantity).toString(), unitPrice: Money.of(l.unit_price).toString(), condition: l.condition, decision: l.decision })),
        refunds: own.map((r) => ({ id: r.id, amount: Money.of(r.amount).toString(), status: r.status, requestedByName: r.requested_name, approvedByName: r.approved_name })),
      });
    }
    return result;
  }

  private async loadRefunds(tx: Pick<TxContext, 'db'>, ids: string[]): Promise<Sales.Refund[]> {
    if (ids.length === 0) return [];
    const rows = await sql<{
      id: string; status: Sales.Refund['status']; amount: string; reason: string; return_id: string | null; return_number: string | null; credit_number: string | null;
      order_number: string | null; customer_name: string | null; requested_by: string; requested_name: string; approved_name: string | null; created_at: Date;
    }>`
      SELECT rf.id, rf.status, rf.amount::text, rf.reason, rf.return_id, rt.number AS return_number, cn.number AS credit_number, o.number AS order_number,
             c.display_name AS customer_name, rf.requested_by, coalesce(ur.email, ur.phone, '—') AS requested_name,
             CASE WHEN ua.id IS NULL THEN NULL ELSE coalesce(ua.email, ua.phone, '—') END AS approved_name, rf.created_at
      FROM sales.refunds rf
      LEFT JOIN sales.returns rt ON rt.id = rf.return_id
      LEFT JOIN sales.orders o ON o.id = rt.order_id
      LEFT JOIN sales.customers c ON c.id = rt.customer_id
      LEFT JOIN sales.invoices cn ON cn.id = rf.credit_note_id
      JOIN core.users ur ON ur.id = rf.requested_by
      LEFT JOIN core.users ua ON ua.id = rf.approved_by
      WHERE rf.id = ANY(${ids}::uuid[])`.execute(tx.db);
    const order = new Map(ids.map((id, i) => [id, i]));
    return rows.rows
      .sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0))
      .map((r) => ({
        id: r.id,
        status: r.status,
        amount: Money.of(r.amount).toString(),
        reason: r.reason,
        returnId: r.return_id,
        returnNumber: r.return_number,
        creditNoteNumber: r.credit_number,
        orderNumber: r.order_number,
        customerName: r.customer_name,
        requestedBy: r.requested_by,
        requestedByName: r.requested_name,
        approvedByName: r.approved_name,
        createdAt: r.created_at.toISOString(),
      }));
  }
}
