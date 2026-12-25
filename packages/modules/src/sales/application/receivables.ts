import { Injectable } from '@nestjs/common';
import type { Sales } from '@erp/contracts';
import { AppError, Decimal, Money, newId, Quantity, type RequestContext } from '@erp/kernel';
import { sql } from 'kysely';
import { FinanceApi } from '../../finance';
import { assertAllowed, assertAllowedInBranch, decodeCursor, DocumentNumbering, encodeCursor, likePattern, notFound, type TxContext, UnitOfWork } from '../../platform';
import { refreshPaymentStatus } from './order-money';
import { SalesApi } from './sales-api';

/**
 * Créances clients (cadrage §5.5 et §5.6) : factures et avoirs immuables, reste à
 * payer, encaissements affectés aux factures, relevé avec soldes cumulés et balance
 * âgée, adresses de livraison. Le registre client (insertion seule) est la source du
 * solde ; le plafond de crédit s'y applique.
 */
@Injectable()
export class Receivables {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly numbering: DocumentNumbering,
    private readonly finance: FinanceApi,
    private readonly sales: SalesApi,
  ) {}

  // ------------------------------------------------------------------ factures

  invoices(ctx: RequestContext, query: Sales.InvoiceListQuery): Promise<{ items: Sales.InvoiceSummary[]; nextCursor: string | null }> {
    const branches = ctx.grants.branchesFor('sales.read');
    return this.uow.read(ctx, async (db) => {
      if (branches !== '*' && branches.length === 0) return { items: [], nextCursor: null };
      const after = decodeCursor(query.cursor, 2);
      const rows = await sql<{ id: string; created_at: Date }>`
        SELECT i.id, i.created_at FROM sales.invoices i
        LEFT JOIN sales.orders o ON o.id = coalesce(i.order_id, (SELECT x.order_id FROM sales.invoices x WHERE x.id = i.original_invoice_id))
        LEFT JOIN sales.customers c ON c.id = i.customer_id
        WHERE i.status <> 'DRAFT'
          ${branches === '*' ? sql`` : sql`AND (o.branch_id IS NULL OR o.branch_id = ANY(${branches as string[]}::uuid[]))`}
          ${query.type ? sql`AND i.type = ${query.type}` : sql``}
          ${query.customerId ? sql`AND i.customer_id = ${query.customerId}::uuid` : sql``}
          ${query.search ? sql`AND (i.number ILIKE ${likePattern(query.search)} OR c.display_name ILIKE ${likePattern(query.search)} OR o.number ILIKE ${likePattern(query.search)})` : sql``}
          ${query.unpaid ? sql`AND i.type = 'INVOICE' AND i.status = 'ISSUED' AND ${remainingExpr()} > 0` : sql``}
          ${after ? sql`AND (i.created_at, i.id) < (${after[0]}::timestamptz, ${after[1]}::uuid)` : sql``}
        ORDER BY i.created_at DESC, i.id DESC
        LIMIT ${query.limit + 1}`.execute(db);
      const page = rows.rows.slice(0, query.limit);
      const items = await this.loadInvoices({ db }, page.map((r) => r.id));
      const last = page[page.length - 1];
      return { items, nextCursor: rows.rows.length > query.limit && last ? encodeCursor([last.created_at.toISOString(), last.id]) : null };
    });
  }

  invoice(ctx: RequestContext, id: string): Promise<Sales.InvoiceDetail> {
    return this.uow.read(ctx, async (db) => {
      const [summary] = await this.loadInvoices({ db }, [id]);
      if (!summary) throw notFound('invoice');
      const head = await db.selectFrom('sales.invoices').select(['series', 'chain_hash', 'customer_snapshot']).where('id', '=', id).executeTakeFirstOrThrow();
      const lines = await sql<{ id: string; order_line_id: string | null; description: string; quantity: string; unit_price: string; tax_rate: string; line_total: string; credited: string }>`
        SELECT l.id, l.order_line_id, l.description, l.quantity::text, l.unit_price::text, l.tax_rate::text, l.line_total::text,
               coalesce((SELECT sum(cl.quantity) FROM sales.invoice_lines cl JOIN sales.invoices cn ON cn.id = cl.invoice_id
                         WHERE cn.original_invoice_id = l.invoice_id AND cn.status = 'ISSUED' AND cl.order_line_id IS NOT DISTINCT FROM l.order_line_id
                           AND cl.description = l.description), 0)::text AS credited
        FROM sales.invoice_lines l WHERE l.invoice_id = ${id}::uuid ORDER BY l.created_at, l.id`.execute(db);
      const notes = await db
        .selectFrom('sales.invoices')
        .select(['id', 'number', 'grand_total', sql<string>`issue_date::text`.as('issue_date')])
        .where('original_invoice_id', '=', id)
        .where('status', '=', 'ISSUED')
        .orderBy('created_at')
        .execute();
      const payments = await sql<{ id: string; number: string; method: string; amount: string; created_at: Date }>`
        SELECT p.id, p.number, p.method, a.amount::text, p.created_at FROM finance.payment_allocations a JOIN finance.payments p ON p.id = a.payment_id
        WHERE p.status = 'CONFIRMED' AND (a.invoice_id = ${id}::uuid OR (a.order_id IS NOT NULL AND a.order_id = (SELECT order_id FROM sales.invoices WHERE id = ${id}::uuid)))
        ORDER BY p.created_at`.execute(db);
      return {
        ...summary,
        series: head.series,
        chainHash: head.chain_hash,
        customerSnapshot: (head.customer_snapshot ?? {}) as Record<string, unknown>,
        lines: lines.rows.map((l) => ({
          id: l.id,
          orderLineId: l.order_line_id,
          description: l.description,
          quantity: Quantity.of(l.quantity).toString(),
          unitPrice: Money.of(l.unit_price).toString(),
          taxRate: l.tax_rate,
          lineTotal: Money.of(l.line_total).toString(),
          credited: Quantity.of(l.credited).toString(),
        })),
        creditNotes: notes.map((n) => ({ id: n.id, number: n.number, grandTotal: Money.of(n.grand_total).toString(), issueDate: n.issue_date })),
        payments: payments.rows.map((p) => ({ id: p.id, number: p.number, method: p.method, amount: Money.of(p.amount).toString(), createdAt: p.created_at.toISOString() })),
      };
    });
  }

  /** Avoir manuel sur une facture (geste commercial, erreur de prix) : quantités par ligne, motif. */
  creditNote(ctx: RequestContext, invoiceId: string, body: Sales.CreditNoteBody): Promise<Sales.InvoiceDetail> {
    return this.uow
      .run(ctx, { reason: body.reason }, async (tx) => {
        const scope = await tx.db
          .selectFrom('sales.invoices as i')
          .leftJoin('sales.orders as o', 'o.id', 'i.order_id')
          .select(['o.branch_id', 'o.store_id'])
          .where('i.id', '=', invoiceId)
          .executeTakeFirst();
        if (!scope) throw notFound('invoice');
        assertAllowed(ctx, 'invoices.issue', { branchId: scope.branch_id, storeId: scope.store_id });
        await issueCreditNote(tx, this.numbering, this.sales, invoiceId, body.lines, {});
      })
      .then(() => this.invoice(ctx, invoiceId));
  }

  async loadInvoices(tx: Pick<TxContext, 'db'>, ids: string[]): Promise<Sales.InvoiceSummary[]> {
    if (ids.length === 0) return [];
    const rows = await sql<{
      id: string; number: string | null; type: 'INVOICE' | 'CREDIT_NOTE'; status: string; issue_date: string; due_date: string | null; order_id: string | null; order_number: string | null;
      customer_id: string | null; customer_name: string | null; original_number: string | null; subtotal: string; tax_total: string; stamp_duty: string; grand_total: string;
      paid: string; credited: string;
    }>`
      SELECT i.id, i.number, i.type, i.status, i.issue_date::text,
             (SELECT e.due_date::text FROM sales.customer_ledger_entries e WHERE e.source_type = 'INVOICE' AND e.source_id = i.id LIMIT 1) AS due_date,
             i.order_id, o.number AS order_number, i.customer_id, c.display_name AS customer_name, oi.number AS original_number,
             i.subtotal::text, i.tax_total::text, i.stamp_duty::text, i.grand_total::text,
             ${paidExpr()}::text AS paid, ${creditedExpr()}::text AS credited
      FROM sales.invoices i
      LEFT JOIN sales.orders o ON o.id = i.order_id
      LEFT JOIN sales.customers c ON c.id = i.customer_id
      LEFT JOIN sales.invoices oi ON oi.id = i.original_invoice_id
      WHERE i.id = ANY(${ids}::uuid[])`.execute(tx.db);
    const order = new Map(ids.map((id, i) => [id, i]));
    return rows.rows
      .sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0))
      .map((r) => {
        const isInvoice = r.type === 'INVOICE';
        const remaining = isInvoice ? new Decimal(r.grand_total).minus(r.paid).minus(r.credited) : new Decimal(0);
        return {
          id: r.id,
          number: r.number,
          type: r.type,
          status: r.status,
          issueDate: r.issue_date,
          dueDate: r.due_date,
          orderId: r.order_id,
          orderNumber: r.order_number,
          customerId: r.customer_id,
          customerName: r.customer_name,
          originalInvoiceNumber: r.original_number,
          subtotal: Money.of(r.subtotal).toString(),
          taxTotal: Money.of(r.tax_total).toString(),
          stampDuty: Money.of(r.stamp_duty).toString(),
          grandTotal: Money.of(r.grand_total).toString(),
          paid: Money.of(isInvoice ? r.paid : '0').toString(),
          credited: Money.of(isInvoice ? r.credited : '0').toString(),
          remaining: remaining.toFixed(2),
        };
      });
  }

  // ------------------------------------------------------------------ encaissements

  payments(ctx: RequestContext, query: Sales.CustomerPaymentListQuery): Promise<{ items: Sales.CustomerPayment[]; nextCursor: string | null }> {
    return this.uow.read(ctx, async (db) => {
      const after = decodeCursor(query.cursor, 2);
      const rows = await sql<{ id: string; created_at: Date }>`
        SELECT p.id, p.created_at FROM finance.payments p
        WHERE p.party_type = 'CUSTOMER' AND p.direction = 'IN' AND p.status = 'CONFIRMED'
          ${query.customerId ? sql`AND p.customer_id = ${query.customerId}::uuid` : sql``}
          ${after ? sql`AND (p.created_at, p.id) < (${after[0]}::timestamptz, ${after[1]}::uuid)` : sql``}
        ORDER BY p.created_at DESC, p.id DESC
        LIMIT ${query.limit + 1}`.execute(db);
      const page = rows.rows.slice(0, query.limit);
      const items = await this.loadPayments({ db }, page.map((r) => r.id));
      const last = page[page.length - 1];
      return { items, nextCursor: rows.rows.length > query.limit && last ? encodeCursor([last.created_at.toISOString(), last.id]) : null };
    });
  }

  /** Règlement client affecté aux factures : registre crédité, statut de paiement des commandes mis à jour. */
  recordPayment(ctx: RequestContext, body: Sales.CustomerPaymentBody, idempotencyKey: string): Promise<Sales.CustomerPayment> {
    return this.uow.run(ctx, { idempotency: { key: idempotencyKey, scope: 'sales.customer_payment', request: body }, reason: 'Encaissement client' }, async (tx) => {
      const account = await this.finance.account(tx, body.cashAccountId);
      if (!account || account.status !== 'ACTIVE' || !['SAFE', 'BANK'].includes(account.type)) {
        throw new AppError('INVALID_REFERENCE', 'Encaissement sur un coffre ou une banque (les caisses encaissent en caisse)', { field: 'cashAccountId' });
      }
      assertAllowedInBranch(ctx, 'payments.record', account.branch_id);
      if (body.method === 'CASH' && account.type === 'BANK') throw new AppError('BUSINESS_RULE_VIOLATED', 'Des espèces entrent dans un coffre');
      const ids = body.allocations.map((a) => a.invoiceId);
      if (new Set(ids).size !== ids.length) throw new AppError('VALIDATION_FAILED', undefined, { errors: [{ path: 'body.allocations', message: 'Facture en double', code: 'invalid' }] });
      await this.sales.lockBalanceAndCheckCredit(tx, body.customerId, Money.zero());
      const open = await sql<{ id: string; customer_id: string | null; type: string; status: string; order_id: string | null; remaining: string }>`
        SELECT i.id, i.customer_id, i.type, i.status, i.order_id, ${remainingExpr()}::text AS remaining
        FROM sales.invoices i WHERE i.id = ANY(${ids}::uuid[])`.execute(tx.db);
      const byId = new Map(open.rows.map((r) => [r.id, r]));
      for (const [index, a] of body.allocations.entries()) {
        const inv = byId.get(a.invoiceId);
        if (!inv || inv.customer_id !== body.customerId || inv.type !== 'INVOICE' || inv.status !== 'ISSUED') {
          throw new AppError('INVALID_REFERENCE', 'Facture émise de ce client attendue', { field: `allocations.${index}.invoiceId` });
        }
        if (new Decimal(a.amount).gt(inv.remaining)) {
          throw new AppError('PAYMENT_OVER_ALLOCATED', `Montant supérieur au reste à payer (${new Decimal(inv.remaining).toFixed(2)} DA)`, { field: `allocations.${index}.amount` });
        }
      }
      const payment = await this.finance.recordCustomerPayment(tx, {
        customerId: body.customerId,
        cashAccountId: body.cashAccountId,
        method: body.method,
        reference: body.reference ?? null,
        idempotencyKey: `customer-payment:${idempotencyKey}`,
        series: 'ENC',
        allocations: body.allocations.map((a) => ({ invoiceId: a.invoiceId, amount: Money.of(a.amount) })),
      });
      await this.sales.postLedger(tx, [{ customerId: body.customerId, type: 'PAYMENT', credit: payment.amount, sourceType: 'PAYMENT', sourceId: payment.id }]);
      for (const orderId of new Set(open.rows.map((r) => r.order_id).filter((x): x is string => !!x))) await refreshPaymentStatus(tx, orderId);
      const [loaded] = await this.loadPayments(tx, [payment.id]);
      return loaded!;
    });
  }

  private async loadPayments(tx: Pick<TxContext, 'db'>, ids: string[]): Promise<Sales.CustomerPayment[]> {
    if (ids.length === 0) return [];
    const heads = await sql<{ id: string; number: string; customer_id: string; customer_name: string; method: string; amount: string; account_name: string; reference: string | null; created_at: Date; created_name: string }>`
      SELECT p.id, p.number, p.customer_id, c.display_name AS customer_name, p.method, p.amount::text, a.name AS account_name, p.reference, p.created_at,
             coalesce(u.email, u.phone, '—') AS created_name
      FROM finance.payments p JOIN sales.customers c ON c.id = p.customer_id JOIN finance.cash_accounts a ON a.id = p.cash_account_id
      LEFT JOIN core.users u ON u.id = p.created_by
      WHERE p.id = ANY(${ids}::uuid[])`.execute(tx.db);
    const allocations = await sql<{ payment_id: string; invoice_id: string | null; invoice_number: string | null; order_number: string | null; amount: string }>`
      SELECT a.payment_id, a.invoice_id, i.number AS invoice_number, o.number AS order_number, a.amount::text
      FROM finance.payment_allocations a LEFT JOIN sales.invoices i ON i.id = a.invoice_id LEFT JOIN sales.orders o ON o.id = coalesce(a.order_id, i.order_id)
      WHERE a.payment_id = ANY(${ids}::uuid[])`.execute(tx.db);
    const order = new Map(ids.map((id, i) => [id, i]));
    return heads.rows
      .sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0))
      .map((h) => ({
        id: h.id,
        number: h.number,
        customerId: h.customer_id,
        customerName: h.customer_name,
        method: h.method,
        amount: Money.of(h.amount).toString(),
        cashAccountName: h.account_name,
        reference: h.reference,
        createdAt: h.created_at.toISOString(),
        createdByName: h.created_name,
        allocations: allocations.rows
          .filter((a) => a.payment_id === h.id)
          .map((a) => ({ invoiceId: a.invoice_id, invoiceNumber: a.invoice_number, orderNumber: a.order_number, amount: Money.of(a.amount).toString() })),
      }));
  }

  // ------------------------------------------------------------------ relevé et adresses

  statement(ctx: RequestContext, customerId: string, query: Sales.StatementQuery): Promise<Sales.Statement> {
    return this.uow.read(ctx, async (db) => {
      const customer = await db.selectFrom('sales.customers').select(['id', 'display_name']).where('id', '=', customerId).executeTakeFirst();
      if (!customer) throw notFound('customer');
      const to = query.to ?? new Date().toISOString().slice(0, 10);
      const from = query.from ?? new Date(Date.now() - 90 * 86_400_000).toISOString().slice(0, 10);
      const opening = await sql<{ balance: string }>`
        SELECT coalesce(sum(debit - credit), 0)::text AS balance FROM sales.customer_ledger_entries
        WHERE customer_id = ${customerId}::uuid AND entry_at < ${from}::date`.execute(db);
      const entries = await sql<{ id: string; entry_at: Date; type: string; debit: string; credit: string; due_date: string | null; reference: string | null }>`
        SELECT e.id, e.entry_at, e.type, e.debit::text, e.credit::text, e.due_date::text,
               CASE e.source_type
                 WHEN 'INVOICE' THEN (SELECT i.number FROM sales.invoices i WHERE i.id = e.source_id)
                 WHEN 'CREDIT_NOTE' THEN (SELECT i.number FROM sales.invoices i WHERE i.id = e.source_id)
                 WHEN 'ORDER' THEN (SELECT o.number FROM sales.orders o WHERE o.id = e.source_id)
                 WHEN 'PAYMENT' THEN (SELECT p.number FROM finance.payments p WHERE p.id = e.source_id)
                 WHEN 'REFUND' THEN (SELECT p.number FROM finance.payments p WHERE p.id = e.source_id)
               END AS reference
        FROM sales.customer_ledger_entries e
        WHERE e.customer_id = ${customerId}::uuid AND e.entry_at >= ${from}::date AND e.entry_at < ${to}::date + 1
        ORDER BY e.entry_at, e.id`.execute(db);
      let balance = new Decimal(opening.rows[0]?.balance ?? '0');
      const out = entries.rows.map((e) => {
        balance = balance.plus(e.debit).minus(e.credit);
        return {
          id: e.id,
          at: e.entry_at.toISOString(),
          type: e.type,
          reference: e.reference,
          debit: Money.of(e.debit).toString(),
          credit: Money.of(e.credit).toString(),
          balance: balance.toFixed(2),
          dueDate: e.due_date,
        };
      });
      const aging = await sql<{ not_due: string; d30: string; d60: string; d90: string; over90: string }>`
        WITH open AS (
          SELECT ${remainingExpr()} AS remaining,
                 current_date - coalesce((SELECT e.due_date FROM sales.customer_ledger_entries e WHERE e.source_type = 'INVOICE' AND e.source_id = i.id LIMIT 1), i.issue_date) AS late
          FROM sales.invoices i WHERE i.customer_id = ${customerId}::uuid AND i.type = 'INVOICE' AND i.status = 'ISSUED')
        SELECT coalesce(sum(remaining) FILTER (WHERE late <= 0), 0)::numeric(14,2)::text AS not_due,
               coalesce(sum(remaining) FILTER (WHERE late BETWEEN 1 AND 30), 0)::numeric(14,2)::text AS d30,
               coalesce(sum(remaining) FILTER (WHERE late BETWEEN 31 AND 60), 0)::numeric(14,2)::text AS d60,
               coalesce(sum(remaining) FILTER (WHERE late BETWEEN 61 AND 90), 0)::numeric(14,2)::text AS d90,
               coalesce(sum(remaining) FILTER (WHERE late > 90), 0)::numeric(14,2)::text AS over90
        FROM open WHERE remaining > 0`.execute(db);
      const a = aging.rows[0]!;
      return {
        customerId,
        customerName: customer.display_name,
        from,
        to,
        openingBalance: new Decimal(opening.rows[0]?.balance ?? '0').toFixed(2),
        closingBalance: balance.toFixed(2),
        entries: out,
        aging: { notDue: a.not_due, d30: a.d30, d60: a.d60, d90: a.d90, over90: a.over90 },
      };
    });
  }

  addresses(ctx: RequestContext, customerId: string): Promise<Sales.CustomerAddress[]> {
    return this.uow.read(ctx, async (db) => {
      const rows = await db
        .selectFrom('sales.customer_addresses')
        .select(['id', 'label', 'wilaya_code', 'commune', 'address_line', 'phone', 'is_default'])
        .select([sql<number | null>`ST_Y(geo::geometry)`.as('lat'), sql<number | null>`ST_X(geo::geometry)`.as('lng')])
        .where('customer_id', '=', customerId)
        .orderBy('is_default', 'desc')
        .orderBy('created_at')
        .execute();
      return rows.map((r) => ({
        id: r.id,
        label: r.label,
        wilayaCode: r.wilaya_code,
        commune: r.commune,
        addressLine: r.address_line,
        phone: r.phone,
        isDefault: r.is_default,
        location: r.lat !== null && r.lng !== null ? { lat: Number(r.lat), lng: Number(r.lng) } : null,
      }));
    });
  }

  addAddress(ctx: RequestContext, customerId: string, body: Sales.CreateAddressBody): Promise<Sales.CustomerAddress[]> {
    return this.uow
      .run(ctx, { reason: 'Adresse client' }, async (tx) => {
        const customer = await tx.db.selectFrom('sales.customers').select('id').where('id', '=', customerId).executeTakeFirst();
        if (!customer) throw notFound('customer');
        if (body.isDefault) await tx.db.updateTable('sales.customer_addresses').set({ is_default: false }).where('customer_id', '=', customerId).execute();
        await tx.db
          .insertInto('sales.customer_addresses')
          .values({
            id: newId(),
            customer_id: customerId,
            label: body.label ?? 'Adresse',
            wilaya_code: body.wilayaCode,
            commune: body.commune,
            address_line: body.addressLine,
            phone: body.phone ?? null,
            is_default: body.isDefault,
            geo: body.location ? sql<string>`ST_SetSRID(ST_MakePoint(${body.location.lng}, ${body.location.lat}), 4326)::geography` : null,
          })
          .execute();
      })
      .then(() => this.addresses(ctx, customerId));
  }

  removeAddress(ctx: RequestContext, customerId: string, addressId: string): Promise<Sales.CustomerAddress[]> {
    return this.uow
      .run(ctx, { reason: 'Suppression d’une adresse client' }, async (tx) => {
        const used = await sql<{ n: number }>`SELECT count(*)::int AS n FROM sales.orders WHERE shipping_snapshot->>'addressId' = ${addressId}`.execute(tx.db);
        if ((used.rows[0]?.n ?? 0) > 0) throw new AppError('BUSINESS_RULE_VIOLATED', 'Adresse utilisée par une commande : elle reste dans son historique (copie figée), mais ne peut être supprimée');
        await tx.db.deleteFrom('sales.customer_addresses').where('id', '=', addressId).where('customer_id', '=', customerId).execute();
      })
      .then(() => this.addresses(ctx, customerId));
  }
}

