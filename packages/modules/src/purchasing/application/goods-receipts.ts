import { Injectable } from '@nestjs/common';
import type { Purchasing } from '@erp/contracts';
import { AppError, Decimal, Quantity, type RequestContext, requireUserId } from '@erp/kernel';
import { sql } from 'kysely';
import { InventoryApi } from '../../inventory';
import { assertAllowed, decodeCursor, DocumentNumbering, encodeCursor, notFound, type TxContext, UnitOfWork } from '../../platform';
import { productName, userLabel } from './shared';

const RECEIVABLE = ['APPROVED', 'SENT', 'PARTIALLY_RECEIVED'];
const RECEIVING_LOCATIONS = new Set(['WAREHOUSE', 'STORE']);

/**
 * Réceptions fournisseurs (cadrage §5.4 et §7.2) : saisie des quantités reçues par
 * ligne de commande (unité de la commande), lots et péremptions, frais d'approche
 * (douane, fret, transit, assurance) répartis à la valeur, à la quantité ou au poids.
 * La validation entre le stock depuis l'emplacement virtuel SUPPLIER au coût de revient
 * (prix d'achat converti en DZD + quote-part de frais par unité de base) : move_stock
 * recalcule le CMUP de l'emplacement. Recevoir plus que le reste à recevoir est refusé.
 */
