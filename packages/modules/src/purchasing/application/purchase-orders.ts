import { Injectable } from '@nestjs/common';
import type { Purchasing } from '@erp/contracts';
import { AppError, Decimal, Quantity, type RequestContext, requireUserId } from '@erp/kernel';
import { sql } from 'kysely';
import { assertAllowed, decodeCursor, DocumentNumbering, encodeCursor, likePattern, notFound, type TxContext, UnitOfWork } from '../../platform';
import { productName, userLabel } from './shared';

type Status = Purchasing.PurchaseOrder['status'];

/**
 * Fournisseurs et commandes fournisseurs (cadrage §5.4) : brouillon → soumise →
 * approuvée par une autre personne (purchasing.approve) → envoyée → reçue
 * partiellement ou totalement (par les réceptions) → clôturée. Les transitions
 * sont contrôlées par la base (core.is_allowed_transition).
 */
@Injectable()
export class PurchaseOrders {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly numbering: DocumentNumbering,
  ) {}

  // ------------------------------------------------------------------ fournisseurs

  suppliers(ctx: RequestContext, query: Purchasing.SupplierListQuery): Promise<{ items: Purchasing.Supplier[]; nextCursor: string | null }> {
    return this.uow.read(ctx, async (db) => {
      const after = decodeCursor(query.cursor, 2);
      const rows = await sql<SupplierRow>`
        ${supplierSelect()}
        WHERE s.company_id = ${ctx.companyId}::uuid
          ${query.status ? sql`AND s.status = ${query.status}` : sql``}
          ${query.search ? sql`AND (s.name ILIKE ${likePattern(query.search)} OR s.code ILIKE ${likePattern(query.search)} OR s.nif ILIKE ${likePattern(query.search)})` : sql``}
          ${after ? sql`AND (s.name, s.id) > (${after[0]}, ${after[1]}::uuid)` : sql``}
        ORDER BY s.name, s.id
        LIMIT ${query.limit + 1}`.execute(db);
      const page = rows.rows.slice(0, query.limit);
      const last = page[page.length - 1];
      return { items: page.map(mapSupplier), nextCursor: rows.rows.length > query.limit && last ? encodeCursor([last.name, last.id]) : null };
    });
  }

  supplier(ctx: RequestContext, id: string): Promise<Purchasing.Supplier> {
    return this.uow.read(ctx, async (db) => this.loadSupplier({ db }, id));
  }

  createSupplier(ctx: RequestContext, body: Purchasing.CreateSupplierBody): Promise<Purchasing.Supplier> {
    return this.uow.run(ctx, { reason: 'Création d’un fournisseur' }, async (tx) => {
      const exists = await tx.db.selectFrom('purchasing.suppliers').select('id').where('code', '=', body.code).executeTakeFirst();
      if (exists) throw new AppError('CONFLICT', 'Code fournisseur déjà utilisé', { field: 'code' });
      const row = await tx.db
        .insertInto('purchasing.suppliers')
        .values({
          company_id: ctx.companyId!,
          code: body.code,
          name: body.name,
          nif: body.nif ?? null,
          nis: body.nis ?? null,
          rc: body.rc ?? null,
          country: body.country ?? 'DZ',
          currency_code: body.currencyCode ?? 'DZD',
          payment_terms_days: body.paymentTermsDays ?? 0,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      return this.loadSupplier(tx, row.id);
    });
  }

  updateSupplier(ctx: RequestContext, id: string, body: Purchasing.UpdateSupplierBody & { reason?: string }): Promise<Purchasing.Supplier> {
    return this.uow.run(ctx, { reason: body.status ? `Statut fournisseur : ${body.status}` : 'Modification du fournisseur' }, async (tx) => {
      const set: Record<string, unknown> = {};
      if (body.name !== undefined) set.name = body.name;
      if (body.nif !== undefined) set.nif = body.nif;
      if (body.nis !== undefined) set.nis = body.nis;
      if (body.rc !== undefined) set.rc = body.rc;
      if (body.country !== undefined) set.country = body.country;
      if (body.currencyCode !== undefined) set.currency_code = body.currencyCode;
      if (body.paymentTermsDays !== undefined) set.payment_terms_days = body.paymentTermsDays;
      if (body.status !== undefined) set.status = body.status;
      if (Object.keys(set).length === 0) return this.loadSupplier(tx, id);
      const updated = await tx.db.updateTable('purchasing.suppliers').set(set).where('id', '=', id).executeTakeFirst();
      if (Number(updated.numUpdatedRows) === 0) throw notFound('supplier');
      return this.loadSupplier(tx, id);
    });
  }

  private async loadSupplier(tx: Pick<TxContext, 'db'>, id: string): Promise<Purchasing.Supplier> {
    const rows = await sql<SupplierRow>`${supplierSelect()} WHERE s.id = ${id}::uuid`.execute(tx.db);
    const row = rows.rows[0];
    if (!row) throw notFound('supplier');
    return mapSupplier(row);
  }

  // ------------------------------------------------------------------ commandes

  list(ctx: RequestContext, query: Purchasing.PoListQuery): Promise<{ items: Purchasing.PurchaseOrder[]; nextCursor: string | null }> {
    const branches = ctx.grants.branchesFor('purchasing.read');
    return this.uow.read(ctx, async (db) => {
      if (branches !== '*' && branches.length === 0) return { items: [], nextCursor: null };
      const after = decodeCursor(query.cursor, 2);
      const rows = await sql<{ id: string; created_at: Date }>`
        SELECT po.id, po.created_at FROM purchasing.purchase_orders po
        JOIN purchasing.suppliers s ON s.id = po.supplier_id
        WHERE true
          ${branches === '*' ? sql`` : sql`AND po.branch_id = ANY(${branches as string[]}::uuid[])`}
          ${query.status ? sql`AND po.status = ${query.status}` : sql``}
          ${query.supplierId ? sql`AND po.supplier_id = ${query.supplierId}::uuid` : sql``}
          ${query.search ? sql`AND (po.number ILIKE ${likePattern(query.search)} OR s.name ILIKE ${likePattern(query.search)})` : sql``}
          ${after ? sql`AND (po.created_at, po.id) < (${after[0]}::timestamptz, ${after[1]}::uuid)` : sql``}
        ORDER BY po.created_at DESC, po.id DESC
        LIMIT ${query.limit + 1}`.execute(db);
      const page = rows.rows.slice(0, query.limit);
      const items = await this.loadMany({ db, ctx }, page.map((r) => r.id), false);
      const last = page[page.length - 1];
      return { items, nextCursor: rows.rows.length > query.limit && last ? encodeCursor([last.created_at.toISOString(), last.id]) : null };
    });
  }

  get(ctx: RequestContext, id: string): Promise<Purchasing.PurchaseOrder> {
    return this.uow.read(ctx, async (db) => {
      const [po] = await this.loadMany({ db, ctx }, [id], true);
      if (!po || !ctx.grants.allows('purchasing.read', { branchId: po.branchId })) throw notFound('purchase_order');
      return po;
    });
  }

  create(ctx: RequestContext, body: Purchasing.CreatePoBody): Promise<Purchasing.PurchaseOrder> {
    return this.uow.run(ctx, { reason: 'Création d’une commande fournisseur' }, async (tx) => {
      assertAllowed(ctx, 'purchasing.manage', { branchId: body.branchId });
      const supplier = await tx.db.selectFrom('purchasing.suppliers').select(['id', 'status']).where('id', '=', body.supplierId).executeTakeFirst();
      if (!supplier) throw new AppError('INVALID_REFERENCE', undefined, { field: 'supplierId' });
      if (supplier.status !== 'ACTIVE') throw new AppError('BUSINESS_RULE_VIOLATED', 'Fournisseur bloqué ou archivé');
      const branch = await tx.db.selectFrom('core.branches').select('code').where('id', '=', body.branchId).executeTakeFirst();
      if (!branch) throw new AppError('INVALID_REFERENCE', undefined, { field: 'branchId' });
      const number = await this.numbering.next(tx, 'PURCHASE_ORDER', branch.code);
      const row = await tx.db
        .insertInto('purchasing.purchase_orders')
        .values({
          company_id: ctx.companyId!,
          branch_id: body.branchId,
          supplier_id: body.supplierId,
          number,
          currency_code: body.currencyCode,
          exchange_rate: body.exchangeRate,
          expected_date: body.expectedDate ?? null,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.replaceLines(tx, row.id, body.lines);
      return this.reload(tx, row.id);
    });
  }

  update(ctx: RequestContext, id: string, version: number, body: Purchasing.UpdatePoBody): Promise<Purchasing.PurchaseOrder> {
    return this.uow.run(ctx, { reason: 'Modification d’une commande fournisseur' }, async (tx) => {
      const head = await this.lock(tx, id, ['DRAFT', 'REJECTED']);
      assertAllowed(ctx, 'purchasing.manage', { branchId: head.branch_id });
      if (head.version !== version) throw new AppError('VERSION_CONFLICT', undefined, { currentVersion: head.version });
      const set: Record<string, unknown> = {};
      if (body.expectedDate !== undefined) set.expected_date = body.expectedDate;
      if (body.exchangeRate !== undefined) set.exchange_rate = body.exchangeRate;
      if (Object.keys(set).length) await tx.db.updateTable('purchasing.purchase_orders').set(set).where('id', '=', id).execute();
      if (body.lines) await this.replaceLines(tx, id, body.lines);
      return this.reload(tx, id);
    });
  }

  /** Actions de circuit : soumettre, approuver (autre personne), refuser, repasser en brouillon, envoyer, annuler, clôturer. */
  act(ctx: RequestContext, id: string, action: Purchasing.PoActionBody & { action: 'submit' | 'approve' | 'reject' | 'redraft' | 'send' | 'cancel' | 'close' }): Promise<Purchasing.PurchaseOrder> {
    const userId = requireUserId(ctx);
    const needsReason = ['reject', 'cancel', 'close'].includes(action.action);
    if (needsReason && !action.reason) {
      throw new AppError('VALIDATION_FAILED', undefined, { errors: [{ path: 'body.reason', message: 'Motif obligatoire', code: 'invalid' }] });
    }
    return this.uow.run(ctx, { reason: action.reason ?? `Commande fournisseur : ${action.action}` }, async (tx) => {
      const rules: Record<typeof action.action, { from: Status[]; to: Status; permission: string }> = {
        submit: { from: ['DRAFT'], to: 'SUBMITTED', permission: 'purchasing.manage' },
        approve: { from: ['SUBMITTED'], to: 'APPROVED', permission: 'purchasing.approve' },
        reject: { from: ['SUBMITTED'], to: 'REJECTED', permission: 'purchasing.approve' },
        redraft: { from: ['SUBMITTED', 'REJECTED'], to: 'DRAFT', permission: 'purchasing.manage' },
        send: { from: ['APPROVED'], to: 'SENT', permission: 'purchasing.manage' },
        cancel: { from: ['DRAFT', 'APPROVED', 'SENT'], to: 'CANCELLED', permission: 'purchasing.manage' },
        close: { from: ['PARTIALLY_RECEIVED', 'RECEIVED'], to: 'CLOSED', permission: 'purchasing.manage' },
      };
      const rule = rules[action.action];
      const head = await this.lock(tx, id, rule.from);
      assertAllowed(ctx, rule.permission, { branchId: head.branch_id });
      if ((action.action === 'approve' || action.action === 'reject') && head.created_by === userId) throw new AppError('SEGREGATION_OF_DUTIES');
      if (action.action === 'cancel' && head.status !== 'DRAFT') {
        const received = await tx.db.selectFrom('purchasing.goods_receipts').select('id').where('purchase_order_id', '=', id).where('status', '=', 'VALIDATED').executeTakeFirst();
        if (received) throw new AppError('BUSINESS_RULE_VIOLATED', 'Commande déjà reçue en partie : clôturez-la au lieu de l’annuler');
      }
      await tx.db
        .updateTable('purchasing.purchase_orders')
        .set({ status: rule.to, ...(action.action === 'approve' ? { approved_by: userId } : {}), ...(action.action === 'redraft' ? { approved_by: null } : {}) })
        .where('id', '=', id)
        .execute();
      if (action.action === 'approve') tx.outbox.publish('purchasing.order.approved', { purchaseOrderId: id }, { aggregateId: id, branchId: head.branch_id });
      return this.reload(tx, id);
    });
  }

  /** Remplace les lignes d'un brouillon et recalcule les totaux (TVA du produit, unité d'achat de la variante). */
  private async replaceLines(tx: TxContext, poId: string, lines: Purchasing.CreatePoBody['lines']) {
    const seen = new Set<string>();
    for (const [index, l] of lines.entries()) {
      const key = `${l.variantId}/${l.productUnitId}`;
      if (seen.has(key)) throw new AppError('VALIDATION_FAILED', undefined, { errors: [{ path: `body.lines.${index}`, message: 'Article en double', code: 'invalid' }] });
      seen.add(key);
    }
    const refs = await sql<{ unit_id: string; variant_id: string; rate: string; status: string }>`
      SELECT pu.id AS unit_id, pu.variant_id, tr.rate::text, p.status
      FROM catalog.product_units pu
      JOIN catalog.product_variants v ON v.id = pu.variant_id
      JOIN catalog.products p ON p.id = v.product_id
      JOIN catalog.tax_rates tr ON tr.id = p.tax_rate_id
      WHERE pu.id = ANY(${lines.map((l) => l.productUnitId)}::uuid[])`.execute(tx.db);
    const byUnit = new Map(refs.rows.map((r) => [r.unit_id, r]));
    let subtotal = new Decimal(0);
    let tax = new Decimal(0);
    const values = lines.map((l, index) => {
      const ref = byUnit.get(l.productUnitId);
      if (!ref || ref.variant_id !== l.variantId) throw new AppError('INVALID_REFERENCE', 'Unité étrangère à l’article', { field: `lines.${index}.productUnitId` });
      if (ref.status !== 'ACTIVE') throw new AppError('BUSINESS_RULE_VIOLATED', 'Article inactif', { field: `lines.${index}.variantId` });
      const amount = new Decimal(l.quantity).times(l.unitPrice);
      subtotal = subtotal.plus(amount);
      tax = tax.plus(amount.times(ref.rate).dividedBy(100));
      return { purchase_order_id: poId, variant_id: l.variantId, product_unit_id: l.productUnitId, quantity: l.quantity, unit_price: l.unitPrice, tax_rate: ref.rate };
    });
    await tx.db.deleteFrom('purchasing.purchase_order_lines').where('purchase_order_id', '=', poId).execute();
    await tx.db.insertInto('purchasing.purchase_order_lines').values(values).execute();
    const sub = subtotal.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    const vat = tax.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    await tx.db
      .updateTable('purchasing.purchase_orders')
      .set({ subtotal: sub.toFixed(2), tax_total: vat.toFixed(2), grand_total: sub.plus(vat).toFixed(2) })
      .where('id', '=', poId)
      .execute();
  }

  private async lock(tx: TxContext, id: string, allowed: Status[]) {
    const head = await tx.db
      .selectFrom('purchasing.purchase_orders')
      .select(['id', 'status', 'branch_id', 'created_by', 'version'])
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst();
    if (!head) throw notFound('purchase_order');
    if (!allowed.includes(head.status as Status)) throw new AppError('INVALID_TRANSITION', undefined, { status: head.status });
    return head;
  }

  private async reload(tx: TxContext, id: string): Promise<Purchasing.PurchaseOrder> {
    const [po] = await this.loadMany(tx, [id], true);
    return po!;
  }

  async loadMany(tx: Pick<TxContext, 'db' | 'ctx'>, ids: string[], withLines: boolean): Promise<Purchasing.PurchaseOrder[]> {
    if (ids.length === 0) return [];
    const heads = await sql<{
      id: string; number: string; status: Status; branch_id: string; branch_name: string; supplier_id: string; supplier_name: string; currency_code: string;
      exchange_rate: string; expected_date: string | null; subtotal: string; tax_total: string; grand_total: string; created_by: string | null; created_name: string;
      approved_name: string | null; created_at: Date; version: number; line_count: number; ordered: string; received: string;
    }>`
      SELECT po.id, po.number, po.status, po.branch_id, b.name AS branch_name, po.supplier_id, s.name AS supplier_name, po.currency_code,
             po.exchange_rate::text, po.expected_date::text, po.subtotal::text, po.tax_total::text, po.grand_total::text, po.created_by,
             CASE WHEN uc.id IS NULL THEN '—' ELSE ${userLabel('uc')} END AS created_name,
             CASE WHEN ua.id IS NULL THEN NULL ELSE ${userLabel('ua')} END AS approved_name,
             po.created_at, po.version, x.line_count, x.ordered::text, x.received::text
      FROM purchasing.purchase_orders po
      JOIN core.branches b ON b.id = po.branch_id
      JOIN purchasing.suppliers s ON s.id = po.supplier_id
      LEFT JOIN core.users uc ON uc.id = po.created_by
      LEFT JOIN core.users ua ON ua.id = po.approved_by
      CROSS JOIN LATERAL (SELECT count(*)::int AS line_count, coalesce(sum(quantity), 0) AS ordered, coalesce(sum(least(qty_received, quantity)), 0) AS received
                          FROM purchasing.purchase_order_lines WHERE purchase_order_id = po.id) x
      WHERE po.id = ANY(${ids}::uuid[])`.execute(tx.db);
    const lines = withLines
      ? await sql<{
          id: string; po_id: string; variant_id: string; sku: string; name: string; product_unit_id: string; unit_code: string; factor: string; tracking: string;
          quantity: string; qty_received: string; unit_price: string; tax_rate: string;
        }>`
          SELECT l.id, l.purchase_order_id AS po_id, l.variant_id, v.sku, ${productName(tx.ctx)} AS name, l.product_unit_id, u.code AS unit_code,
                 pu.factor::text, p.tracking, l.quantity::text, l.qty_received::text, l.unit_price::text, l.tax_rate::text
          FROM purchasing.purchase_order_lines l
          JOIN catalog.product_variants v ON v.id = l.variant_id
          JOIN catalog.products p ON p.id = v.product_id
          JOIN catalog.product_units pu ON pu.id = l.product_unit_id
          JOIN catalog.units u ON u.id = pu.unit_id
          WHERE l.purchase_order_id = ANY(${ids}::uuid[])
          ORDER BY l.created_at, l.id`.execute(tx.db)
      : { rows: [] };
    const order = new Map(ids.map((id, i) => [id, i]));
    return heads.rows
      .sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0))
      .map((h) => ({
        id: h.id,
        number: h.number,
        status: h.status,
        branchId: h.branch_id,
        branchName: h.branch_name,
        supplierId: h.supplier_id,
        supplierName: h.supplier_name,
        currencyCode: h.currency_code,
        exchangeRate: h.exchange_rate,
        expectedDate: h.expected_date,
        subtotal: h.subtotal,
        taxTotal: h.tax_total,
        grandTotal: h.grand_total,
        createdBy: h.created_by,
        createdByName: h.created_name,
        approvedByName: h.approved_name,
        createdAt: h.created_at.toISOString(),
        version: h.version,
        lineCount: h.line_count,
        receivedPercent: Number(h.ordered) > 0 ? Math.round((Number(h.received) / Number(h.ordered)) * 100) : 0,
        lines: lines.rows
          .filter((l) => l.po_id === h.id)
          .map((l) => ({
            id: l.id,
            variantId: l.variant_id,
            sku: l.sku,
            name: l.name,
            productUnitId: l.product_unit_id,
            unitCode: l.unit_code,
            factor: l.factor,
            tracking: l.tracking,
            quantity: Quantity.of(l.quantity).toString(),
            qtyReceived: Quantity.of(l.qty_received).toString(),
            unitPrice: new Decimal(l.unit_price).toFixed(2, Decimal.ROUND_HALF_UP),
            taxRate: l.tax_rate,
            lineTotal: new Decimal(l.quantity).times(l.unit_price).toFixed(2, Decimal.ROUND_HALF_UP),
          })),
      }));
  }
}

interface SupplierRow {
  id: string; code: string; name: string; nif: string | null; nis: string | null; rc: string | null; country: string; currency_code: string;
  payment_terms_days: number; status: Purchasing.Supplier['status']; open_orders: number; balance_due: string; overdue: string; created_at: Date;
}

/** Fiche fournisseur avec ses commandes ouvertes et son encours (factures validées − paiements confirmés). */
function supplierSelect() {
  return sql`
    SELECT s.id, s.code, s.name, s.nif, s.nis, s.rc, s.country, s.currency_code, s.payment_terms_days, s.status, s.created_at,
           (SELECT count(*)::int FROM purchasing.purchase_orders po WHERE po.supplier_id = s.id AND po.status IN ('SUBMITTED','APPROVED','SENT','PARTIALLY_RECEIVED')) AS open_orders,
           coalesce(d.due, 0)::numeric(14,2)::text AS balance_due, coalesce(d.overdue, 0)::numeric(14,2)::text AS overdue
    FROM purchasing.suppliers s
    LEFT JOIN LATERAL (
      SELECT sum(i.total - coalesce(pa.paid, 0)) AS due,
             sum(i.total - coalesce(pa.paid, 0)) FILTER (WHERE i.due_date < current_date) AS overdue
      FROM purchasing.supplier_invoices i
      LEFT JOIN LATERAL (
        SELECT sum(a.amount) AS paid FROM finance.payment_allocations a JOIN finance.payments pm ON pm.id = a.payment_id
        WHERE a.supplier_invoice_id = i.id AND pm.status = 'CONFIRMED') pa ON true
      WHERE i.supplier_id = s.id AND i.status IN ('VALIDATED','PARTIALLY_PAID')) d ON true`;
}

function mapSupplier(r: SupplierRow): Purchasing.Supplier {
  return {
    id: r.id,
    code: r.code,
    name: r.name,
    nif: r.nif,
    nis: r.nis,
    rc: r.rc,
    country: r.country,
    currencyCode: r.currency_code,
    paymentTermsDays: r.payment_terms_days,
    status: r.status,
    openOrders: r.open_orders,
    balanceDue: r.balance_due,
    overdue: r.overdue,
    createdAt: r.created_at.toISOString(),
  };
}
