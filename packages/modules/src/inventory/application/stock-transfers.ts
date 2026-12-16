import { Injectable } from '@nestjs/common';
import type { Inventory } from '@erp/contracts';
import { AppError, Decimal, Quantity, type RequestContext, requireUserId } from '@erp/kernel';
import { sql } from 'kysely';
import { assertAllowed, decodeCursor, DocumentNumbering, encodeCursor, notFound, type TxContext, UnitOfWork } from '../../platform';
import { InventoryApi, type MoveLine } from './inventory-api';
import { assertPhysical, loadLocation, scopeOf, productName, transitLocation, userLabel } from './stock-locations';

type Status = Inventory.StockTransfer['status'];

/**
 * Transferts inter-emplacements (cadrage §7.2) : brouillon → validé → en transit → reçu.
 * L'expédition sort le stock de l'origine vers l'emplacement TRANSIT de l'agence ;
 * la réception l'entre à destination. Un manquant constaté à la réception sort du
 * transit vers l'emplacement virtuel ADJUSTMENT, avec un motif. Un transfert dans
 * la même agence peut être reçu directement après validation (origine → destination).
 * Toutes les écritures de stock passent par move_stock_many : coût d'origine conservé.
 */
@Injectable()
export class StockTransfers {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly numbering: DocumentNumbering,
    private readonly inventory: InventoryApi,
  ) {}

  list(ctx: RequestContext, query: Inventory.TransferListQuery): Promise<{ items: Inventory.StockTransfer[]; nextCursor: string | null }> {
    const branches = ctx.grants.branchesFor('stock.read');
    return this.uow.read(ctx, async (db) => {
      if (branches !== '*' && branches.length === 0) return { items: [], nextCursor: null };
      const after = decodeCursor(query.cursor, 2);
      const rows = await sql<{ id: string; created_at: Date }>`
        SELECT t.id, t.created_at
        FROM inventory.stock_transfers t
        JOIN inventory.stock_locations lf ON lf.id = t.from_location_id
        JOIN inventory.stock_locations lt ON lt.id = t.to_location_id
        WHERE true
          ${branches === '*' ? sql`` : sql`AND (lf.branch_id = ANY(${branches as string[]}::uuid[]) OR lt.branch_id = ANY(${branches as string[]}::uuid[]))`}
          ${query.status ? sql`AND t.status = ${query.status}` : sql``}
          ${query.locationId ? sql`AND (t.from_location_id = ${query.locationId}::uuid OR t.to_location_id = ${query.locationId}::uuid)` : sql``}
          ${after ? sql`AND (t.created_at, t.id) < (${after[0]}::timestamptz, ${after[1]}::uuid)` : sql``}
        ORDER BY t.created_at DESC, t.id DESC
        LIMIT ${query.limit + 1}`.execute(db);
      const page = rows.rows.slice(0, query.limit);
      const items = await this.loadMany({ db, ctx }, page.map((r) => r.id), false);
      const last = page[page.length - 1];
      return {
        items,
        nextCursor: rows.rows.length > query.limit && last ? encodeCursor([last.created_at.toISOString(), last.id]) : null,
      };
    });
  }

  get(ctx: RequestContext, id: string): Promise<Inventory.StockTransfer> {
    return this.uow.read(ctx, async (db) => {
      const scope = await sql<{ fb: string | null; fs: string | null; fw: string | null; tb: string | null; ts: string | null; tw: string | null }>`
        SELECT lf.branch_id AS fb, lf.store_id AS fs, lf.warehouse_id AS fw, lt.branch_id AS tb, lt.store_id AS ts, lt.warehouse_id AS tw
        FROM inventory.stock_transfers t
        JOIN inventory.stock_locations lf ON lf.id = t.from_location_id
        JOIN inventory.stock_locations lt ON lt.id = t.to_location_id
        WHERE t.id = ${id}::uuid`.execute(db);
      const branches = scope.rows[0];
      if (!branches || (!ctx.grants.allows('stock.read', { branchId: branches.fb, storeId: branches.fs, warehouseId: branches.fw }) && !ctx.grants.allows('stock.read', { branchId: branches.tb, storeId: branches.ts, warehouseId: branches.tw }))) {
        throw notFound('stock_transfer');
      }
      const [transfer] = await this.loadMany({ db, ctx }, [id], true);
      return transfer!;
    });
  }

  create(ctx: RequestContext, body: Inventory.CreateTransferBody): Promise<Inventory.StockTransfer> {
    const userId = requireUserId(ctx);
    return this.uow.run(ctx, { reason: 'Création d’un transfert' }, async (tx) => {
      const from = await loadLocation(tx, body.fromLocationId);
      const to = await loadLocation(tx, body.toLocationId);
      assertPhysical(from, 'fromLocationId');
      assertPhysical(to, 'toLocationId');
      assertAllowed(ctx, 'stock.transfer', scopeOf(from));
      await this.assertLines(tx, body.lines);

      const number = await this.numbering.next(tx, 'STOCK_TRANSFER', from.branch_code ?? 'SIEGE');
      const inserted = await tx.db
        .insertInto('inventory.stock_transfers')
        .values({ company_id: ctx.companyId!, number, type: 'INTERNAL', from_location_id: from.id, to_location_id: to.id, status: 'DRAFT', requested_by: userId })
        .returning('id')
        .executeTakeFirstOrThrow();
      await tx.db
        .insertInto('inventory.stock_transfer_lines')
        .values(body.lines.map((l) => ({ transfer_id: inserted.id, variant_id: l.variantId, batch_id: l.batchId ?? null, qty_sent: l.quantity })))
        .execute();
      return this.reload(tx, inserted.id);
    });
  }

  /** Validation : contrôle que le stock disponible à l'origine couvre chaque ligne. */
  validate(ctx: RequestContext, id: string): Promise<Inventory.StockTransfer> {
    const userId = requireUserId(ctx);
    return this.uow.run(ctx, { reason: 'Validation du transfert' }, async (tx) => {
      const head = await this.lock(tx, id, ['DRAFT']);
      const from = await loadLocation(tx, head.from_location_id);
      assertAllowed(ctx, 'stock.transfer', scopeOf(from));
      const transfer = await this.reload(tx, id);
      const short = transfer.lines.filter((l) => new Decimal(l.availableAtSource).lt(l.qtySent));
      if (short.length > 0) {
        throw new AppError('STOCK_INSUFFICIENT', undefined, {
          locationId: from.id,
          lines: short.map((l) => ({ sku: l.sku, requested: l.qtySent, available: l.availableAtSource })),
        });
      }
      await tx.db.updateTable('inventory.stock_transfers').set({ status: 'VALIDATED', validated_by: userId }).where('id', '=', id).execute();
      return this.reload(tx, id);
    });
  }

  /** Expédition : origine → transit, toutes les lignes ou aucune. */
  ship(ctx: RequestContext, id: string): Promise<Inventory.StockTransfer> {
    return this.uow.run(ctx, { reason: 'Expédition du transfert' }, async (tx) => {
      const head = await this.lock(tx, id, ['VALIDATED']);
      const from = await loadLocation(tx, head.from_location_id);
      assertAllowed(ctx, 'stock.transfer', scopeOf(from));
      const transit = await transitLocation(tx, from.branch_id);
      const lines = await this.rawLines(tx, id);
      await this.inventory.move(tx, {
        from: from.id,
        to: transit,
        reason: 'TRANSFER',
        sourceType: 'STOCK_TRANSFER',
        sourceId: id,
        lines: lines.map((l) => ({ variantId: l.variant_id, batchId: l.batch_id, quantity: Quantity.of(l.qty_sent) })),
      });
      await tx.db.updateTable('inventory.stock_transfers').set({ status: 'IN_TRANSIT', shipped_at: sql`now()` }).where('id', '=', id).execute();
      tx.outbox.publish('inventory.transfer.shipped', { transferId: id, fromLocationId: from.id, toLocationId: head.to_location_id }, { aggregateId: id, branchId: from.branch_id });
      return this.reload(tx, id);
    });
  }

  /**
   * Réception : la quantité reçue entre à destination ; un manquant sort du transit
   * vers ADJUSTMENT (motif obligatoire). Recevoir plus que l'expédié est refusé.
   */
  receive(ctx: RequestContext, id: string, body: Inventory.ReceiveTransferBody): Promise<Inventory.StockTransfer> {
    return this.uow.run(ctx, { reason: body.reason ?? 'Réception du transfert' }, async (tx) => {
      const head = await this.lock(tx, id, ['VALIDATED', 'IN_TRANSIT']);
      const to = await loadLocation(tx, head.to_location_id);
      const from = await loadLocation(tx, head.from_location_id);
      assertAllowed(ctx, 'stock.transfer', scopeOf(to));
      if (head.status === 'VALIDATED' && from.branch_id !== to.branch_id) {
        throw new AppError('INVALID_TRANSITION', 'Un transfert entre agences doit être expédié avant d’être reçu', { status: head.status });
      }
      const lines = await this.rawLines(tx, id);
      const received = new Map(body.lines.map((l) => [l.lineId, l.qtyReceived]));
      const moved: MoveLine[] = [];
      const missing: MoveLine[] = [];
      for (const line of lines) {
        const qty = received.get(line.id);
        if (qty === undefined) throw new AppError('VALIDATION_FAILED', undefined, { errors: [{ path: 'body.lines', message: `Ligne ${line.id} sans quantité reçue`, code: 'invalid' }] });
        const sent = new Decimal(line.qty_sent);
        const got = new Decimal(qty);
        if (got.gt(sent)) throw new AppError('BUSINESS_RULE_VIOLATED', 'Quantité reçue supérieure à la quantité expédiée', { lineId: line.id });
        if (got.gt(0)) moved.push({ variantId: line.variant_id, batchId: line.batch_id, quantity: Quantity.of(got) });
        if (got.lt(sent)) missing.push({ variantId: line.variant_id, batchId: line.batch_id, quantity: Quantity.of(sent.minus(got)) });
        await tx.db.updateTable('inventory.stock_transfer_lines').set({ qty_received: got.toFixed(3) }).where('id', '=', line.id).execute();
      }
      if (missing.length > 0 && !body.reason) {
        throw new AppError('VALIDATION_FAILED', undefined, { errors: [{ path: 'body.reason', message: 'Motif obligatoire en cas d’écart de réception', code: 'invalid' }] });
      }
      const origin = head.status === 'IN_TRANSIT' ? await transitLocation(tx, from.branch_id) : from.id;
      if (moved.length > 0) {
        await this.inventory.move(tx, { from: origin, to: to.id, reason: 'TRANSFER', sourceType: 'STOCK_TRANSFER', sourceId: id, lines: moved });
      }
      if (missing.length > 0 && head.status === 'IN_TRANSIT') {
        const adjustment = await this.inventory.virtualLocation(tx, 'ADJUSTMENT');
        await this.inventory.move(tx, { from: origin, to: adjustment, reason: 'ADJUSTMENT', sourceType: 'STOCK_TRANSFER', sourceId: id, lines: missing });
      }
      await tx.db.updateTable('inventory.stock_transfers').set({ status: 'RECEIVED', received_at: sql`now()` }).where('id', '=', id).execute();
      tx.outbox.publish('inventory.transfer.received', { transferId: id, toLocationId: to.id }, { aggregateId: id, branchId: to.branch_id });
      return this.reload(tx, id);
    });
  }

  cancel(ctx: RequestContext, id: string, body: Inventory.ReasonBody): Promise<Inventory.StockTransfer> {
    return this.uow.run(ctx, { reason: body.reason }, async (tx) => {
      const head = await this.lock(tx, id, ['DRAFT', 'VALIDATED']);
      const from = await loadLocation(tx, head.from_location_id);
      assertAllowed(ctx, 'stock.transfer', scopeOf(from));
      await tx.db.updateTable('inventory.stock_transfers').set({ status: 'CANCELLED' }).where('id', '=', id).execute();
      return this.reload(tx, id);
    });
  }

  private async assertLines(tx: TxContext, lines: Inventory.CreateTransferBody['lines']) {
    const keys = new Set<string>();
    for (const [index, l] of lines.entries()) {
      const key = `${l.variantId}/${l.batchId ?? ''}`;
      if (keys.has(key)) throw new AppError('VALIDATION_FAILED', undefined, { errors: [{ path: `body.lines.${index}`, message: 'Article en double', code: 'invalid' }] });
      keys.add(key);
    }
    const tracked = await sql<{ id: string; tracking: string }>`
      SELECT v.id, p.tracking FROM catalog.product_variants v JOIN catalog.products p ON p.id = v.product_id
      WHERE v.id = ANY(${lines.map((l) => l.variantId)}::uuid[])`.execute(tx.db);
    const byId = new Map(tracked.rows.map((r) => [r.id, r.tracking]));
    for (const [index, l] of lines.entries()) {
      const tracking = byId.get(l.variantId);
      if (!tracking) throw new AppError('INVALID_REFERENCE', undefined, { field: `lines.${index}.variantId` });
      if (tracking !== 'NONE' && !l.batchId) {
        throw new AppError('VALIDATION_FAILED', undefined, { errors: [{ path: `body.lines.${index}.batchId`, message: 'Article suivi par lot : précisez le lot', code: 'invalid' }] });
      }
    }
  }

  private async lock(tx: TxContext, id: string, allowed: Status[]) {
    const head = await tx.db
      .selectFrom('inventory.stock_transfers')
      .select(['id', 'status', 'from_location_id', 'to_location_id', 'requested_by'])
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst();
    if (!head) throw notFound('stock_transfer');
    if (!allowed.includes(head.status as Status)) throw new AppError('INVALID_TRANSITION', undefined, { status: head.status });
    return head;
  }

  private rawLines(tx: TxContext, id: string) {
    return tx.db
      .selectFrom('inventory.stock_transfer_lines')
      .select(['id', 'variant_id', 'batch_id', 'qty_sent'])
      .where('transfer_id', '=', id)
      .orderBy('id')
      .execute();
  }

  private async reload(tx: TxContext, id: string): Promise<Inventory.StockTransfer> {
    const [transfer] = await this.loadMany(tx, [id], true);
    return transfer!;
  }

  private async loadMany(tx: Pick<TxContext, 'db' | 'ctx'>, ids: string[], withLines: boolean): Promise<Inventory.StockTransfer[]> {
    if (ids.length === 0) return [];
    const heads = await sql<{
      id: string; number: string; type: Inventory.StockTransfer['type']; status: Status; from_location_id: string; from_code: string;
      to_location_id: string; to_code: string; requested_by: string; requested_name: string; validated_name: string | null;
      shipped_at: Date | null; received_at: Date | null; created_at: Date; line_count: number;
    }>`
      SELECT t.id, t.number, t.type, t.status, t.from_location_id, lf.code AS from_code,
             t.to_location_id, lt.code AS to_code, t.requested_by, ${userLabel('ur')} AS requested_name,
             CASE WHEN uv.id IS NULL THEN NULL ELSE ${userLabel('uv')} END AS validated_name,
             t.shipped_at, t.received_at, t.created_at,
             (SELECT count(*)::int FROM inventory.stock_transfer_lines x WHERE x.transfer_id = t.id) AS line_count
      FROM inventory.stock_transfers t
      JOIN inventory.stock_locations lf ON lf.id = t.from_location_id
      JOIN inventory.stock_locations lt ON lt.id = t.to_location_id
      JOIN core.users ur ON ur.id = t.requested_by
      LEFT JOIN core.users uv ON uv.id = t.validated_by
      WHERE t.id = ANY(${ids}::uuid[])`.execute(tx.db);
    const lines = withLines
      ? await sql<{
          id: string; transfer_id: string; variant_id: string; sku: string; name: string; batch_id: string | null; batch_number: string | null;
          qty_sent: string; qty_received: string | null; available: string | null;
        }>`
          SELECT x.id, x.transfer_id, x.variant_id, v.sku, ${productName(tx.ctx)} AS name, x.batch_id, pb.batch_number,
                 x.qty_sent, x.qty_received, (b.on_hand - b.reserved)::text AS available
          FROM inventory.stock_transfer_lines x
          JOIN inventory.stock_transfers t ON t.id = x.transfer_id
          JOIN catalog.product_variants v ON v.id = x.variant_id
          JOIN catalog.products p ON p.id = v.product_id
          LEFT JOIN inventory.product_batches pb ON pb.id = x.batch_id
          LEFT JOIN inventory.stock_balances b ON b.location_id = t.from_location_id AND b.variant_id = x.variant_id AND b.batch_id IS NOT DISTINCT FROM x.batch_id
          WHERE x.transfer_id = ANY(${ids}::uuid[])
          ORDER BY x.id`.execute(tx.db)
      : { rows: [] };
    const order = new Map(ids.map((id, i) => [id, i]));
    return heads.rows
      .sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0))
      .map((h) => ({
        id: h.id,
        number: h.number,
        type: h.type,
        status: h.status,
        fromLocationId: h.from_location_id,
        fromCode: h.from_code,
        toLocationId: h.to_location_id,
        toCode: h.to_code,
        requestedBy: h.requested_by,
        requestedByName: h.requested_name,
        validatedByName: h.validated_name,
        shippedAt: h.shipped_at?.toISOString() ?? null,
        receivedAt: h.received_at?.toISOString() ?? null,
        createdAt: h.created_at.toISOString(),
        lineCount: h.line_count,
        lines: lines.rows
          .filter((l) => l.transfer_id === h.id)
          .map((l) => ({
            id: l.id,
            variantId: l.variant_id,
            sku: l.sku,
            name: l.name,
            batchId: l.batch_id,
            batchNumber: l.batch_number,
            qtySent: Quantity.of(l.qty_sent).toString(),
            qtyReceived: l.qty_received === null ? null : Quantity.of(l.qty_received).toString(),
            availableAtSource: Quantity.of(l.available ?? '0').toString(),
          })),
      }));
  }
}
