import { Injectable } from '@nestjs/common';
import type { Purchasing } from '@erp/contracts';
import { AppError, Decimal, Money, type RequestContext, requireUserId } from '@erp/kernel';
import { sql } from 'kysely';
import { FinanceApi } from '../../finance';
import { assertAllowedInBranch, decodeCursor, encodeCursor, notFound, type TxContext, UnitOfWork } from '../../platform';
import { userLabel } from './shared';

/** Écart toléré entre une facture et ses réceptions (arrondis de TVA). */
const MATCH_TOLERANCE = new Decimal('1.00');

/**
 * Factures fournisseurs et paiements (cadrage §5.4 et §5.6) : rapprochement facture ↔
 * réceptions (marchandises TTC + frais d'approche facturés par ce fournisseur), écart
 * motivé à la validation, échéance selon les conditions du fournisseur ; paiement
 * sortant préparé par un comptable (payments.record) puis approuvé par une autre
 * personne (payments.approve) avant toute sortie de trésorerie.
 */
@Injectable()
export class SupplierAccounts {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly finance: FinanceApi,
  ) {}

  // ------------------------------------------------------------------ factures

  invoices(ctx: RequestContext, query: Purchasing.SupplierInvoiceListQuery): Promise<{ items: Purchasing.SupplierInvoice[]; nextCursor: string | null }> {
    return this.uow.read(ctx, async (db) => {
      const after = decodeCursor(query.cursor, 2);
      const rows = await sql<{ id: string; created_at: Date }>`
        SELECT i.id, i.created_at FROM purchasing.supplier_invoices i
        WHERE true
          ${query.status ? sql`AND i.status = ${query.status}` : sql``}
          ${query.supplierId ? sql`AND i.supplier_id = ${query.supplierId}::uuid` : sql``}
          ${query.dueOnly ? sql`AND i.status IN ('VALIDATED','PARTIALLY_PAID')` : sql``}
          ${after ? sql`AND (i.created_at, i.id) < (${after[0]}::timestamptz, ${after[1]}::uuid)` : sql``}
        ORDER BY i.created_at DESC, i.id DESC
        LIMIT ${query.limit + 1}`.execute(db);
      const page = rows.rows.slice(0, query.limit);
      const items = await this.loadInvoices({ db }, page.map((r) => r.id));
      const last = page[page.length - 1];
      return { items, nextCursor: rows.rows.length > query.limit && last ? encodeCursor([last.created_at.toISOString(), last.id]) : null };
    });
  }

  invoice(ctx: RequestContext, id: string): Promise<Purchasing.SupplierInvoice> {
    return this.uow.read(ctx, async (db) => {
      const [invoice] = await this.loadInvoices({ db }, [id]);
      if (!invoice) throw notFound('supplier_invoice');
      return invoice;
    });
  }

  createInvoice(ctx: RequestContext, body: Purchasing.CreateSupplierInvoiceBody): Promise<Purchasing.SupplierInvoice> {
    assertAccountant(ctx);
    return this.uow.run(ctx, { reason: 'Saisie d’une facture fournisseur' }, async (tx) => {
      const supplier = await tx.db.selectFrom('purchasing.suppliers').select(['id', 'payment_terms_days']).where('id', '=', body.supplierId).executeTakeFirst();
      if (!supplier) throw new AppError('INVALID_REFERENCE', undefined, { field: 'supplierId' });
      const duplicate = await tx.db
        .selectFrom('purchasing.supplier_invoices')
        .select('id')
        .where('supplier_id', '=', body.supplierId)
        .where('number', '=', body.number)
        .executeTakeFirst();
      if (duplicate) throw new AppError('CONFLICT', 'Facture déjà saisie pour ce fournisseur', { field: 'number' });
      if (body.receiptIds.length) {
        const receipts = await sql<{ id: string; supplier_id: string; status: string; invoiced: boolean }>`
          SELECT r.id, r.supplier_id, r.status,
                 EXISTS (SELECT 1 FROM purchasing.supplier_invoice_receipts sir JOIN purchasing.supplier_invoices si ON si.id = sir.supplier_invoice_id
                         WHERE sir.receipt_id = r.id AND si.status <> 'CANCELLED') AS invoiced
          FROM purchasing.goods_receipts r WHERE r.id = ANY(${body.receiptIds}::uuid[])`.execute(tx.db);
        if (receipts.rows.length !== body.receiptIds.length) throw new AppError('INVALID_REFERENCE', undefined, { field: 'receiptIds' });
        for (const r of receipts.rows) {
          if (r.supplier_id !== body.supplierId || r.status !== 'VALIDATED') throw new AppError('BUSINESS_RULE_VIOLATED', 'Réception non validée ou d’un autre fournisseur', { receiptId: r.id });
          if (r.invoiced) throw new AppError('CONFLICT', 'Réception déjà rapprochée d’une autre facture', { receiptId: r.id });
        }
      }
      const due = body.dueDate ?? new Date(Date.parse(body.invoiceDate) + supplier.payment_terms_days * 86_400_000).toISOString().slice(0, 10);
      const row = await tx.db
        .insertInto('purchasing.supplier_invoices')
        .values({ company_id: ctx.companyId!, supplier_id: body.supplierId, number: body.number, invoice_date: body.invoiceDate, due_date: due, total: body.total, status: 'RECEIVED' })
        .returning('id')
        .executeTakeFirstOrThrow();
      if (body.receiptIds.length) {
        await tx.db.insertInto('purchasing.supplier_invoice_receipts').values(body.receiptIds.map((receiptId) => ({ supplier_invoice_id: row.id, receipt_id: receiptId }))).execute();
      }
      const [invoice] = await this.loadInvoices(tx, [row.id]);
      return invoice!;
    });
  }

  /** Validation : un écart avec les réceptions au-delà de 1 DA exige un motif (inscrit à l'audit). */
  validateInvoice(ctx: RequestContext, id: string, body: Purchasing.ValidateInvoiceBody): Promise<Purchasing.SupplierInvoice> {
    assertAccountant(ctx);
    return this.uow.run(ctx, { reason: body.reason ?? 'Validation de la facture fournisseur' }, async (tx) => {
      await this.lockInvoice(tx, id, ['RECEIVED', 'DISPUTED']);
      const [invoice] = await this.loadInvoices(tx, [id]);
      if (invoice!.receipts.length === 0) throw new AppError('BUSINESS_RULE_VIOLATED', 'Rapprochez au moins une réception avant de valider');
      if (new Decimal(invoice!.matchGap).abs().gt(MATCH_TOLERANCE) && !body.reason) {
        throw new AppError('APPROVAL_REQUIRED', `Écart de ${invoice!.matchGap} DA avec les réceptions : motif obligatoire`, { gap: invoice!.matchGap });
      }
      await tx.db.updateTable('purchasing.supplier_invoices').set({ status: 'VALIDATED' }).where('id', '=', id).execute();
      const [updated] = await this.loadInvoices(tx, [id]);
      return updated!;
    });
  }

  setInvoiceStatus(ctx: RequestContext, id: string, status: 'DISPUTED' | 'CANCELLED', reason: string): Promise<Purchasing.SupplierInvoice> {
    assertAccountant(ctx);
    return this.uow.run(ctx, { reason }, async (tx) => {
      await this.lockInvoice(tx, id, status === 'DISPUTED' ? ['RECEIVED', 'VALIDATED'] : ['RECEIVED', 'DISPUTED', 'VALIDATED']);
      const engaged = await sql<{ n: number }>`
        SELECT count(*)::int AS n FROM finance.payment_allocations a JOIN finance.payments p ON p.id = a.payment_id
        WHERE a.supplier_invoice_id = ${id}::uuid AND p.status IN ('PENDING','CONFIRMED')`.execute(tx.db);
      if ((engaged.rows[0]?.n ?? 0) > 0) throw new AppError('BUSINESS_RULE_VIOLATED', 'Un paiement est engagé sur cette facture');
      await tx.db.updateTable('purchasing.supplier_invoices').set({ status }).where('id', '=', id).execute();
      const [updated] = await this.loadInvoices(tx, [id]);
      return updated!;
    });
  }

  private async lockInvoice(tx: TxContext, id: string, allowed: string[]) {
    const head = await tx.db.selectFrom('purchasing.supplier_invoices').select(['id', 'status']).where('id', '=', id).forUpdate().executeTakeFirst();
    if (!head) throw notFound('supplier_invoice');
    if (!allowed.includes(head.status)) throw new AppError('INVALID_TRANSITION', undefined, { status: head.status });
    return head;
  }

  private async loadInvoices(tx: Pick<TxContext, 'db'>, ids: string[]): Promise<Purchasing.SupplierInvoice[]> {
    if (ids.length === 0) return [];
    const heads = await sql<{
      id: string; number: string; supplier_id: string; supplier_name: string; invoice_date: string; due_date: string | null; total: string; paid: string;
      status: Purchasing.SupplierInvoice['status']; created_at: Date;
    }>`
      SELECT i.id, i.number, i.supplier_id, s.name AS supplier_name, i.invoice_date::text, i.due_date::text, i.total::text, i.status, i.created_at,
             (SELECT coalesce(sum(a.amount), 0)::text FROM finance.payment_allocations a JOIN finance.payments p ON p.id = a.payment_id
              WHERE a.supplier_invoice_id = i.id AND p.status = 'CONFIRMED') AS paid
      FROM purchasing.supplier_invoices i JOIN purchasing.suppliers s ON s.id = i.supplier_id
      WHERE i.id = ANY(${ids}::uuid[])`.execute(tx.db);
    const receipts = await sql<{ invoice_id: string; id: string; number: string; value: string }>`
      SELECT sir.supplier_invoice_id AS invoice_id, r.id, r.number,
             (coalesce((SELECT sum(x.quantity_base * x.unit_cost_base * (1 + coalesce(pl.tax_rate, 0) / 100))
                        FROM purchasing.goods_receipt_lines x LEFT JOIN purchasing.purchase_order_lines pl ON pl.id = x.po_line_id
                        WHERE x.receipt_id = r.id), 0)
              + coalesce((SELECT sum(c.amount) FROM purchasing.landed_costs c WHERE c.receipt_id = r.id AND c.supplier_id = r.supplier_id), 0))::numeric(14,2)::text AS value
      FROM purchasing.supplier_invoice_receipts sir JOIN purchasing.goods_receipts r ON r.id = sir.receipt_id
      WHERE sir.supplier_invoice_id = ANY(${ids}::uuid[])
      ORDER BY r.number`.execute(tx.db);
    const order = new Map(ids.map((id, i) => [id, i]));
    return heads.rows
      .sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0))
      .map((h) => {
        const linked = receipts.rows.filter((r) => r.invoice_id === h.id);
        const value = linked.reduce((s, r) => s.plus(r.value), new Decimal(0));
        const paid = new Decimal(h.paid);
        return {
          id: h.id,
          number: h.number,
          supplierId: h.supplier_id,
          supplierName: h.supplier_name,
          invoiceDate: h.invoice_date,
          dueDate: h.due_date,
          total: new Decimal(h.total).toFixed(2),
          paid: paid.toFixed(2),
          remaining: new Decimal(h.total).minus(paid).toFixed(2),
          status: h.status,
          receipts: linked.map((r) => ({ id: r.id, number: r.number, value: r.value })),
          receiptsValue: value.toFixed(2),
          matchGap: new Decimal(h.total).minus(value).toFixed(2),
          createdAt: h.created_at.toISOString(),
        };
      });
  }

  // ------------------------------------------------------------------ paiements

  payments(ctx: RequestContext, query: Purchasing.SupplierPaymentListQuery): Promise<{ items: Purchasing.SupplierPayment[]; nextCursor: string | null }> {
    return this.uow.read(ctx, async (db) => {
      const after = decodeCursor(query.cursor, 2);
      const rows = await sql<{ id: string; created_at: Date }>`
        SELECT p.id, p.created_at FROM finance.payments p
        WHERE p.party_type = 'SUPPLIER' AND p.direction = 'OUT'
          ${query.status ? sql`AND p.status = ${query.status}` : sql``}
          ${query.supplierId ? sql`AND p.supplier_id = ${query.supplierId}::uuid` : sql``}
          ${after ? sql`AND (p.created_at, p.id) < (${after[0]}::timestamptz, ${after[1]}::uuid)` : sql``}
        ORDER BY p.created_at DESC, p.id DESC
        LIMIT ${query.limit + 1}`.execute(db);
      const page = rows.rows.slice(0, query.limit);
      const items = await this.loadPayments({ db }, page.map((r) => r.id));
      const last = page[page.length - 1];
      return { items, nextCursor: rows.rows.length > query.limit && last ? encodeCursor([last.created_at.toISOString(), last.id]) : null };
    });
  }

  createPayment(ctx: RequestContext, body: Purchasing.CreateSupplierPaymentBody, idempotencyKey: string): Promise<Purchasing.SupplierPayment> {
    return this.uow.run(ctx, { idempotency: { key: idempotencyKey, scope: 'purchasing.payment', request: body }, reason: 'Préparation d’un paiement fournisseur' }, async (tx) => {
      const account = await this.finance.account(tx, body.cashAccountId);
      if (!account || account.status !== 'ACTIVE') throw new AppError('INVALID_REFERENCE', undefined, { field: 'cashAccountId' });
      if (account.type === 'POS_DRAWER' || account.type === 'DISTRIBUTOR_WALLET') {
        throw new AppError('BUSINESS_RULE_VIOLATED', 'Un fournisseur se paie depuis un coffre ou une banque, jamais depuis une caisse ou un portefeuille');
      }
      assertAllowedInBranch(ctx, 'payments.record', account.branch_id);
      if (body.method === 'CASH' && account.type === 'BANK') throw new AppError('BUSINESS_RULE_VIOLATED', 'Un paiement en espèces sort d’un coffre');
      const ids = body.allocations.map((a) => a.invoiceId);
      if (new Set(ids).size !== ids.length) throw new AppError('VALIDATION_FAILED', undefined, { errors: [{ path: 'body.allocations', message: 'Facture en double', code: 'invalid' }] });
      const invoices = await sql<{ id: string; supplier_id: string; status: string; open: string }>`
        SELECT i.id, i.supplier_id, i.status,
               (i.total - coalesce((SELECT sum(a.amount) FROM finance.payment_allocations a JOIN finance.payments p ON p.id = a.payment_id
                                    WHERE a.supplier_invoice_id = i.id AND p.status IN ('PENDING','CONFIRMED')), 0))::text AS open
        FROM purchasing.supplier_invoices i WHERE i.id = ANY(${ids}::uuid[]) FOR UPDATE OF i`.execute(tx.db);
      const byId = new Map(invoices.rows.map((i) => [i.id, i]));
      for (const [index, a] of body.allocations.entries()) {
        const invoice = byId.get(a.invoiceId);
        if (!invoice || invoice.supplier_id !== body.supplierId) throw new AppError('INVALID_REFERENCE', 'Facture d’un autre fournisseur', { field: `allocations.${index}.invoiceId` });
        if (!['VALIDATED', 'PARTIALLY_PAID'].includes(invoice.status)) throw new AppError('BUSINESS_RULE_VIOLATED', 'Seule une facture validée se paie', { field: `allocations.${index}.invoiceId` });
        if (new Decimal(a.amount).gt(invoice.open)) {
          throw new AppError('PAYMENT_OVER_ALLOCATED', `Montant supérieur au reste à payer (${new Decimal(invoice.open).toFixed(2)} DA, paiements en attente compris)`, { field: `allocations.${index}.amount` });
        }
      }
      const created = await this.finance.createSupplierPayment(tx, {
        supplierId: body.supplierId,
        cashAccountId: body.cashAccountId,
        method: body.method,
        reference: body.reference ?? null,
        idempotencyKey: `supplier-payment:${idempotencyKey}`,
        allocations: body.allocations.map((a) => ({ supplierInvoiceId: a.invoiceId, amount: Money.of(a.amount) })),
      });
      const [payment] = await this.loadPayments(tx, [created.id]);
      return payment!;
    });
  }

  /** Approbation (autre personne) : sortie de trésorerie et statut des factures ; ou refus. */
  decidePayment(ctx: RequestContext, id: string, body: Purchasing.DecidePaymentBody): Promise<Purchasing.SupplierPayment> {
    const userId = requireUserId(ctx);
    return this.uow.run(ctx, { reason: body.reason }, async (tx) => {
      const payment = await tx.db
        .selectFrom('finance.payments')
        .select(['id', 'status', 'created_by', 'cash_account_id', 'party_type'])
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (!payment || payment.party_type !== 'SUPPLIER') throw notFound('payment');
      if (payment.status !== 'PENDING') throw new AppError('INVALID_TRANSITION', undefined, { status: payment.status });
      const account = await this.finance.account(tx, payment.cash_account_id);
      assertAllowedInBranch(ctx, 'payments.approve', account?.branch_id ?? null);
      if (payment.created_by === userId) throw new AppError('SEGREGATION_OF_DUTIES');
      if (!body.approve) {
        await this.finance.cancelPayment(tx, id);
      } else {
        await this.finance.confirmOutgoing(tx, id);
        await sql`
          UPDATE purchasing.supplier_invoices i
          SET status = CASE WHEN paid.amount >= i.total THEN 'PAID' ELSE 'PARTIALLY_PAID' END
          FROM (SELECT a.supplier_invoice_id, sum(a.amount) AS amount
                FROM finance.payment_allocations a JOIN finance.payments p ON p.id = a.payment_id
                WHERE p.status = 'CONFIRMED' AND a.supplier_invoice_id IN (SELECT supplier_invoice_id FROM finance.payment_allocations WHERE payment_id = ${id}::uuid)
                GROUP BY a.supplier_invoice_id) paid
          WHERE i.id = paid.supplier_invoice_id`.execute(tx.db);
      }
      const [loaded] = await this.loadPayments(tx, [id]);
      return loaded!;
    });
  }

  private async loadPayments(tx: Pick<TxContext, 'db'>, ids: string[]): Promise<Purchasing.SupplierPayment[]> {
    if (ids.length === 0) return [];
    const heads = await sql<{
      id: string; number: string; supplier_id: string; supplier_name: string; method: string; amount: string; status: string; cash_account_id: string; account_name: string;
      reference: string | null; created_by: string | null; created_name: string; created_at: Date;
    }>`
      SELECT p.id, p.number, p.supplier_id, s.name AS supplier_name, p.method, p.amount::text, p.status, p.cash_account_id, a.name AS account_name,
             p.reference, p.created_by, CASE WHEN u.id IS NULL THEN '—' ELSE ${userLabel('u')} END AS created_name, p.created_at
      FROM finance.payments p
      JOIN purchasing.suppliers s ON s.id = p.supplier_id
      JOIN finance.cash_accounts a ON a.id = p.cash_account_id
      LEFT JOIN core.users u ON u.id = p.created_by
      WHERE p.id = ANY(${ids}::uuid[])`.execute(tx.db);
    const allocations = await sql<{ payment_id: string; invoice_id: string; invoice_number: string; amount: string }>`
      SELECT a.payment_id, a.supplier_invoice_id AS invoice_id, i.number AS invoice_number, a.amount::text
      FROM finance.payment_allocations a JOIN purchasing.supplier_invoices i ON i.id = a.supplier_invoice_id
      WHERE a.payment_id = ANY(${ids}::uuid[])`.execute(tx.db);
    const order = new Map(ids.map((id, i) => [id, i]));
    return heads.rows
      .sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0))
      .map((h) => ({
        id: h.id,
        number: h.number,
        supplierId: h.supplier_id,
        supplierName: h.supplier_name,
        method: h.method,
        amount: h.amount,
        status: h.status,
        cashAccountId: h.cash_account_id,
        cashAccountName: h.account_name,
        reference: h.reference,
        createdBy: h.created_by,
        createdByName: h.created_name,
        createdAt: h.created_at.toISOString(),
        allocations: allocations.rows.filter((a) => a.payment_id === h.id).map((a) => ({ invoiceId: a.invoice_id, invoiceNumber: a.invoice_number, amount: a.amount })),
      }));
  }
}

/** Facturation fournisseur : acheteur (purchasing.manage) ou comptable (payments.record). */
function assertAccountant(ctx: RequestContext): void {
  if (!ctx.grants.hasAnywhere('purchasing.manage') && !ctx.grants.hasAnywhere('payments.record')) throw new AppError('FORBIDDEN');
}
