import { Injectable } from '@nestjs/common';
import type { Inventory } from '@erp/contracts';
import { AppError, Decimal, Quantity, type RequestContext, requireUserId } from '@erp/kernel';
import { sql } from 'kysely';
import { assertAllowed, decodeCursor, DocumentNumbering, encodeCursor, notFound, type TxContext, UnitOfWork } from '../../platform';
import { InventoryApi, type MoveLine } from './inventory-api';
import { assertPhysical, loadLocation, scopeOf, productName, userLabel } from './stock-locations';

type Status = Inventory.StockCount['status'];
const OPEN: Status[] = ['DRAFT', 'IN_PROGRESS', 'COUNTED', 'VALIDATED'];

/**
 * Inventaires physiques (cadrage §5.3 et §7.2) : ouverture (quantités théoriques figées),
 * saisie des quantités comptées, clôture du comptage, puis validation par une autre
 * personne (contrainte ck_sc_sod de la base) qui comptabilise les écarts en mouvements
 * COUNT vers ou depuis l'emplacement virtuel ADJUSTMENT. L'écart comptabilisé est
 * compté − théorique figé à l'ouverture : les ventes pendant le comptage doivent donc
 * être suspendues sur l'emplacement (ou comptées à part), comme dans tout inventaire.
 */