/** Encaissé sur une facture : affectations confirmées à la facture ou à sa commande (ventes en caisse). */
function paidExpr() {
  return sql`(SELECT coalesce(sum(a.amount), 0) FROM finance.payment_allocations a JOIN finance.payments p ON p.id = a.payment_id
              WHERE p.status = 'CONFIRMED' AND p.direction = 'IN' AND (a.invoice_id = i.id OR (i.order_id IS NOT NULL AND a.order_id = i.order_id)))`;
}
function creditedExpr() {
  return sql`(SELECT coalesce(sum(cn.grand_total), 0) FROM sales.invoices cn WHERE cn.original_invoice_id = i.id AND cn.type = 'CREDIT_NOTE' AND cn.status = 'ISSUED')`;
}
function remainingExpr() {
  return sql`(i.grand_total - ${paidExpr()} - ${creditedExpr()})`;
}

/**
 * Émission d'un avoir sur une facture : lignes au prorata des quantités (prix, TVA
 * et mode HT/TTC de la facture d'origine), plafonnées au non encore crédité ;
 * numéro légal en dernier ; registre client crédité. Renvoie l'avoir.
 */
export async function issueCreditNote(
  tx: TxContext,
  numbering: DocumentNumbering,
  sales: SalesApi,
  invoiceId: string,
  lines: ReadonlyArray<{ invoiceLineId: string; quantity: string }>,
  extraSnapshot: Record<string, unknown>,
): Promise<{ id: string; number: string; total: Money }> {
  const invoice = await sql<{ id: string; type: string; status: string; customer_id: string | null; order_id: string | null; series: string | null; customer_snapshot: Record<string, unknown>; ttc: boolean }>`
    SELECT i.id, i.type, i.status, i.customer_id, i.order_id, i.series, i.customer_snapshot,
           coalesce((SELECT pl.prices_include_tax FROM sales.orders o JOIN catalog.price_lists pl ON pl.id = o.price_list_id WHERE o.id = i.order_id), true) AS ttc
    FROM sales.invoices i WHERE i.id = ${invoiceId}::uuid FOR UPDATE OF i`.execute(tx.db);
  const inv = invoice.rows[0];
  if (!inv) throw notFound('invoice');
  if (inv.type !== 'INVOICE' || inv.status !== 'ISSUED') throw new AppError('BUSINESS_RULE_VIOLATED', 'Un avoir se fait sur une facture émise');
  const source = await sql<{ id: string; order_line_id: string | null; description: string; quantity: string; unit_price: string; tax_rate: string; line_total: string; credited: string }>`
    SELECT l.id, l.order_line_id, l.description, l.quantity::text, l.unit_price::text, l.tax_rate::text, l.line_total::text,
           coalesce((SELECT sum(cl.quantity) FROM sales.invoice_lines cl JOIN sales.invoices cn ON cn.id = cl.invoice_id
                     WHERE cn.original_invoice_id = l.invoice_id AND cn.status = 'ISSUED' AND cl.order_line_id IS NOT DISTINCT FROM l.order_line_id
                       AND cl.description = l.description), 0)::text AS credited
    FROM sales.invoice_lines l WHERE l.invoice_id = ${invoiceId}::uuid`.execute(tx.db);
  const byId = new Map(source.rows.map((l) => [l.id, l]));
  let base = new Decimal(0);
  let tax = new Decimal(0);
  const values = lines.map((req, index) => {
    const l = byId.get(req.invoiceLineId);
    if (!l) throw new AppError('INVALID_REFERENCE', undefined, { field: `lines.${index}.invoiceLineId` });
    const qty = new Decimal(req.quantity);
    if (qty.gt(new Decimal(l.quantity).minus(l.credited))) throw new AppError('BUSINESS_RULE_VIOLATED', `Quantité supérieure au non crédité pour « ${l.description} »`, { field: `lines.${index}.quantity` });
    const total = new Decimal(l.line_total).times(qty).dividedBy(l.quantity).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    const rate = new Decimal(l.tax_rate).dividedBy(100);
    const lineBase = inv.ttc ? total.dividedBy(rate.plus(1)).toDecimalPlaces(2, Decimal.ROUND_HALF_UP) : total;
    const lineTax = inv.ttc ? total.minus(lineBase) : total.times(rate).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    base = base.plus(lineBase);
    tax = tax.plus(lineTax);
    return { order_line_id: l.order_line_id, description: l.description, quantity: qty.toFixed(3), unit_price: l.unit_price, tax_rate: l.tax_rate, line_total: total.toFixed(2) };
  });
  const grand = base.plus(tax);
  const id = newId();
  await tx.db
    .insertInto('sales.invoices')
    .values({
      id,
      company_id: tx.ctx.companyId!,
      type: 'CREDIT_NOTE',
      order_id: inv.order_id,
      customer_id: inv.customer_id,
      original_invoice_id: inv.id,
      customer_snapshot: JSON.stringify({ ...inv.customer_snapshot, ...extraSnapshot }),
      subtotal: base.toFixed(2),
      tax_total: tax.toFixed(2),
      stamp_duty: '0',
      grand_total: grand.toFixed(2),
      status: 'DRAFT',
      series: inv.series,
    })
    .execute();
  await tx.db.insertInto('sales.invoice_lines').values(values.map((v) => ({ ...v, invoice_id: id }))).execute();
  const number = await numbering.next(tx, 'CREDIT_NOTE', inv.series ?? 'SIEGE');
  await tx.db.updateTable('sales.invoices').set({ status: 'ISSUED', number }).where('id', '=', id).execute();
  const total = Money.of(grand.toFixed(2));
  if (inv.customer_id) {
    await sales.lockBalanceAndCheckCredit(tx, inv.customer_id, Money.zero());
    await sales.postLedger(tx, [{ customerId: inv.customer_id, type: 'CREDIT_NOTE', credit: total, sourceType: 'CREDIT_NOTE', sourceId: id }]);
  }
  tx.outbox.publish('sales.invoice.issued', { invoiceId: id, orderId: inv.order_id, number }, { aggregateId: id });
  if (inv.order_id) await refreshPaymentStatus(tx, inv.order_id);
  return { id, number, total };
}