@Injectable()
export class GoodsReceipts {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly numbering: DocumentNumbering,
    private readonly inventory: InventoryApi,
  ) {}

  list(ctx: RequestContext, query: Purchasing.ReceiptListQuery): Promise<{ items: Purchasing.GoodsReceipt[]; nextCursor: string | null }> {
    const branches = ctx.grants.branchesFor('purchasing.read');
    const stockBranches = ctx.grants.branchesFor('stock.read');
    return this.uow.read(ctx, async (db) => {
      const all = branches === '*' || stockBranches === '*' ? '*' : [...new Set([...branches, ...stockBranches])];
      if (all !== '*' && all.length === 0) return { items: [], nextCursor: null };
      const after = decodeCursor(query.cursor, 2);
      const rows = await sql<{ id: string; created_at: Date }>`
        SELECT r.id, r.created_at FROM purchasing.goods_receipts r
        JOIN inventory.stock_locations l ON l.id = r.location_id
        WHERE true
          ${all === '*' ? sql`` : sql`AND l.branch_id = ANY(${all}::uuid[])`}
          ${query.status ? sql`AND r.status = ${query.status}` : sql``}
          ${query.supplierId ? sql`AND r.supplier_id = ${query.supplierId}::uuid` : sql``}
          ${query.purchaseOrderId ? sql`AND r.purchase_order_id = ${query.purchaseOrderId}::uuid` : sql``}
          ${query.notInvoiced ? sql`AND r.status = 'VALIDATED' AND NOT EXISTS (SELECT 1 FROM purchasing.supplier_invoice_receipts sir JOIN purchasing.supplier_invoices si ON si.id = sir.supplier_invoice_id WHERE sir.receipt_id = r.id AND si.status <> 'CANCELLED')` : sql``}
          ${after ? sql`AND (r.created_at, r.id) < (${after[0]}::timestamptz, ${after[1]}::uuid)` : sql``}
        ORDER BY r.created_at DESC, r.id DESC
        LIMIT ${query.limit + 1}`.execute(db);
      const page = rows.rows.slice(0, query.limit);
      const items = await this.loadMany({ db, ctx }, page.map((r) => r.id), false);
      const last = page[page.length - 1];
      return { items, nextCursor: rows.rows.length > query.limit && last ? encodeCursor([last.created_at.toISOString(), last.id]) : null };
    });
  }

  get(ctx: RequestContext, id: string): Promise<Purchasing.GoodsReceipt> {
    return this.uow.read(ctx, async (db) => {
      const head = await sql<{ branch_id: string | null; store_id: string | null; warehouse_id: string | null }>`
        SELECT l.branch_id, l.store_id, l.warehouse_id FROM purchasing.goods_receipts r JOIN inventory.stock_locations l ON l.id = r.location_id WHERE r.id = ${id}::uuid`.execute(db);
      const scope = head.rows[0];
      if (!scope) throw notFound('goods_receipt');
      const target = { branchId: scope.branch_id, storeId: scope.store_id, warehouseId: scope.warehouse_id };
      if (!ctx.grants.allows('purchasing.read', target) && !ctx.grants.allows('stock.read', target)) throw notFound('goods_receipt');
      const [receipt] = await this.loadMany({ db, ctx }, [id], true);
      return receipt!;
    });
  }

  create(ctx: RequestContext, body: Purchasing.CreateReceiptBody): Promise<Purchasing.GoodsReceipt> {
    return this.uow.run(ctx, { reason: 'Saisie d’une réception fournisseur' }, async (tx) => {
      const po = await tx.db
        .selectFrom('purchasing.purchase_orders')
        .select(['id', 'status', 'branch_id', 'supplier_id', 'exchange_rate'])
        .where('id', '=', body.purchaseOrderId)
        .executeTakeFirst();
      if (!po) throw new AppError('INVALID_REFERENCE', undefined, { field: 'purchaseOrderId' });
      if (!RECEIVABLE.includes(po.status)) throw new AppError('BUSINESS_RULE_VIOLATED', 'La commande doit être approuvée pour être reçue', { status: po.status });
      const location = await this.location(tx, body.locationId);
      if (location.branch_id !== po.branch_id) throw new AppError('BUSINESS_RULE_VIOLATED', 'L’emplacement doit appartenir à l’agence de la commande');
      assertAllowed(ctx, 'stock.receive', { branchId: location.branch_id, storeId: location.store_id, warehouseId: location.warehouse_id });

      const poLines = await this.poLines(tx, po.id);
      const byId = new Map(poLines.map((l) => [l.id, l]));
      const values: Array<{ po_line_id: string; variant_id: string; batch_id: string | null; quantity_base: string; unit_cost_base: string }> = [];
      for (const [index, line] of body.lines.entries()) {
        const pl = byId.get(line.poLineId);
        if (!pl) throw new AppError('INVALID_REFERENCE', undefined, { field: `lines.${index}.poLineId` });
        const remaining = new Decimal(pl.quantity).minus(pl.qty_received);
        if (new Decimal(line.quantity).gt(remaining)) {
          throw new AppError('BUSINESS_RULE_VIOLATED', `Quantité supérieure au reste à recevoir (${Quantity.of(remaining).toString()}) pour ${pl.sku}`, { field: `lines.${index}.quantity` });
        }
        const batchId = await this.batch(tx, pl, line, po.supplier_id, index);
        values.push({
          po_line_id: pl.id,
          variant_id: pl.variant_id,
          batch_id: batchId,
          quantity_base: new Decimal(line.quantity).times(pl.factor).toFixed(3, Decimal.ROUND_HALF_UP),
          unit_cost_base: new Decimal(pl.unit_price).times(po.exchange_rate).dividedBy(pl.factor).toFixed(4, Decimal.ROUND_HALF_UP),
        });
      }
      const branch = await tx.db.selectFrom('core.branches').select('code').where('id', '=', po.branch_id).executeTakeFirstOrThrow();
      const number = await this.numbering.next(tx, 'GOODS_RECEIPT', branch.code);
      const row = await tx.db
        .insertInto('purchasing.goods_receipts')
        .values({ company_id: ctx.companyId!, purchase_order_id: po.id, supplier_id: po.supplier_id, location_id: location.id, number, status: 'DRAFT' })
        .returning('id')
        .executeTakeFirstOrThrow();
      await tx.db.insertInto('purchasing.goods_receipt_lines').values(values.map((v) => ({ ...v, receipt_id: row.id }))).execute();
      return this.reload(tx, row.id);
    });
  }

  addLandedCost(ctx: RequestContext, id: string, body: Purchasing.AddLandedCostBody): Promise<Purchasing.GoodsReceipt> {
    return this.uow.run(ctx, { reason: `Frais d’approche ${body.type}` }, async (tx) => {
      await this.lockDraft(tx, id);
      if (body.supplierId) {
        const supplier = await tx.db.selectFrom('purchasing.suppliers').select('id').where('id', '=', body.supplierId).executeTakeFirst();
        if (!supplier) throw new AppError('INVALID_REFERENCE', undefined, { field: 'supplierId' });
      }
      await tx.db
        .insertInto('purchasing.landed_costs')
        .values({ company_id: ctx.companyId!, receipt_id: id, type: body.type, amount: body.amount, allocation_method: body.allocationMethod, supplier_id: body.supplierId ?? null })
        .execute();
      return this.reload(tx, id);
    });
  }

  removeLandedCost(ctx: RequestContext, id: string, costId: string): Promise<Purchasing.GoodsReceipt> {
    return this.uow.run(ctx, { reason: 'Suppression d’un frais d’approche' }, async (tx) => {
      await this.lockDraft(tx, id);
      await tx.db.deleteFrom('purchasing.landed_costs').where('id', '=', costId).where('receipt_id', '=', id).execute();
      return this.reload(tx, id);
    });
  }

  /** Validation : répartition des frais, entrée en stock au coût de revient, mise à jour de la commande. */
  validate(ctx: RequestContext, id: string): Promise<Purchasing.GoodsReceipt> {
    const userId = requireUserId(ctx);
    return this.uow.run(ctx, { reason: 'Validation de la réception' }, async (tx) => {
      const head = await this.lockDraft(tx, id);
      const location = await this.location(tx, head.location_id);
      assertAllowed(ctx, 'stock.receive', { branchId: location.branch_id, storeId: location.store_id, warehouseId: location.warehouse_id });

      const lines = await sql<{ id: string; po_line_id: string | null; variant_id: string; batch_id: string | null; quantity_base: string; unit_cost_base: string; weight_kg: string | null }>`
        SELECT l.id, l.po_line_id, l.variant_id, l.batch_id, l.quantity_base::text, l.unit_cost_base::text, v.weight_kg::text
        FROM purchasing.goods_receipt_lines l JOIN catalog.product_variants v ON v.id = l.variant_id
        WHERE l.receipt_id = ${id}::uuid ORDER BY l.id`.execute(tx.db);
      const costs = await tx.db.selectFrom('purchasing.landed_costs').select(['amount', 'allocation_method']).where('receipt_id', '=', id).execute();
      const perUnit = allocateLandedCosts(
        lines.rows.map((l) => ({ quantity: new Decimal(l.quantity_base), value: new Decimal(l.quantity_base).times(l.unit_cost_base), weight: l.weight_kg === null ? null : new Decimal(l.weight_kg) })),
        costs.map((c) => ({ amount: new Decimal(c.amount), method: c.allocation_method as 'VALUE' | 'QTY' | 'WEIGHT' })),
      );

      // Re-contrôle du reste à recevoir sous verrou de la commande (deux réceptions concurrentes).
      const po = await tx.db.selectFrom('purchasing.purchase_orders').select(['id', 'status']).where('id', '=', head.purchase_order_id!).forUpdate().executeTakeFirstOrThrow();
      if (!RECEIVABLE.includes(po.status)) throw new AppError('BUSINESS_RULE_VIOLATED', 'La commande n’est plus réceptionnable', { status: po.status });
      const poLines = new Map((await this.poLines(tx, po.id)).map((l) => [l.id, l]));
      for (const [i, line] of lines.rows.entries()) {
        const pl = poLines.get(line.po_line_id!)!;
        const qtyLine = new Decimal(line.quantity_base).dividedBy(pl.factor);
        if (qtyLine.gt(new Decimal(pl.quantity).minus(pl.qty_received).plus('0.0005'))) {
          throw new AppError('BUSINESS_RULE_VIOLATED', `Reste à recevoir dépassé pour ${pl.sku} (autre réception validée entre-temps)`);
        }
        await tx.db
          .updateTable('purchasing.purchase_order_lines')
          .set({ qty_received: sql`least(quantity, qty_received + ${qtyLine.toFixed(3, Decimal.ROUND_HALF_UP)}::numeric)` })
          .where('id', '=', pl.id)
          .execute();
        await tx.db.updateTable('purchasing.goods_receipt_lines').set({ landed_cost_alloc: perUnit[i]!.toFixed(4) }).where('id', '=', line.id).execute();
      }

      const supplierLocation = await this.inventory.virtualLocation(tx, 'SUPPLIER');
      await this.inventory.move(tx, {
        from: supplierLocation,
        to: location.id,
        reason: 'RECEIPT',
        sourceType: 'GOODS_RECEIPT',
        sourceId: id,
        lines: lines.rows.map((l, i) => ({
          variantId: l.variant_id,
          batchId: l.batch_id,
          quantity: Quantity.of(l.quantity_base),
          unitCost: new Decimal(l.unit_cost_base).plus(perUnit[i]!).toFixed(4, Decimal.ROUND_HALF_UP),
        })),
      });

      await tx.db.updateTable('purchasing.goods_receipts').set({ status: 'VALIDATED', validated_by: userId, received_at: sql`now()` }).where('id', '=', id).execute();
      const remaining = await sql<{ n: number }>`
        SELECT count(*)::int AS n FROM purchasing.purchase_order_lines WHERE purchase_order_id = ${po.id}::uuid AND qty_received < quantity`.execute(tx.db);
      await tx.db
        .updateTable('purchasing.purchase_orders')
        .set({ status: (remaining.rows[0]?.n ?? 0) === 0 ? 'RECEIVED' : 'PARTIALLY_RECEIVED' })
        .where('id', '=', po.id)
        .execute();
      tx.outbox.publish('purchasing.receipt.validated', { receiptId: id, locationId: location.id }, { aggregateId: id, branchId: location.branch_id });
      return this.reload(tx, id);
    });
  }

  cancel(ctx: RequestContext, id: string, body: Purchasing.PoActionBody): Promise<Purchasing.GoodsReceipt> {
    return this.uow.run(ctx, { reason: body.reason ?? 'Annulation de la réception' }, async (tx) => {
      const head = await this.lockDraft(tx, id);
      const location = await this.location(tx, head.location_id);
      assertAllowed(ctx, 'stock.receive', { branchId: location.branch_id, storeId: location.store_id, warehouseId: location.warehouse_id });
      await tx.db.updateTable('purchasing.goods_receipts').set({ status: 'CANCELLED' }).where('id', '=', id).execute();
      return this.reload(tx, id);
    });
  }

  /** Lot de la ligne : obligatoire pour un article suivi par lot ; créé s'il n'existe pas encore. */
  private async batch(
    tx: TxContext,
    pl: { variant_id: string; tracking: string; sku: string },
    line: Purchasing.CreateReceiptBody['lines'][number],
    supplierId: string,
    index: number,
  ): Promise<string | null> {
    if (pl.tracking === 'NONE') return null;
    if (!line.batchNumber) throw new AppError('VALIDATION_FAILED', undefined, { errors: [{ path: `body.lines.${index}.batchNumber`, message: `Lot obligatoire pour ${pl.sku}`, code: 'invalid' }] });
    if (pl.tracking === 'BATCH_EXPIRY' && !line.expiryDate) {
      throw new AppError('VALIDATION_FAILED', undefined, { errors: [{ path: `body.lines.${index}.expiryDate`, message: `Péremption obligatoire pour ${pl.sku}`, code: 'invalid' }] });
    }
    const existing = await tx.db
      .selectFrom('inventory.product_batches')
      .select(['id', 'expiry_date'])
      .where('variant_id', '=', pl.variant_id)
      .where('batch_number', '=', line.batchNumber)
      .executeTakeFirst();
    if (existing) return existing.id;
    const created = await tx.db
      .insertInto('inventory.product_batches')
      .values({ variant_id: pl.variant_id, batch_number: line.batchNumber, expiry_date: line.expiryDate ?? null, supplier_id: supplierId })
      .returning('id')
      .executeTakeFirstOrThrow();
    return created.id;
  }

  private async poLines(tx: TxContext, poId: string) {
    const rows = await sql<{ id: string; variant_id: string; sku: string; tracking: string; quantity: string; qty_received: string; unit_price: string; factor: string }>`
      SELECT l.id, l.variant_id, v.sku, p.tracking, l.quantity::text, l.qty_received::text, l.unit_price::text, pu.factor::text
      FROM purchasing.purchase_order_lines l
      JOIN catalog.product_variants v ON v.id = l.variant_id
      JOIN catalog.products p ON p.id = v.product_id
      JOIN catalog.product_units pu ON pu.id = l.product_unit_id
      WHERE l.purchase_order_id = ${poId}::uuid`.execute(tx.db);
    return rows.rows;
  }

  private async location(tx: TxContext, id: string) {
    const location = await tx.db
      .selectFrom('inventory.stock_locations')
      .select(['id', 'type', 'status', 'branch_id', 'store_id', 'warehouse_id'])
      .where('id', '=', id)
      .executeTakeFirst();
    if (!location || location.status !== 'ACTIVE' || !RECEIVING_LOCATIONS.has(location.type)) {
      throw new AppError('INVALID_REFERENCE', 'Réception dans un dépôt ou un magasin actif uniquement', { field: 'locationId' });
    }
    return location;
  }

  private async lockDraft(tx: TxContext, id: string) {
    const head = await tx.db
      .selectFrom('purchasing.goods_receipts')
      .select(['id', 'status', 'location_id', 'purchase_order_id'])
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst();
    if (!head) throw notFound('goods_receipt');
    if (head.status !== 'DRAFT') throw new AppError('INVALID_TRANSITION', undefined, { status: head.status });
    return head;
  }

  private async reload(tx: TxContext, id: string): Promise<Purchasing.GoodsReceipt> {
    const [receipt] = await this.loadMany(tx, [id], true);
    return receipt!;
  }

  async loadMany(tx: Pick<TxContext, 'db' | 'ctx'>, ids: string[], withLines: boolean): Promise<Purchasing.GoodsReceipt[]> {
    if (ids.length === 0) return [];
    const heads = await sql<{
      id: string; number: string; status: Purchasing.GoodsReceipt['status']; po_id: string | null; po_number: string | null; supplier_id: string; supplier_name: string;
      location_id: string; location_code: string; received_at: Date; created_name: string; validated_name: string | null; goods_value: string; landed_total: string; invoiced: boolean;
    }>`
      SELECT r.id, r.number, r.status, r.purchase_order_id AS po_id, po.number AS po_number, r.supplier_id, s.name AS supplier_name,
             r.location_id, l.code AS location_code, r.received_at,
             CASE WHEN uc.id IS NULL THEN '—' ELSE ${userLabel('uc')} END AS created_name,
             CASE WHEN uv.id IS NULL THEN NULL ELSE ${userLabel('uv')} END AS validated_name,
             (SELECT coalesce(sum(x.quantity_base * x.unit_cost_base), 0)::numeric(14,2)::text FROM purchasing.goods_receipt_lines x WHERE x.receipt_id = r.id) AS goods_value,
             (SELECT coalesce(sum(c.amount), 0)::numeric(14,2)::text FROM purchasing.landed_costs c WHERE c.receipt_id = r.id) AS landed_total,
             EXISTS (SELECT 1 FROM purchasing.supplier_invoice_receipts sir JOIN purchasing.supplier_invoices si ON si.id = sir.supplier_invoice_id
                     WHERE sir.receipt_id = r.id AND si.status <> 'CANCELLED') AS invoiced
      FROM purchasing.goods_receipts r
      JOIN purchasing.suppliers s ON s.id = r.supplier_id
      JOIN inventory.stock_locations l ON l.id = r.location_id
      LEFT JOIN purchasing.purchase_orders po ON po.id = r.purchase_order_id
      LEFT JOIN core.users uc ON uc.id = r.created_by
      LEFT JOIN core.users uv ON uv.id = r.validated_by
      WHERE r.id = ANY(${ids}::uuid[])`.execute(tx.db);
    const lines = withLines
      ? await sql<{
          id: string; receipt_id: string; po_line_id: string | null; variant_id: string; sku: string; name: string; batch_id: string | null; batch_number: string | null;
          expiry_date: string | null; quantity_base: string; unit_cost_base: string; landed: string;
        }>`
          SELECT x.id, x.receipt_id, x.po_line_id, x.variant_id, v.sku, ${productName(tx.ctx)} AS name, x.batch_id, pb.batch_number, pb.expiry_date::text,
                 x.quantity_base::text, x.unit_cost_base::text, x.landed_cost_alloc::text AS landed
          FROM purchasing.goods_receipt_lines x
          JOIN catalog.product_variants v ON v.id = x.variant_id
          JOIN catalog.products p ON p.id = v.product_id
          LEFT JOIN inventory.product_batches pb ON pb.id = x.batch_id
          WHERE x.receipt_id = ANY(${ids}::uuid[])
          ORDER BY x.created_at, x.id`.execute(tx.db)
      : { rows: [] };
    const costs = withLines
      ? await sql<{ id: string; receipt_id: string; type: Purchasing.AddLandedCostBody['type']; amount: string; method: Purchasing.AddLandedCostBody['allocationMethod']; supplier_id: string | null; supplier_name: string | null }>`
          SELECT c.id, c.receipt_id, c.type, c.amount::text, c.allocation_method AS method, c.supplier_id, s.name AS supplier_name
          FROM purchasing.landed_costs c LEFT JOIN purchasing.suppliers s ON s.id = c.supplier_id
          WHERE c.receipt_id = ANY(${ids}::uuid[]) ORDER BY c.created_at`.execute(tx.db)
      : { rows: [] };
    const order = new Map(ids.map((id, i) => [id, i]));
    return heads.rows
      .sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0))
      .map((h) => ({
        id: h.id,
        number: h.number,
        status: h.status,
        purchaseOrderId: h.po_id,
        purchaseOrderNumber: h.po_number,
        supplierId: h.supplier_id,
        supplierName: h.supplier_name,
        locationId: h.location_id,
        locationCode: h.location_code,
        receivedAt: h.received_at.toISOString(),
        createdByName: h.created_name,
        validatedByName: h.validated_name,
        goodsValue: h.goods_value,
        landedTotal: h.landed_total,
        invoiced: h.invoiced,
        lines: lines.rows
          .filter((l) => l.receipt_id === h.id)
          .map((l) => {
            const total = new Decimal(l.unit_cost_base).plus(l.landed);
            return {
              id: l.id,
              poLineId: l.po_line_id,
              variantId: l.variant_id,
              sku: l.sku,
              name: l.name,
              batchId: l.batch_id,
              batchNumber: l.batch_number,
              expiryDate: l.expiry_date,
              quantityBase: Quantity.of(l.quantity_base).toString(),
              unitCostBase: new Decimal(l.unit_cost_base).toFixed(4),
              landedCostAlloc: new Decimal(l.landed).toFixed(4),
              totalUnitCost: total.toFixed(4),
              lineValue: total.times(l.quantity_base).toFixed(2, Decimal.ROUND_HALF_UP),
            };
          }),
        landedCosts: costs.rows
          .filter((c) => c.receipt_id === h.id)
          .map((c) => ({ id: c.id, type: c.type, amount: c.amount, allocationMethod: c.method, supplierId: c.supplier_id, supplierName: c.supplier_name })),
      }));
  }
}

