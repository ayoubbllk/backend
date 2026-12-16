import { Injectable } from '@nestjs/common';
import type { Inventory } from '@erp/contracts';
import { AppError, Decimal, newId, Quantity, type RequestContext, requireUserId } from '@erp/kernel';
import { sql } from 'kysely';
import { assertAllowed, decodeCursor, DocumentNumbering, encodeCursor, likePattern, notFound, type TxContext, UnitOfWork } from '../../platform';
import { InventoryApi } from './inventory-api';

const ADJUSTABLE_LOCATIONS = new Set(['WAREHOUSE', 'STORE', 'VEHICLE', 'QUARANTINE', 'DAMAGED']);

/**
 * Ajustements de stock : motif obligatoire, demande puis validation par une
 * autre personne (séparation des tâches vérifiée ici ET par la base), mouvements
 * vers ou depuis l'emplacement virtuel ADJUSTMENT. Jamais d'écriture directe des soldes.
 */
@Injectable()
export class StockAdjustments {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly numbering: DocumentNumbering,
    private readonly inventory: InventoryApi,
  ) {}

  create(ctx: RequestContext, body: Inventory.CreateStockAdjustmentBody): Promise<Inventory.StockAdjustment> {
    const userId = requireUserId(ctx);
    return this.uow.run(ctx, { reason: body.comment }, async (tx) => {
      const location = await this.location(tx, body.locationId);
      assertAllowed(ctx, 'stock.adjust', { branchId: location.branch_id, storeId: location.store_id, warehouseId: location.warehouse_id });
      if (!ADJUSTABLE_LOCATIONS.has(location.type)) {
        throw new AppError('INVALID_REFERENCE', 'Emplacement non ajustable', { locationId: body.locationId });
      }
      for (const [index, line] of body.lines.entries()) {
        if (body.reason === 'OPENING' && (line.qtyDelta.startsWith('-') || !line.unitCost)) {
          throw new AppError('VALIDATION_FAILED', undefined, {
            errors: [{ path: `body.lines.${index}`, message: 'Un stock initial est une entrée valorisée (quantité positive et coût)', code: 'invalid' }],
          });
        }
      }

      const id = newId();
      const number = await this.numbering.next(tx, 'STOCK_ADJUSTMENT', location.branch_code ?? 'SIEGE');
      await tx.db
        .insertInto('inventory.stock_adjustments')
        .values({
          id,
          company_id: ctx.companyId!,
          location_id: location.id,
          number,
          reason: `${body.reason}: ${body.comment}`,
          status: 'SUBMITTED',
          requested_by: userId,
        })
        .execute();
      await tx.db
        .insertInto('inventory.stock_adjustment_lines')
        .values(
          body.lines.map((l) => ({
            adjustment_id: id,
            variant_id: l.variantId,
            batch_id: l.batchId ?? null,
            qty_delta: l.qtyDelta,
            unit_cost: l.unitCost ?? '0',
          })),
        )
        .execute();
      return this.load(tx, id);
    });
  }

  approve(ctx: RequestContext, id: string, body: Inventory.DecideAdjustmentBody): Promise<Inventory.StockAdjustment> {
    const approverId = requireUserId(ctx);
    return this.uow.run(ctx, { reason: body.reason }, async (tx) => {
      const adjustment = await this.lockForDecision(tx, id, approverId);
      const location = await this.location(tx, adjustment.location_id);
      assertAllowed(ctx, 'stock.approve_adjustment', { branchId: location.branch_id, storeId: location.store_id, warehouseId: location.warehouse_id });

      await tx.db.updateTable('inventory.stock_adjustments').set({ status: 'APPROVED', approved_by: approverId }).where('id', '=', id).execute();

      const lines = await tx.db
        .selectFrom('inventory.stock_adjustment_lines')
        .select(['variant_id', 'batch_id', 'qty_delta', 'unit_cost'])
        .where('adjustment_id', '=', id)
        .execute();
      const virtual = await this.inventory.virtualLocation(tx, 'ADJUSTMENT');
      const isDamage = adjustment.reason.startsWith('DAMAGE');
      const entries = lines.filter((l) => !l.qty_delta.startsWith('-'));
      const exits = lines.filter((l) => l.qty_delta.startsWith('-'));

      if (entries.length > 0) {
        await this.inventory.move(tx, {
          from: virtual,
          to: location.id,
          reason: 'ADJUSTMENT',
          sourceType: 'STOCK_ADJUSTMENT',
          sourceId: id,
          lines: entries.map((l) => ({
            variantId: l.variant_id,
            batchId: l.batch_id,
            quantity: Quantity.of(l.qty_delta),
            unitCost: new Decimal(l.unit_cost).isZero() ? null : l.unit_cost,
          })),
        });
      }
      if (exits.length > 0) {
        await this.inventory.move(tx, {
          from: location.id,
          to: virtual,
          reason: isDamage ? 'DAMAGE' : 'ADJUSTMENT',
          sourceType: 'STOCK_ADJUSTMENT',
          sourceId: id,
          lines: exits.map((l) => ({ variantId: l.variant_id, batchId: l.batch_id, quantity: Quantity.of(l.qty_delta.slice(1)) })),
        });
      }

      await tx.db.updateTable('inventory.stock_adjustments').set({ status: 'POSTED' }).where('id', '=', id).execute();
      tx.outbox.publish('inventory.adjustment.posted', { adjustmentId: id, locationId: location.id }, { aggregateId: id, branchId: location.branch_id });
      return this.load(tx, id);
    });
  }

  reject(ctx: RequestContext, id: string, body: Inventory.DecideAdjustmentBody): Promise<Inventory.StockAdjustment> {
    const approverId = requireUserId(ctx);
    return this.uow.run(ctx, { reason: body.reason }, async (tx) => {
      const adjustment = await this.lockForDecision(tx, id, approverId);
      const location = await this.location(tx, adjustment.location_id);
      assertAllowed(ctx, 'stock.approve_adjustment', { branchId: location.branch_id, storeId: location.store_id, warehouseId: location.warehouse_id });
      await tx.db.updateTable('inventory.stock_adjustments').set({ status: 'REJECTED', approved_by: approverId }).where('id', '=', id).execute();
      return this.load(tx, id);
    });
  }

  private async lockForDecision(tx: TxContext, id: string, approverId: string) {
    const adjustment = await tx.db
      .selectFrom('inventory.stock_adjustments')
      .select(['id', 'location_id', 'status', 'requested_by', 'reason'])
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst();
    if (!adjustment) throw notFound('stock_adjustment');
    if (adjustment.status !== 'SUBMITTED') throw new AppError('INVALID_TRANSITION', undefined, { status: adjustment.status });
    if (adjustment.requested_by === approverId) throw new AppError('SEGREGATION_OF_DUTIES');
    return adjustment;
  }

  private async location(tx: TxContext, id: string) {
    const location = await tx.db
      .selectFrom('inventory.stock_locations as l')
      .leftJoin('core.branches as b', 'b.id', 'l.branch_id')
      .select(['l.id', 'l.type', 'l.branch_id', 'l.status', 'b.code as branch_code', 'l.store_id', 'l.warehouse_id'])
      .where('l.id', '=', id)
      .executeTakeFirst();
    if (!location || location.status !== 'ACTIVE') throw notFound('stock_location');
    return location;
  }

  private async load(tx: TxContext, id: string): Promise<Inventory.StockAdjustment> {
    const header = await tx.db
      .selectFrom('inventory.stock_adjustments')
      .select(['id', 'number', 'location_id', 'reason', 'status', 'requested_by', 'approved_by', 'created_at'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    const lines = await tx.db
      .selectFrom('inventory.stock_adjustment_lines')
      .select(['id', 'variant_id', 'batch_id', 'qty_delta', 'unit_cost'])
      .where('adjustment_id', '=', id)
      .orderBy('id')
      .execute();
    return {
      id: header.id,
      number: header.number,
      locationId: header.location_id,
      reason: header.reason,
      status: header.status as Inventory.StockAdjustment['status'],
      requestedBy: header.requested_by,
      approvedBy: header.approved_by,
      createdAt: header.created_at.toISOString(),
      lines: lines.map((l) => ({ id: l.id, variantId: l.variant_id, batchId: l.batch_id, qtyDelta: l.qty_delta, unitCost: l.unit_cost })),
    };
  }
}

/** Lecture du stock disponible, filtrée sur les agences où l'utilisateur a « stock.read ». */
@Injectable()
export class StockQueries {
  constructor(private readonly uow: UnitOfWork) {}

  list(ctx: RequestContext, query: Inventory.StockListQuery): Promise<{ items: Inventory.StockLine[]; nextCursor: string | null }> {
    const branches = ctx.grants.branchesFor('stock.read');
    return this.uow.read(ctx, async (db) => {
      let q = db
        .selectFrom('inventory.v_stock_available as s')
        .innerJoin('catalog.product_variants as v', 'v.id', 's.variant_id')
        .innerJoin('catalog.products as p', 'p.id', 'v.product_id')
        .leftJoin('catalog.product_translations as t', (join) => join.onRef('t.product_id', '=', 'p.id').on('t.locale', '=', ctx.locale))
        .leftJoin('catalog.product_translations as tf', (join) => join.onRef('tf.product_id', '=', 'p.id').on('tf.locale', '=', 'fr'))
        .leftJoin('inventory.product_batches as pb', 'pb.id', 's.batch_id')
        .select([
          'pb.batch_number as batchNumber',
          sql<string | null>`pb.expiry_date::text`.as('expiryDate'),
          sql<string>`s.stock_value::text`.as('stockValue'),
          'v.sku',
          sql<string>`coalesce(t.name, tf.name, p.code)`.as('name'),
          's.location_id as locationId',
          's.location_code as locationCode',
          's.location_type as locationType',
          's.branch_id as branchId',
          's.variant_id as variantId',
          's.batch_id as batchId',
          's.on_hand as onHand',
          's.reserved',
          's.available',
          's.avg_cost as avgCost',
        ])
        .orderBy('s.location_id')
        .orderBy('s.variant_id')
        .orderBy(sql`coalesce(s.batch_id::text, '')`)
        .limit(query.limit + 1);
      if (branches !== '*') {
        if (branches.length === 0) return { items: [], nextCursor: null };
        q = q.where('s.branch_id', 'in', branches);
      }
      if (query.locationId) q = q.where('s.location_id', '=', query.locationId);
      if (query.variantId) q = q.where('s.variant_id', '=', query.variantId);
      if (query.onlyAvailable) q = q.where('s.available', '>', '0');
      if (query.search) {
        const pattern = likePattern(query.search);
        q = q.where((eb) => eb.or([eb('v.sku', 'ilike', pattern), eb('p.code', 'ilike', pattern), eb('t.name', 'ilike', pattern), eb('tf.name', 'ilike', pattern)]));
      }
      const after = decodeCursor(query.cursor, 3);
      if (after) {
        const [location, variant, batch] = after as [string, string, string];
        q = q.where(sql<boolean>`(s.location_id, s.variant_id, coalesce(s.batch_id::text, '')) > (${location}::uuid, ${variant}::uuid, ${batch})`);
      }
      const rows = await q.execute();
      const items = rows.slice(0, query.limit) as Inventory.StockLine[];
      const last = items[items.length - 1];
      return {
        items,
        nextCursor: rows.length > query.limit && last ? encodeCursor([last.locationId, last.variantId, last.batchId ?? '']) : null,
      };
    });
  }
  /** File des ajustements (validation par une autre personne que le demandeur). */
  adjustments(ctx: RequestContext, query: Inventory.AdjustmentListQuery): Promise<Inventory.StockAdjustmentSummary[]> {
    const branches = ctx.grants.branchesFor('stock.read');
    return this.uow.read(ctx, async (db) => {
      if (branches !== '*' && branches.length === 0) return [];
      let q = db
        .selectFrom('inventory.stock_adjustments as a')
        .innerJoin('inventory.stock_locations as l', 'l.id', 'a.location_id')
        .innerJoin('core.users as u', 'u.id', 'a.requested_by')
        .select(['a.id', 'a.number', 'a.location_id', 'l.code as location_code', 'a.reason', 'a.status', 'a.requested_by', 'u.email', 'u.phone', 'a.created_at'])
        .orderBy('a.created_at', 'desc')
        .limit(query.limit);
      if (branches !== '*') q = q.where('l.branch_id', 'in', branches);
      if (query.status) q = q.where('a.status', '=', query.status);
      const headers = await q.execute();
      if (headers.length === 0) return [];
      const lines = await db
        .selectFrom('inventory.stock_adjustment_lines as x')
        .innerJoin('catalog.product_variants as v', 'v.id', 'x.variant_id')
        .innerJoin('catalog.products as p', 'p.id', 'v.product_id')
        .leftJoin('catalog.product_translations as t', (join) => join.onRef('t.product_id', '=', 'p.id').on('t.locale', '=', 'fr'))
        .select(['x.adjustment_id', 'x.variant_id', 'v.sku', sql<string>`coalesce(t.name, p.code)`.as('name'), 'x.qty_delta'])
        .where('x.adjustment_id', 'in', headers.map((h) => h.id))
        .orderBy('x.id')
        .execute();
      return headers.map((h) => ({
        id: h.id,
        number: h.number,
        locationId: h.location_id,
        locationCode: h.location_code,
        reason: h.reason,
        status: h.status as Inventory.StockAdjustmentSummary['status'],
        requestedBy: h.requested_by,
        requestedByName: h.email ?? h.phone ?? '—',
        createdAt: h.created_at.toISOString(),
        lines: lines
          .filter((l) => l.adjustment_id === h.id)
          .map((l) => ({ variantId: l.variant_id, sku: l.sku, name: l.name, qtyDelta: Quantity.of(l.qty_delta).toString() })),
      }));
    });
  }
}
