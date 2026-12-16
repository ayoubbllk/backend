import { Injectable } from '@nestjs/common';
import type { Pos } from '@erp/contracts';
import { Money, Quantity, type RequestContext } from '@erp/kernel';
import { sql } from 'kysely';
import { assertAllowed, notFound, UnitOfWork } from '../../platform';
import { PricingApi } from '../../pricing';

/** Lectures de la caisse et de son pilotage dans l'ERP (CQRS léger : SQL direct vers le DTO). */
@Injectable()
export class PosQueries {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly pricing: PricingApi,
  ) {}

  /** Postes des magasins où l'utilisateur peut vendre, avec leur session en cours. */
  terminals(ctx: RequestContext): Promise<Pos.PosTerminal[]> {
    return this.uow.read(ctx, async (db) => {
      const rows = await db
        .selectFrom('pos.pos_terminals as t')
        .innerJoin('core.stores as s', 's.id', 't.store_id')
        .leftJoin('pos.pos_sessions as ps', (join) => join.onRef('ps.terminal_id', '=', 't.id').on('ps.status', 'in', ['OPEN', 'CLOSING']))
        .select(['t.id', 't.code', 's.id as store_id', 's.name as store_name', 's.branch_id', 'ps.id as session_id', 'ps.status as session_status'])
        .where('t.status', '=', 'ACTIVE')
        .where('s.status', '=', 'ACTIVE')
        .orderBy('s.name')
        .orderBy('t.code')
        .execute();
      return rows
        .filter((r) => ctx.grants.allows('pos.sell', { branchId: r.branch_id, storeId: r.store_id }))
        .map((r) => ({
          id: r.id,
          code: r.code,
          storeId: r.store_id,
          storeName: r.store_name,
          branchId: r.branch_id,
          openSessionId: r.session_id,
          openSessionStatus: r.session_status as Pos.PosTerminal['openSessionStatus'],
        }));
    });
  }

  /**
   * Articles vendables du magasin du poste : unité de vente de base, prix résolu par
   * le moteur serveur (indicatif : la vente recalcule), stock disponible du magasin.
   */
  products(ctx: RequestContext, terminalId: string, customerId: string | undefined): Promise<Pos.PosProduct[]> {
    return this.uow.read(ctx, async (db) => {
      const terminal = await db
        .selectFrom('pos.pos_terminals as t')
        .innerJoin('core.stores as s', 's.id', 't.store_id')
        .select(['s.id as store_id', 's.branch_id', 's.default_location_id'])
        .where('t.id', '=', terminalId)
        .executeTakeFirst();
      if (!terminal) throw notFound('pos_terminal');
      assertAllowed(ctx, 'pos.sell', { branchId: terminal.branch_id, storeId: terminal.store_id });

      const rows = await sql<{
        variant_id: string; product_unit_id: string; sku: string; name: string; unit_label: string;
        category_id: string; category_name: string; unit_price: string | null; tax_rate: string; available: string | null; barcodes: string[] | null;
      }>`
        SELECT v.id AS variant_id, pu.id AS product_unit_id, v.sku,
               coalesce(t.name, tf.name, p.code) AS name,
               coalesce(u.name, u.code) AS unit_label,
               p.category_id, coalesce(ct.name, ctf.name, c.slug) AS category_name,
               rp.unit_price, tr.rate::text AS tax_rate,
               (SELECT sum(b.on_hand - b.reserved) FROM inventory.stock_balances b
                 WHERE b.location_id = ${terminal.default_location_id} AND b.variant_id = v.id) AS available,
               (SELECT array_agg(pb.barcode ORDER BY pb.barcode) FROM catalog.product_barcodes pb WHERE pb.product_unit_id = pu.id) AS barcodes
        FROM catalog.product_variants v
        JOIN catalog.products p ON p.id = v.product_id
        JOIN catalog.categories c ON c.id = p.category_id
        JOIN catalog.tax_rates tr ON tr.id = p.tax_rate_id
        JOIN LATERAL (
          SELECT x.id, x.unit_id FROM catalog.product_units x
          WHERE x.variant_id = v.id AND x.is_sales_unit ORDER BY x.factor, x.id LIMIT 1
        ) pu ON true
        JOIN catalog.units u ON u.id = pu.unit_id
        LEFT JOIN catalog.product_translations t ON t.product_id = p.id AND t.locale = ${ctx.locale}
        LEFT JOIN catalog.product_translations tf ON tf.product_id = p.id AND tf.locale = 'fr'
        LEFT JOIN catalog.category_translations ct ON ct.category_id = c.id AND ct.locale = ${ctx.locale}
        LEFT JOIN catalog.category_translations ctf ON ctf.category_id = c.id AND ctf.locale = 'fr'
        LEFT JOIN LATERAL catalog.resolve_price(${ctx.companyId}::uuid, ${customerId ?? null}::uuid, v.id, 1, pu.id, ${terminal.branch_id}::uuid) rp ON true
        WHERE v.status = 'ACTIVE' AND p.status = 'ACTIVE' AND rp.unit_price IS NOT NULL
        ORDER BY category_name, name`.execute(db);

      const promotions = await this.pricing.automaticPromotions({ db, ctx }, 'POS');
      return rows.rows.map((r) => ({
        promotions: promotions
          .filter((p) => p.target.kind === 'ALL' || (p.target.kind === 'CATEGORIES' ? p.target.ids.includes(r.category_id) : p.target.ids.includes(r.variant_id)))
          .map((p) => ({
            code: p.code,
            type: p.type,
            ...(p.percent ? { percent: p.percent } : {}),
            ...(p.amountPerUnit ? { amountPerUnit: p.amountPerUnit } : {}),
            ...(p.minQty ? { minQty: p.minQty } : {}),
            ...(p.buyQty ? { buyQty: p.buyQty } : {}),
            ...(p.getQty ? { getQty: p.getQty } : {}),
          })),
        variantId: r.variant_id,
        productUnitId: r.product_unit_id,
        sku: r.sku,
        name: r.name,
        unitLabel: r.unit_label,
        categoryId: r.category_id,
        categoryName: r.category_name,
        unitPrice: r.unit_price === null ? null : Money.of(r.unit_price).toString(),
        taxRate: r.tax_rate,
        available: Quantity.of(r.available ?? '0').toString(),
        barcodes: r.barcodes ?? [],
      }));
    });
  }

  /** Sessions de caisse des magasins du périmètre « pos.approve_difference ». */
  sessions(ctx: RequestContext, query: Pos.PosSessionListQuery): Promise<Pos.PosSessionSummary[]> {
    const branches = ctx.grants.branchesFor('pos.approve_difference');
    return this.uow.read(ctx, async (db) => {
      if (branches !== '*' && branches.length === 0) return [];
      const scope = branches === '*' ? sql`true` : sql`s.branch_id = ANY (${[...branches]}::uuid[])`;
      const rows = await sql<{
        id: string; terminal_code: string; store_name: string; status: string; opened_at: Date; opened_by_name: string;
        closed_at: Date | null; opening_float: string; expected_cash: string | null; counted_cash: string | null;
        difference: string | null; sale_count: string; sales_total: string | null;
      }>`
        SELECT ps.id, t.code AS terminal_code, s.name AS store_name, ps.status, ps.opened_at,
               coalesce(u.email::text, u.phone, '—') AS opened_by_name,
               ps.closed_at, ps.opening_float, ps.expected_cash, ps.counted_cash, ps.difference,
               (SELECT count(*) FROM pos.pos_tickets pt WHERE pt.session_id = ps.id) AS sale_count,
               (SELECT sum(o.grand_total) FROM pos.pos_tickets pt JOIN sales.orders o ON o.id = pt.order_id WHERE pt.session_id = ps.id) AS sales_total
        FROM pos.pos_sessions ps
        JOIN pos.pos_terminals t ON t.id = ps.terminal_id
        JOIN core.stores s ON s.id = t.store_id
        JOIN core.users u ON u.id = ps.opened_by
        WHERE ${scope} ${query.status ? sql`AND ps.status = ${query.status}` : sql``}
        ORDER BY ps.opened_at DESC
        LIMIT ${query.limit}`.execute(db);
      return rows.rows.map((r) => ({
        id: r.id,
        terminalCode: r.terminal_code,
        storeName: r.store_name,
        status: r.status as Pos.PosSessionSummary['status'],
        openedAt: r.opened_at.toISOString(),
        openedByName: r.opened_by_name,
        closedAt: r.closed_at?.toISOString() ?? null,
        openingFloat: Money.of(r.opening_float).toString(),
        expectedCash: r.expected_cash === null ? null : Money.of(r.expected_cash).toString(),
        countedCash: r.counted_cash === null ? null : Money.of(r.counted_cash).toString(),
        difference: r.difference === null ? null : Money.of(r.difference).toString(),
        saleCount: Number(r.sale_count),
        salesTotal: Money.of(r.sales_total ?? '0').toString(),
      }));
    });
  }
}