/**
 * Répartition des frais d'approche, en coût par unité de base de chaque ligne.
 * Chaque frais a sa clé : valeur d'achat, quantité ou poids (variante sans poids : refus).
 */
export function allocateLandedCosts(
  lines: ReadonlyArray<{ quantity: Decimal; value: Decimal; weight: Decimal | null }>,
  costs: ReadonlyArray<{ amount: Decimal; method: 'VALUE' | 'QTY' | 'WEIGHT' }>,
): Decimal[] {
  const totals = lines.map(() => new Decimal(0));
  for (const cost of costs) {
    const keys = lines.map((l) => {
      if (cost.method === 'VALUE') return l.value;
      if (cost.method === 'QTY') return l.quantity;
      if (l.weight === null) throw new AppError('CONFIG_MISSING', 'Poids manquant sur un article : impossible de répartir au poids', { setting: 'catalog.product_variants.weight_kg' });
      return l.quantity.times(l.weight);
    });
    const sum = keys.reduce((a, k) => a.plus(k), new Decimal(0));
    if (sum.isZero()) throw new AppError('BUSINESS_RULE_VIOLATED', 'Base de répartition nulle pour un frais d’approche');
    keys.forEach((k, i) => {
      totals[i] = totals[i]!.plus(cost.amount.times(k).dividedBy(sum));
    });
  }
  return totals.map((t, i) => (lines[i]!.quantity.isZero() ? new Decimal(0) : t.dividedBy(lines[i]!.quantity).toDecimalPlaces(4, Decimal.ROUND_HALF_UP)));
}