@Injectable()
export class StockCounts {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly numbering: DocumentNumbering,
    private readonly inventory: InventoryApi,
  ) {}

  list(ctx: RequestContext, query: Inventory.CountListQuery): Promise<{ items: Inventory.StockCount[]; nextCursor: string | null }> {
    const branches = ctx.grants.branchesFor('stock.read');
    return this.uow.read(ctx, async (db) => {
      if (branches !== '*' && branches.length === 0) return { items: [], nextCursor: null };
      const after = decodeCursor(query.cursor, 2);
      const rows = await sql<{ id: string; created_at: Date }>`
        SELECT c.id, c.created_at
        FROM inventory.stock_counts c
        JOIN inventory.stock_locations l ON l.id = c.location_id
        WHERE true
          ${branches === '*' ? sql`` : sql`AND l.branch_id = ANY(${branches as string[]}::uuid[])`}
          ${query.status ? sql`AND c.status = ${query.status}` : sql``}
          ${query.locationId ? sql`AND c.location_id = ${query.locationId}::uuid` : sql``}
          ${after ? sql`AND (c.created_at, c.id) < (${after[0]}::timestamptz, ${after[1]}::uuid)` : sql``}
        ORDER BY c.created_at DESC, c.id DESC
        LIMIT ${query.limit + 1}`.execute(db);
      const page = rows.rows.slice(0, query.limit);
      const items = await this.loadMany({ db, ctx }, page.map((r) => r.id), false);
      const last = page[page.length - 1];
      return { items, nextCursor: rows.rows.length > query.limit && last ? encodeCursor([last.created_at.toISOString(), last.id]) : null };
    });
  }

  get(ctx: RequestContext, id: string): Promise<Inventory.StockCount> {
    return this.uow.read(ctx, async (db) => {
      const head = await db.selectFrom('inventory.stock_counts').select('location_id').where('id', '=', id).executeTakeFirst();
      if (!head) throw notFound('stock_count');
      const location = await loadLocation({ db }, head.location_id);
      assertAllowed(ctx, 'stock.read', scopeOf(location));
      const [count] = await this.loadMany({ db, ctx }, [id], true);
      return count!;
    });
  }

  /** Ouverture : une ligne par solde de l'emplacement (et, au choix, par article actif sans stock). */
  create(ctx: RequestContext, body: Inventory.CreateCountBody): Promise<Inventory.StockCount> {
    const userId = requireUserId(ctx);
    return this.uow.run(ctx, { reason: 'Ouverture d’un inventaire' }, async (tx) => {
      const location = await loadLocation(tx, body.locationId);
      assertPhysical(location, 'locationId');
      assertAllowed(ctx, 'stock.count', scopeOf(location));
      const open = await tx.db
        .selectFrom('inventory.stock_counts')
        .select('number')
        .where('location_id', '=', location.id)
        .where('status', 'in', OPEN)
        .executeTakeFirst();
      if (open) throw new AppError('CONFLICT', `Inventaire ${open.number} déjà ouvert sur cet emplacement`, { number: open.number });

      const number = await this.numbering.next(tx, 'STOCK_COUNT', location.branch_code ?? 'SIEGE');
      const inserted = await tx.db
        .insertInto('inventory.stock_counts')
        .values({ company_id: ctx.companyId!, location_id: location.id, number, status: 'DRAFT', counted_by: userId })
        .returning('id')
        .executeTakeFirstOrThrow();
      const category = body.categoryId ?? null;
      await sql`
        INSERT INTO inventory.stock_count_lines (count_id, variant_id, batch_id, expected_qty)
        SELECT ${inserted.id}::uuid, b.variant_id, b.batch_id, b.on_hand
        FROM inventory.stock_balances b
        JOIN catalog.product_variants v ON v.id = b.variant_id
        JOIN catalog.products p ON p.id = v.product_id
        WHERE b.location_id = ${location.id}::uuid AND b.on_hand > 0
          AND (${category}::uuid IS NULL OR p.category_id = ${category}::uuid)`.execute(tx.db);
      if (body.includeZero) {
        await sql`
          INSERT INTO inventory.stock_count_lines (count_id, variant_id, batch_id, expected_qty)
          SELECT ${inserted.id}::uuid, v.id, NULL, 0
          FROM catalog.product_variants v
          JOIN catalog.products p ON p.id = v.product_id
          WHERE p.company_id = ${ctx.companyId}::uuid AND v.status = 'ACTIVE' AND p.status = 'ACTIVE' AND p.tracking = 'NONE'
            AND (${category}::uuid IS NULL OR p.category_id = ${category}::uuid)
            AND NOT EXISTS (SELECT 1 FROM inventory.stock_count_lines x WHERE x.count_id = ${inserted.id}::uuid AND x.variant_id = v.id)`.execute(tx.db);
      }
      const lines = await tx.db.selectFrom('inventory.stock_count_lines').select('id').where('count_id', '=', inserted.id).limit(1).execute();
      if (lines.length === 0) {
        throw new AppError('BUSINESS_RULE_VIOLATED', 'Aucun article à compter dans cet emplacement (cochez « articles sans stock » pour les inclure)');
      }
      await tx.db.updateTable('inventory.stock_counts').set({ status: 'IN_PROGRESS' }).where('id', '=', inserted.id).execute();
      return this.reload(tx, inserted.id);
    });
  }

  /** Saisie (ou effacement avec null) des quantités comptées, pendant le comptage. */
  record(ctx: RequestContext, id: string, body: Inventory.RecordCountBody): Promise<Inventory.StockCount> {
    return this.uow.run(ctx, {}, async (tx) => {
      await this.lockForCounter(tx, id, ['IN_PROGRESS']);
      for (const line of body.lines) {
        const updated = await tx.db
          .updateTable('inventory.stock_count_lines')
          .set({ counted_qty: line.countedQty })
          .where('id', '=', line.lineId)
          .where('count_id', '=', id)
          .executeTakeFirst();
        if (Number(updated.numUpdatedRows) === 0) throw new AppError('INVALID_REFERENCE', undefined, { lineId: line.lineId });
      }
      return this.reload(tx, id);
    });
  }

  /** Article trouvé sur place mais absent de la liste : la quantité théorique est le solde actuel. */
  addLine(ctx: RequestContext, id: string, body: Inventory.AddCountLineBody): Promise<Inventory.StockCount> {
    return this.uow.run(ctx, {}, async (tx) => {
      const head = await this.lockForCounter(tx, id, ['IN_PROGRESS']);
      const exists = await tx.db
        .selectFrom('inventory.stock_count_lines')
        .select('id')
        .where('count_id', '=', id)
        .where('variant_id', '=', body.variantId)
        .where(sql<boolean>`batch_id IS NOT DISTINCT FROM ${body.batchId ?? null}::uuid`)
        .executeTakeFirst();
      if (exists) throw new AppError('CONFLICT', 'Article déjà présent dans l’inventaire', { lineId: exists.id });
      const balance = await sql<{ on_hand: string }>`
        SELECT on_hand FROM inventory.stock_balances
        WHERE location_id = ${head.location_id}::uuid AND variant_id = ${body.variantId}::uuid AND batch_id IS NOT DISTINCT FROM ${body.batchId ?? null}::uuid`.execute(tx.db);
      await tx.db
        .insertInto('inventory.stock_count_lines')
        .values({ count_id: id, variant_id: body.variantId, batch_id: body.batchId ?? null, expected_qty: balance.rows[0]?.on_hand ?? '0', counted_qty: body.countedQty })
        .execute();
      return this.reload(tx, id);
    });
  }

  /** Fin du comptage : toutes les lignes doivent être comptées. */
  submit(ctx: RequestContext, id: string): Promise<Inventory.StockCount> {
    return this.uow.run(ctx, { reason: 'Fin du comptage' }, async (tx) => {
      await this.lockForCounter(tx, id, ['IN_PROGRESS']);
      const missing = await sql<{ n: number }>`SELECT count(*)::int AS n FROM inventory.stock_count_lines WHERE count_id = ${id}::uuid AND counted_qty IS NULL`.execute(tx.db);
      const n = missing.rows[0]?.n ?? 0;
      if (n > 0) throw new AppError('BUSINESS_RULE_VIOLATED', `${n} ligne(s) non comptée(s) : saisissez 0 pour un article absent`, { uncounted: n });
      await tx.db.updateTable('inventory.stock_counts').set({ status: 'COUNTED', counted_at: sql`now()` }).where('id', '=', id).execute();
      return this.reload(tx, id);
    });
  }

  /** Recomptage demandé par le valideur ou le compteur. */
  reopen(ctx: RequestContext, id: string, body: Inventory.ReasonBody): Promise<Inventory.StockCount> {
    return this.uow.run(ctx, { reason: body.reason }, async (tx) => {
      await this.lockForCounter(tx, id, ['COUNTED']);
      await tx.db.updateTable('inventory.stock_counts').set({ status: 'IN_PROGRESS', counted_at: null }).where('id', '=', id).execute();
      return this.reload(tx, id);
    });
  }

  /** Validation par une autre personne, puis comptabilisation des écarts (une seule transaction). */
  validate(ctx: RequestContext, id: string, body: Inventory.ReasonBody): Promise<Inventory.StockCount> {
    const approverId = requireUserId(ctx);
    return this.uow.run(ctx, { reason: body.reason }, async (tx) => {
      const head = await this.lock(tx, id, ['COUNTED']);
      const location = await loadLocation(tx, head.location_id);
      assertAllowed(ctx, 'stock.approve_adjustment', scopeOf(location));
      if (head.counted_by === approverId) throw new AppError('SEGREGATION_OF_DUTIES');
      await tx.db.updateTable('inventory.stock_counts').set({ status: 'VALIDATED', validated_by: approverId }).where('id', '=', id).execute();

      const lines = await tx.db
        .selectFrom('inventory.stock_count_lines')
        .select(['variant_id', 'batch_id', 'expected_qty', 'counted_qty'])
        .where('count_id', '=', id)
        .execute();
      const surplus: MoveLine[] = [];
      const shortage: MoveLine[] = [];
      for (const l of lines) {
        const diff = new Decimal(l.counted_qty ?? l.expected_qty).minus(l.expected_qty);
        if (diff.gt(0)) surplus.push({ variantId: l.variant_id, batchId: l.batch_id, quantity: Quantity.of(diff) });
        if (diff.lt(0)) shortage.push({ variantId: l.variant_id, batchId: l.batch_id, quantity: Quantity.of(diff.negated()) });
      }
      const virtual = await this.inventory.virtualLocation(tx, 'ADJUSTMENT');
      if (surplus.length > 0) await this.inventory.move(tx, { from: virtual, to: location.id, reason: 'COUNT', sourceType: 'STOCK_COUNT', sourceId: id, lines: surplus });
      if (shortage.length > 0) await this.inventory.move(tx, { from: location.id, to: virtual, reason: 'COUNT', sourceType: 'STOCK_COUNT', sourceId: id, lines: shortage });
      await tx.db.updateTable('inventory.stock_counts').set({ status: 'POSTED' }).where('id', '=', id).execute();
      tx.outbox.publish('inventory.count.posted', { countId: id, locationId: location.id }, { aggregateId: id, branchId: location.branch_id });
      return this.reload(tx, id);
    });
  }

  cancel(ctx: RequestContext, id: string, body: Inventory.ReasonBody): Promise<Inventory.StockCount> {
    return this.uow.run(ctx, { reason: body.reason }, async (tx) => {
      await this.lockForCounter(tx, id, ['DRAFT', 'IN_PROGRESS']);
      await tx.db.updateTable('inventory.stock_counts').set({ status: 'CANCELLED' }).where('id', '=', id).execute();
      return this.reload(tx, id);
    });
  }

  private async lockForCounter(tx: TxContext, id: string, allowed: Status[]) {
    const head = await this.lock(tx, id, allowed);
    const location = await loadLocation(tx, head.location_id);
    assertAllowed(tx.ctx, 'stock.count', scopeOf(location));
    return head;
  }

  private async lock(tx: TxContext, id: string, allowed: Status[]) {
    const head = await tx.db
      .selectFrom('inventory.stock_counts')
      .select(['id', 'status', 'location_id', 'counted_by'])
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst();
    if (!head) throw notFound('stock_count');
    if (!allowed.includes(head.status as Status)) throw new AppError('INVALID_TRANSITION', undefined, { status: head.status });
    return head;
  }

  private async reload(tx: TxContext, id: string): Promise<Inventory.StockCount> {
    const [count] = await this.loadMany(tx, [id], true);
    return count!;
  }

  private async loadMany(tx: Pick<TxContext, 'db' | 'ctx'>, ids: string[], withLines: boolean): Promise<Inventory.StockCount[]> {
    if (ids.length === 0) return [];
    const heads = await sql<{
      id: string; number: string; status: Status; location_id: string; location_code: string; counted_by: string; counted_name: string;
      validated_name: string | null; counted_at: Date | null; created_at: Date; line_count: number; counted_lines: number; difference_lines: number; difference_value: string;
    }>`
      SELECT c.id, c.number, c.status, c.location_id, l.code AS location_code, c.counted_by, ${userLabel('uc')} AS counted_name,
             CASE WHEN uv.id IS NULL THEN NULL ELSE ${userLabel('uv')} END AS validated_name, c.counted_at, c.created_at,
             s.line_count, s.counted_lines, s.difference_lines, s.difference_value::text
      FROM inventory.stock_counts c
      JOIN inventory.stock_locations l ON l.id = c.location_id
      JOIN core.users uc ON uc.id = c.counted_by
      LEFT JOIN core.users uv ON uv.id = c.validated_by
      CROSS JOIN LATERAL (
        SELECT count(*)::int AS line_count,
               count(x.counted_qty)::int AS counted_lines,
               count(*) FILTER (WHERE x.counted_qty IS NOT NULL AND x.counted_qty <> x.expected_qty)::int AS difference_lines,
               coalesce(sum((x.counted_qty - x.expected_qty) * coalesce(b.avg_cost, 0)) FILTER (WHERE x.counted_qty IS NOT NULL), 0) AS difference_value
        FROM inventory.stock_count_lines x
        LEFT JOIN inventory.stock_balances b ON b.location_id = c.location_id AND b.variant_id = x.variant_id AND b.batch_id IS NOT DISTINCT FROM x.batch_id
        WHERE x.count_id = c.id) s
      WHERE c.id = ANY(${ids}::uuid[])`.execute(tx.db);
    const lines = withLines
      ? await sql<{
          id: string; count_id: string; variant_id: string; sku: string; name: string; category_name: string; batch_id: string | null; batch_number: string | null;
          expected_qty: string; counted_qty: string | null; avg_cost: string | null;
        }>`
          SELECT x.id, x.count_id, x.variant_id, v.sku, ${productName(tx.ctx)} AS name,
                 coalesce((SELECT ct.name FROM catalog.category_translations ct WHERE ct.category_id = p.category_id AND ct.locale = 'fr'), '—') AS category_name,
                 x.batch_id, pb.batch_number, x.expected_qty, x.counted_qty, b.avg_cost
          FROM inventory.stock_count_lines x
          JOIN inventory.stock_counts c ON c.id = x.count_id
          JOIN catalog.product_variants v ON v.id = x.variant_id
          JOIN catalog.products p ON p.id = v.product_id
          LEFT JOIN inventory.product_batches pb ON pb.id = x.batch_id
          LEFT JOIN inventory.stock_balances b ON b.location_id = c.location_id AND b.variant_id = x.variant_id AND b.batch_id IS NOT DISTINCT FROM x.batch_id
          WHERE x.count_id = ANY(${ids}::uuid[])
          ORDER BY category_name, name, pb.batch_number NULLS FIRST`.execute(tx.db)
      : { rows: [] };
    const order = new Map(ids.map((id, i) => [id, i]));
    return heads.rows
      .sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0))
      .map((h) => ({
        id: h.id,
        number: h.number,
        status: h.status,
        locationId: h.location_id,
        locationCode: h.location_code,
        countedBy: h.counted_by,
        countedByName: h.counted_name,
        validatedByName: h.validated_name,
        countedAt: h.counted_at?.toISOString() ?? null,
        createdAt: h.created_at.toISOString(),
        lineCount: h.line_count,
        countedLines: h.counted_lines,
        differenceLines: h.difference_lines,
        differenceValue: new Decimal(h.difference_value).toFixed(2, Decimal.ROUND_HALF_UP),
        lines: lines.rows
          .filter((l) => l.count_id === h.id)
          .map((l) => ({
            id: l.id,
            variantId: l.variant_id,
            sku: l.sku,
            name: l.name,
            categoryName: l.category_name,
            batchId: l.batch_id,
            batchNumber: l.batch_number,
            expectedQty: Quantity.of(l.expected_qty).toString(),
            countedQty: l.counted_qty === null ? null : Quantity.of(l.counted_qty).toString(),
            difference: l.counted_qty === null ? null : Quantity.of(new Decimal(l.counted_qty).minus(l.expected_qty)).toString(),
            unitCost: new Decimal(l.avg_cost ?? '0').toFixed(2, Decimal.ROUND_HALF_UP),
          })),
      }));
  }
}
