import { Injectable } from '@nestjs/common';
import type { Inventory } from '@erp/contracts';
import { AppError, Decimal, Quantity, type RequestContext } from '@erp/kernel';
import { sql } from 'kysely';
import { decodeCursor, encodeCursor, likePattern, UnitOfWork } from '../../platform';
import { productName, userLabel } from './stock-locations';

const branchFilter = (column: string, branches: '*' | readonly string[]) =>
  branches === '*' ? sql`` : sql`AND ${sql.ref(column)} = ANY(${branches as string[]}::uuid[])`;

/**
 * Lectures du stock (lot C) : emplacements, journal des mouvements, lots et péremptions,
 * réservations. Tout est filtré sur les agences où l'utilisateur a « stock.read ».
 * Les numéros de documents d'origine (commande, ticket) et les clients sont lus en
 * lecture seule dans les schémas sales et pos, pour l'affichage uniquement.
 */
@Injectable()
export class StockJournal {
  constructor(private readonly uow: UnitOfWork) {}

  locations(ctx: RequestContext): Promise<Inventory.StockLocation[]> {
    const branches = ctx.grants.branchesFor('stock.read');
    return this.uow.read(ctx, async (db) => {
      if (branches !== '*' && branches.length === 0) return [];
      const rows = await sql<{
        id: string; code: string; type: Inventory.StockLocation['type']; status: Inventory.StockLocation['status']; is_sellable: boolean;
        branch_id: string | null; branch_name: string | null; site_name: string | null; article_count: number; stock_value: string;
      }>`
        SELECT l.id, l.code, l.type, l.status, l.is_sellable, l.branch_id, b.name AS branch_name,
               coalesce(s.name, w.name) AS site_name,
               (SELECT count(*)::int FROM inventory.stock_balances x WHERE x.location_id = l.id AND x.on_hand > 0) AS article_count,
               (SELECT coalesce(sum(x.on_hand * x.avg_cost), 0)::numeric(16,2)::text FROM inventory.stock_balances x WHERE x.location_id = l.id) AS stock_value
        FROM inventory.stock_locations l
        LEFT JOIN core.branches b ON b.id = l.branch_id
        LEFT JOIN core.stores s ON s.id = l.store_id
        LEFT JOIN core.warehouses w ON w.id = l.warehouse_id
        WHERE l.type NOT IN ('SUPPLIER', 'CUSTOMER', 'ADJUSTMENT') ${branchFilter('l.branch_id', branches)}
        ORDER BY b.name NULLS FIRST, l.type, l.code`.execute(db);
      return rows.rows.map((r) => ({
        id: r.id,
        code: r.code,
        type: r.type,
        status: r.status,
        isSellable: r.is_sellable,
        branchId: r.branch_id,
        branchName: r.branch_name,
        siteName: r.site_name,
        articleCount: r.article_count,
        stockValue: r.stock_value,
      }));
    });
  }

  movements(ctx: RequestContext, query: Inventory.MovementListQuery): Promise<{ items: Inventory.StockMovement[]; nextCursor: string | null }> {
    const branches = ctx.grants.branchesFor('stock.read');
    return this.uow.read(ctx, async (db) => {
      if (branches !== '*' && branches.length === 0) return { items: [], nextCursor: null };
      const from = query.from ?? new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10);
      const after = decodeCursor(query.cursor, 2);
      const scope =
        branches === '*'
          ? sql``
          : sql`AND (lf.branch_id = ANY(${branches as string[]}::uuid[]) OR lt.branch_id = ANY(${branches as string[]}::uuid[]))`;
      const rows = await sql<{
        id: string; occurred_at: Date; variant_id: string; sku: string; name: string; batch_number: string | null;
        from_location_id: string; from_code: string; from_type: Inventory.StockMovement['fromType'];
        to_location_id: string; to_code: string; to_type: Inventory.StockMovement['toType'];
        quantity: string; unit_cost: string; reason: Inventory.StockMovement['reason']; source_type: string; source_id: string; source_number: string | null; created_by_name: string;
      }>`
        SELECT m.id, m.occurred_at, m.variant_id, v.sku, ${productName(ctx)} AS name, pb.batch_number,
               m.from_location_id, lf.code AS from_code, lf.type AS from_type, m.to_location_id, lt.code AS to_code, lt.type AS to_type,
               m.quantity, m.unit_cost, m.reason, m.source_type, m.source_id,
               CASE m.source_type
                 WHEN 'STOCK_ADJUSTMENT' THEN (SELECT a.number FROM inventory.stock_adjustments a WHERE a.id = m.source_id)
                 WHEN 'STOCK_TRANSFER' THEN (SELECT t.number FROM inventory.stock_transfers t WHERE t.id = m.source_id)
                 WHEN 'STOCK_COUNT' THEN (SELECT c.number FROM inventory.stock_counts c WHERE c.id = m.source_id)
                 WHEN 'ORDER' THEN (SELECT o.number FROM sales.orders o WHERE o.id = m.source_id)
                 WHEN 'POS_TICKET' THEN coalesce((SELECT o.number FROM sales.orders o WHERE o.id = m.source_id), (SELECT pt.ticket_number FROM pos.pos_tickets pt WHERE pt.order_id = m.source_id))
               END AS source_number,
               ${userLabel('u')} AS created_by_name
        FROM inventory.stock_movements m
        JOIN inventory.stock_locations lf ON lf.id = m.from_location_id
        JOIN inventory.stock_locations lt ON lt.id = m.to_location_id
        JOIN catalog.product_variants v ON v.id = m.variant_id
        JOIN catalog.products p ON p.id = v.product_id
        LEFT JOIN inventory.product_batches pb ON pb.id = m.batch_id
        JOIN core.users u ON u.id = m.created_by
        WHERE m.occurred_at >= ${from}::date
          ${query.to ? sql`AND m.occurred_at < ${query.to}::date + 1` : sql``}
          ${scope}
          ${query.locationId ? sql`AND (m.from_location_id = ${query.locationId}::uuid OR m.to_location_id = ${query.locationId}::uuid)` : sql``}
          ${query.variantId ? sql`AND m.variant_id = ${query.variantId}::uuid` : sql``}
          ${query.reason ? sql`AND m.reason = ${query.reason}` : sql``}
          ${after ? sql`AND (m.occurred_at, m.id) < (${after[0]}::timestamptz, ${after[1]}::uuid)` : sql``}
        ORDER BY m.occurred_at DESC, m.id DESC
        LIMIT ${query.limit + 1}`.execute(db);
      const page = rows.rows.slice(0, query.limit);
      const last = page[page.length - 1];
      return {
        items: page.map((r) => ({
          id: r.id,
          occurredAt: r.occurred_at.toISOString(),
          variantId: r.variant_id,
          sku: r.sku,
          name: r.name,
          batchNumber: r.batch_number,
          fromLocationId: r.from_location_id,
          fromCode: r.from_code,
          fromType: r.from_type,
          toLocationId: r.to_location_id,
          toCode: r.to_code,
          toType: r.to_type,
          quantity: Quantity.of(r.quantity).toString(),
          unitCost: new Decimal(r.unit_cost).toFixed(2, Decimal.ROUND_HALF_UP),
          reason: r.reason,
          sourceType: r.source_type,
          sourceId: r.source_id,
          sourceNumber: r.source_number,
          createdByName: r.created_by_name,
        })),
        nextCursor: rows.rows.length > query.limit && last ? encodeCursor([last.occurred_at.toISOString(), last.id]) : null,
      };
    });
  }

  batches(ctx: RequestContext, query: Inventory.BatchListQuery): Promise<{ items: Inventory.Batch[]; nextCursor: string | null }> {
    const branches = ctx.grants.branchesFor('stock.read');
    return this.uow.read(ctx, async (db) => {
      if (branches !== '*' && branches.length === 0) return { items: [], nextCursor: null };
      const after = decodeCursor(query.cursor, 2);
      const rows = await sql<{
        id: string; variant_id: string; sku: string; name: string; batch_number: string; expiry_date: string | null; days: number | null;
        on_hand: string; locations: Array<{ locationId: string; locationCode: string; onHand: string }> | null; created_at: Date; sort_key: string;
      }>`
        SELECT pb.id, pb.variant_id, v.sku, ${productName(ctx)} AS name, pb.batch_number, pb.expiry_date::text,
               (pb.expiry_date - current_date)::int AS days, coalesce(st.on_hand, 0)::text AS on_hand, st.locations, pb.created_at,
               coalesce(pb.expiry_date::text, '9999-12-31') AS sort_key
        FROM inventory.product_batches pb
        JOIN catalog.product_variants v ON v.id = pb.variant_id
        JOIN catalog.products p ON p.id = v.product_id
        LEFT JOIN LATERAL (
          SELECT sum(b.on_hand) AS on_hand,
                 jsonb_agg(jsonb_build_object('locationId', l.id, 'locationCode', l.code, 'onHand', b.on_hand::text) ORDER BY l.code) AS locations
          FROM inventory.stock_balances b JOIN inventory.stock_locations l ON l.id = b.location_id
          WHERE b.batch_id = pb.id AND b.on_hand > 0 ${branchFilter('l.branch_id', branches)}
        ) st ON true
        WHERE p.company_id = ${ctx.companyId}::uuid
          ${query.variantId ? sql`AND pb.variant_id = ${query.variantId}::uuid` : sql``}
          ${query.search ? sql`AND (pb.batch_number ILIKE ${likePattern(query.search)} OR v.sku ILIKE ${likePattern(query.search)} OR p.code ILIKE ${likePattern(query.search)})` : sql``}
          ${query.expiringWithinDays !== undefined ? sql`AND pb.expiry_date <= current_date + ${query.expiringWithinDays}::int` : sql``}
          ${query.onlyInStock ? sql`AND st.on_hand > 0` : sql``}
          ${after ? sql`AND (coalesce(pb.expiry_date::text, '9999-12-31'), pb.id) > (${after[0]}, ${after[1]}::uuid)` : sql``}
        ORDER BY sort_key, pb.id
        LIMIT ${query.limit + 1}`.execute(db);
      const page = rows.rows.slice(0, query.limit);
      const last = page[page.length - 1];
      return {
        items: page.map((r) => ({
          id: r.id,
          variantId: r.variant_id,
          sku: r.sku,
          name: r.name,
          batchNumber: r.batch_number,
          expiryDate: r.expiry_date,
          daysToExpiry: r.days,
          onHand: Quantity.of(r.on_hand).toString(),
          locations: (r.locations ?? []).map((l) => ({ ...l, onHand: Quantity.of(l.onHand).toString() })),
          createdAt: r.created_at.toISOString(),
        })),
        nextCursor: rows.rows.length > query.limit && last ? encodeCursor([last.sort_key, last.id]) : null,
      };
    });
  }

  /** Création d'un lot (réception sans module achats, stock initial) : article suivi par lot uniquement. */
  createBatch(ctx: RequestContext, body: Inventory.CreateBatchBody): Promise<Inventory.Batch> {
    return this.uow.run(ctx, { reason: 'Création d’un lot' }, async (tx) => {
      const variant = await sql<{ tracking: string }>`
        SELECT p.tracking FROM catalog.product_variants v JOIN catalog.products p ON p.id = v.product_id
        WHERE v.id = ${body.variantId}::uuid AND p.company_id = ${ctx.companyId}::uuid`.execute(tx.db);
      const tracking = variant.rows[0]?.tracking;
      if (!tracking) throw new AppError('INVALID_REFERENCE', undefined, { field: 'variantId' });
      if (tracking === 'NONE') throw new AppError('BUSINESS_RULE_VIOLATED', 'Article non suivi par lot : modifiez son suivi dans la fiche produit');
      if (tracking === 'BATCH_EXPIRY' && !body.expiryDate) {
        throw new AppError('VALIDATION_FAILED', undefined, { errors: [{ path: 'body.expiryDate', message: 'Date de péremption obligatoire pour cet article', code: 'invalid' }] });
      }
      const exists = await tx.db
        .selectFrom('inventory.product_batches')
        .select('id')
        .where('variant_id', '=', body.variantId)
        .where('batch_number', '=', body.batchNumber)
        .executeTakeFirst();
      if (exists) throw new AppError('CONFLICT', 'Ce numéro de lot existe déjà pour cet article', { batchId: exists.id });
      const row = await tx.db
        .insertInto('inventory.product_batches')
        .values({ variant_id: body.variantId, batch_number: body.batchNumber, expiry_date: body.expiryDate ?? null })
        .returning(['id', 'created_at'])
        .executeTakeFirstOrThrow();
      const info = await sql<{ sku: string; name: string }>`
        SELECT v.sku, ${productName(ctx)} AS name FROM catalog.product_variants v JOIN catalog.products p ON p.id = v.product_id WHERE v.id = ${body.variantId}::uuid`.execute(tx.db);
      const days = body.expiryDate ? Math.round((Date.parse(body.expiryDate) - Date.parse(new Date().toISOString().slice(0, 10))) / 86_400_000) : null;
      return {
        id: row.id,
        variantId: body.variantId,
        sku: info.rows[0]!.sku,
        name: info.rows[0]!.name,
        batchNumber: body.batchNumber,
        expiryDate: body.expiryDate ?? null,
        daysToExpiry: days,
        onHand: Quantity.zero().toString(),
        locations: [],
        createdAt: row.created_at.toISOString(),
      };
    });
  }

  reservations(ctx: RequestContext, query: Inventory.ReservationListQuery): Promise<{ items: Inventory.Reservation[]; nextCursor: string | null }> {
    const branches = ctx.grants.branchesFor('stock.read');
    return this.uow.read(ctx, async (db) => {
      if (branches !== '*' && branches.length === 0) return { items: [], nextCursor: null };
      const after = decodeCursor(query.cursor, 2);
      const rows = await sql<{
        id: string; status: Inventory.Reservation['status']; variant_id: string; sku: string; name: string; batch_number: string | null;
        location_id: string; location_code: string; quantity: string; order_id: string | null; order_number: string | null; customer_name: string | null;
        expires_at: Date | null; created_at: Date;
      }>`
        SELECT r.id, r.status, r.variant_id, v.sku, ${productName(ctx)} AS name, pb.batch_number, r.location_id, l.code AS location_code,
               r.quantity, o.id AS order_id, o.number AS order_number, c.display_name AS customer_name, r.expires_at, r.created_at
        FROM inventory.stock_reservations r
        JOIN inventory.stock_locations l ON l.id = r.location_id
        JOIN catalog.product_variants v ON v.id = r.variant_id
        JOIN catalog.products p ON p.id = v.product_id
        LEFT JOIN inventory.product_batches pb ON pb.id = r.batch_id
        LEFT JOIN sales.order_lines ol ON ol.id = r.order_line_id
        LEFT JOIN sales.orders o ON o.id = ol.order_id
        LEFT JOIN sales.customers c ON c.id = o.customer_id
        WHERE r.status = ${query.status ?? 'ACTIVE'} ${branchFilter('l.branch_id', branches)}
          ${query.locationId ? sql`AND r.location_id = ${query.locationId}::uuid` : sql``}
          ${after ? sql`AND (r.created_at, r.id) < (${after[0]}::timestamptz, ${after[1]}::uuid)` : sql``}
        ORDER BY r.created_at DESC, r.id DESC
        LIMIT ${query.limit + 1}`.execute(db);
      const page = rows.rows.slice(0, query.limit);
      const last = page[page.length - 1];
      return {
        items: page.map((r) => ({
          id: r.id,
          status: r.status,
          variantId: r.variant_id,
          sku: r.sku,
          name: r.name,
          batchNumber: r.batch_number,
          locationId: r.location_id,
          locationCode: r.location_code,
          quantity: Quantity.of(r.quantity).toString(),
          orderId: r.order_id,
          orderNumber: r.order_number,
          customerName: r.customer_name,
          expiresAt: r.expires_at?.toISOString() ?? null,
          createdAt: r.created_at.toISOString(),
        })),
        nextCursor: rows.rows.length > query.limit && last ? encodeCursor([last.created_at.toISOString(), last.id]) : null,
      };
    });
  }
}
