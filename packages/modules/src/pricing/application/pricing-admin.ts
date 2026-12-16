import { Injectable } from '@nestjs/common';
import type { Pricing } from '@erp/contracts';
import { AppError, Money, Quantity, requireUserId, type RequestContext } from '@erp/kernel';
import { sql } from 'kysely';
import { assertAllowed, notFound, type TxContext, UnitOfWork } from '../../platform';
import { PricingApi } from './pricing-api';

function companyOf(ctx: RequestContext): string {
  if (!ctx.companyId) throw new AppError('COMPANY_REQUIRED');
  return ctx.companyId;
}

interface ItemRow {
  id: string;
  price_list_id: string;
  price_list_code: string;
  price_list_name: string;
  variant_id: string;
  sku: string;
  name: string;
  product_unit_id: string | null;
  unit_code: string | null;
  min_qty: string;
  unit_price: string;
  valid_from: Date;
  valid_to: Date | null;
  current: boolean;
}

function toItem(r: ItemRow): Pricing.PriceItem {
  return {
    id: r.id,
    priceListId: r.price_list_id,
    priceListCode: r.price_list_code,
    priceListName: r.price_list_name,
    variantId: r.variant_id,
    sku: r.sku,
    name: r.name,
    productUnitId: r.product_unit_id,
    unitCode: r.unit_code,
    minQty: Quantity.of(r.min_qty).toString(),
    unitPrice: Money.of(r.unit_price).toString(),
    validFrom: r.valid_from.toISOString(),
    validTo: r.valid_to?.toISOString() ?? null,
    current: r.current,
  };
}

/**
 * Administration de la tarification (cadrage §5.2, §9.2) : listes, prix datés à
 * paliers, attributions client/segment, promotions, coupons, dérogations.
 * Un prix n'est jamais écrasé : un changement clôt la période en cours et en ouvre
 * une nouvelle (la contrainte d'exclusion de la base interdit tout chevauchement) ;
 * chaque changement incrémente la version de la liste (invalidation du cache des prix).
 */
@Injectable()
export class PricingAdmin {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly pricing: PricingApi,
  ) {}

  // ------------------------------------------------------------------ listes

  lists(ctx: RequestContext): Promise<Pricing.PriceList[]> {
    return this.uow.read(ctx, async (db) => {
      const rows = await sql<{
        id: string; code: string; name: string; type: string; priority: number; branch_id: string | null; branch_name: string | null;
        prices_include_tax: boolean; status: string; version: string; items: string; assignments: string;
      }>`
        SELECT l.id, l.code, l.name, l.type, l.priority, l.branch_id, b.name AS branch_name, l.prices_include_tax, l.status, l.version,
               (SELECT count(*) FROM catalog.price_list_items i WHERE i.price_list_id = l.id AND i.validity @> now()) AS items,
               (SELECT count(*) FROM catalog.price_list_assignments a WHERE a.price_list_id = l.id AND a.validity @> now()) AS assignments
        FROM catalog.price_lists l LEFT JOIN core.branches b ON b.id = l.branch_id
        WHERE l.company_id = ${companyOf(ctx)}::uuid
        ORDER BY l.priority DESC, l.code`.execute(db);
      return rows.rows.map((l) => ({
        id: l.id,
        code: l.code,
        name: l.name,
        type: l.type as Pricing.PriceList['type'],
        priority: l.priority,
        branchId: l.branch_id,
        branchName: l.branch_name,
        pricesIncludeTax: l.prices_include_tax,
        status: l.status as Pricing.PriceList['status'],
        version: Number(l.version),
        activeItemCount: Number(l.items),
        assignmentCount: Number(l.assignments),
      }));
    });
  }

  createList(ctx: RequestContext, body: Pricing.CreatePriceListBody): Promise<{ id: string }> {
    const companyId = companyOf(ctx);
    assertAllowed(ctx, 'prices.manage', {});
    return this.uow.run(ctx, { reason: `Liste de prix ${body.code}` }, async (tx) => {
      const l = await tx.db
        .insertInto('catalog.price_lists')
        .values({ company_id: companyId, code: body.code, name: body.name, type: body.type, priority: body.priority, branch_id: body.branchId ?? null, prices_include_tax: body.pricesIncludeTax, status: 'ACTIVE' })
        .returning('id')
        .executeTakeFirstOrThrow();
      return { id: l.id };
    });
  }

  updateList(ctx: RequestContext, id: string, body: Pricing.UpdatePriceListBody): Promise<void> {
    assertAllowed(ctx, 'prices.manage', {});
    return this.uow.run(ctx, { reason: 'Modification d’une liste de prix' }, async (tx) => {
      const r = await tx.db
        .updateTable('catalog.price_lists')
        .set({
          ...(body.name !== undefined && { name: body.name }),
          ...(body.priority !== undefined && { priority: body.priority }),
          ...(body.status !== undefined && { status: body.status }),
          version: sql<string>`version + 1`,
        })
        .where('id', '=', id)
        .executeTakeFirst();
      if (!r.numUpdatedRows) throw notFound('price_list');
    });
  }

  // ------------------------------------------------------------------ prix

  items(ctx: RequestContext, listId: string | null, q: Pricing.PriceItemQuery): Promise<Pricing.PriceItem[]> {
    const companyId = companyOf(ctx);
    return this.uow.read(ctx, async (db) => {
      const pattern = q.search ? `%${q.search.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
      const rows = await sql<ItemRow>`
        SELECT i.id, l.id AS price_list_id, l.code AS price_list_code, l.name AS price_list_name, i.variant_id, v.sku,
               coalesce(t.name, p.code) AS name, i.product_unit_id, u.code AS unit_code, i.min_qty::text AS min_qty, i.unit_price::text AS unit_price,
               lower(i.validity) AS valid_from, upper(i.validity) AS valid_to, i.validity @> now() AS current
        FROM catalog.price_list_items i
        JOIN catalog.price_lists l ON l.id = i.price_list_id
        JOIN catalog.product_variants v ON v.id = i.variant_id
        JOIN catalog.products p ON p.id = v.product_id
        LEFT JOIN catalog.product_translations t ON t.product_id = p.id AND t.locale = 'fr'
        LEFT JOIN catalog.product_units pu ON pu.id = i.product_unit_id
        LEFT JOIN catalog.units u ON u.id = pu.unit_id
        WHERE l.company_id = ${companyId}::uuid
          ${listId ? sql`AND l.id = ${listId}::uuid` : sql``}
          ${q.variantId ? sql`AND i.variant_id = ${q.variantId}::uuid` : sql``}
          ${q.history ? sql`` : sql`AND (i.validity @> now() OR lower(i.validity) > now())`}
          ${pattern ? sql`AND (v.sku ILIKE ${pattern} OR core.immutable_unaccent(coalesce(t.name, '')) ILIKE core.immutable_unaccent(${pattern}))` : sql``}
        ORDER BY l.priority DESC, l.code, v.sku, i.product_unit_id NULLS FIRST, i.min_qty, lower(i.validity) DESC
        LIMIT 500`.execute(db);
      return rows.rows.map(toItem);
    });
  }

  /** Nouveau prix à partir d'une date : la période en cours est close à cette date, jamais écrasée. */
  setPrice(ctx: RequestContext, listId: string, body: Pricing.SetPriceBody): Promise<Pricing.PriceItem[]> {
    assertAllowed(ctx, 'prices.manage', {});
    return this.uow.run(ctx, { reason: body.reason }, async (tx) => {
      await this.lockList(tx, listId);
      if (body.productUnitId) {
        const unit = await tx.db.selectFrom('catalog.product_units').select('id').where('id', '=', body.productUnitId).where('variant_id', '=', body.variantId).executeTakeFirst();
        if (!unit) throw new AppError('INVALID_REFERENCE', 'Conditionnement d’une autre variante');
      }
      // Sans date : l'heure de la transaction (now()), la même que celle des lectures « en cours ».
      const from = body.validFrom ? sql`${body.validFrom}::timestamptz` : sql`now()`;
      const unitFilter = body.productUnitId ? sql`i.product_unit_id = ${body.productUnitId}::uuid` : sql`i.product_unit_id IS NULL`;
      const future = await sql<{ id: string }>`
        SELECT i.id FROM catalog.price_list_items i
        WHERE i.price_list_id = ${listId}::uuid AND i.variant_id = ${body.variantId}::uuid AND ${unitFilter} AND i.min_qty = ${body.minQty}::numeric
          AND lower(i.validity) >= ${from}`.execute(tx.db);
      if (future.rows.length) throw new AppError('BUSINESS_RULE_VIOLATED', 'Un prix est déjà programmé à cette date ou après : terminez-le d’abord');
      await sql`
        UPDATE catalog.price_list_items i SET validity = tstzrange(lower(i.validity), ${from})
        WHERE i.price_list_id = ${listId}::uuid AND i.variant_id = ${body.variantId}::uuid AND ${unitFilter} AND i.min_qty = ${body.minQty}::numeric
          AND i.validity @> ${from}`.execute(tx.db);
      await sql`
        INSERT INTO catalog.price_list_items (price_list_id, variant_id, product_unit_id, min_qty, unit_price, validity)
        VALUES (${listId}::uuid, ${body.variantId}::uuid, ${body.productUnitId ?? null}::uuid, ${body.minQty}::numeric, ${body.unitPrice}::numeric, tstzrange(${from}, NULL))`.execute(tx.db);
      await this.bump(tx, listId);
      return this.itemsIn(tx, listId, body.variantId);
    });
  }

  /** Fin d'un prix : la période est close maintenant (l'article n'a plus de prix dans cette liste). */
  endPrice(ctx: RequestContext, itemId: string, reason: string): Promise<void> {
    assertAllowed(ctx, 'prices.manage', {});
    return this.uow.run(ctx, { reason }, async (tx) => {
      const item = await tx.db.selectFrom('catalog.price_list_items').select(['price_list_id']).where('id', '=', itemId).executeTakeFirst();
      if (!item) throw notFound('price_item');
      await this.lockList(tx, item.price_list_id);
      const r = await sql`
        UPDATE catalog.price_list_items SET validity = tstzrange(lower(validity), greatest(lower(validity) + interval '1 second', now()))
        WHERE id = ${itemId}::uuid AND (upper(validity) IS NULL OR upper(validity) > now())`.execute(tx.db);
      if (!r.numAffectedRows) throw new AppError('INVALID_TRANSITION', 'Ce prix est déjà terminé');
      await this.bump(tx, item.price_list_id);
    });
  }

  // ------------------------------------------------------------------ attributions

  assignments(ctx: RequestContext, listId: string): Promise<Pricing.PriceAssignment[]> {
    return this.uow.read(ctx, async (db) => {
      const rows = await sql<{
        id: string; customer_id: string | null; customer_name: string | null; segment: string | null; branch_id: string | null;
        branch_name: string | null; priority: number; valid_from: Date; valid_to: Date | null;
      }>`
        SELECT a.id, a.customer_id, c.display_name AS customer_name, a.segment, a.branch_id, b.name AS branch_name, a.priority,
               lower(a.validity) AS valid_from, upper(a.validity) AS valid_to
        FROM catalog.price_list_assignments a
        LEFT JOIN sales.customers c ON c.id = a.customer_id
        LEFT JOIN core.branches b ON b.id = a.branch_id
        WHERE a.price_list_id = ${listId}::uuid AND (upper(a.validity) IS NULL OR upper(a.validity) > now())
        ORDER BY a.priority DESC, lower(a.validity)`.execute(db);
      return rows.rows.map((a) => ({
        id: a.id,
        customerId: a.customer_id,
        customerName: a.customer_name,
        segment: a.segment,
        branchId: a.branch_id,
        branchName: a.branch_name,
        priority: a.priority,
        validFrom: a.valid_from.toISOString(),
        validTo: a.valid_to?.toISOString() ?? null,
      }));
    });
  }

  assign(ctx: RequestContext, listId: string, body: Pricing.CreateAssignmentBody): Promise<{ id: string }> {
    assertAllowed(ctx, 'prices.manage', {});
    return this.uow.run(ctx, { reason: body.customerId ? 'Prix négociés attribués à un client' : `Liste attribuée au segment ${body.segment}` }, async (tx) => {
      await this.lockList(tx, listId);
      const row = await sql<{ id: string }>`
        INSERT INTO catalog.price_list_assignments (price_list_id, customer_id, segment, branch_id, priority, validity)
        VALUES (${listId}::uuid, ${body.customerId ?? null}::uuid, ${body.segment ?? null}, ${body.branchId ?? null}::uuid, ${body.priority},
                tstzrange(now(), ${body.validUntil ?? null}::timestamptz))
        RETURNING id`.execute(tx.db);
      await this.bump(tx, listId);
      return { id: row.rows[0]!.id };
    });
  }

  endAssignment(ctx: RequestContext, assignmentId: string): Promise<void> {
    assertAllowed(ctx, 'prices.manage', {});
    return this.uow.run(ctx, { reason: 'Fin d’une attribution de liste de prix' }, async (tx) => {
      const r = await sql<{ price_list_id: string }>`
        UPDATE catalog.price_list_assignments SET validity = tstzrange(lower(validity), greatest(lower(validity) + interval '1 second', now()))
        WHERE id = ${assignmentId}::uuid AND (upper(validity) IS NULL OR upper(validity) > now())
        RETURNING price_list_id`.execute(tx.db);
      if (!r.rows[0]) throw notFound('assignment');
      await this.bump(tx, r.rows[0].price_list_id);
    });
  }

  // ------------------------------------------------------------------ simulation

  /** Le prix que le serveur appliquerait : même moteur que la caisse, la boutique et le mobile. */
  resolve(ctx: RequestContext, q: Pricing.ResolveQuery): Promise<Pricing.ResolvedPrice> {
    return this.uow.run(ctx, {}, async (tx) => {
      const unit = await tx.db
        .selectFrom('catalog.product_units')
        .select('id')
        .where('variant_id', '=', q.variantId)
        .where('factor', '=', '1')
        .executeTakeFirst();
      if (!unit) throw notFound('variant');
      const [line] = await this.pricing.quote(tx, [{ variantId: q.variantId, productUnitId: unit.id, quantity: q.quantity }], {
        customerId: q.customerId ?? null,
        branchId: q.branchId ?? null,
        channel: q.channel,
      });
      if (!line) {
        return { variantId: q.variantId, priceListId: null, priceListCode: null, priceListType: null, unitPrice: null, minQty: null, pricesIncludeTax: null, promotion: null, netLineTotal: null };
      }
      const list = await tx.db.selectFrom('catalog.price_lists').select(['code', 'type']).where('id', '=', line.priceListId).executeTakeFirstOrThrow();
      return {
        variantId: q.variantId,
        priceListId: line.priceListId,
        priceListCode: list.code,
        priceListType: list.type,
        unitPrice: line.unitPrice.toString(),
        minQty: null,
        pricesIncludeTax: line.pricesIncludeTax,
        promotion: line.promotion ? { code: line.promotion.code, discount: line.promotion.discount.toString() } : null,
        netLineTotal: line.amounts.totalInclTax.toString(),
      };
    });
  }

  // ------------------------------------------------------------------ promotions et coupons

  promotions(ctx: RequestContext): Promise<Pricing.Promotion[]> {
    return this.uow.read(ctx, async (db) => {
      const rows = await sql<{
        id: string; code: string; type: string; rules: Pricing.PromotionRules; valid_from: Date; valid_to: Date | null; channels: string[];
        max_uses: number | null; status: string; coupons: string;
      }>`
        SELECT p.id, p.code, p.type, p.rules, lower(p.validity) AS valid_from, upper(p.validity) AS valid_to, p.channels, p.max_uses, p.status,
               (SELECT count(*) FROM catalog.coupons c WHERE c.promotion_id = p.id) AS coupons
        FROM catalog.promotions p WHERE p.company_id = ${companyOf(ctx)}::uuid
        ORDER BY (p.status = 'ACTIVE') DESC, lower(p.validity) DESC`.execute(db);
      return rows.rows.map((p) => ({
        id: p.id,
        code: p.code,
        type: p.type as Pricing.Promotion['type'],
        rules: { ...p.rules, target: p.rules.target ?? { kind: 'ALL' as const } },
        validFrom: p.valid_from.toISOString(),
        validTo: p.valid_to?.toISOString() ?? null,
        channels: p.channels as Pricing.Promotion['channels'],
        maxUses: p.max_uses,
        status: p.status as Pricing.Promotion['status'],
        couponCount: Number(p.coupons),
        automatic: Number(p.coupons) === 0,
      }));
    });
  }

  createPromotion(ctx: RequestContext, body: Pricing.CreatePromotionBody): Promise<{ id: string }> {
    const companyId = companyOf(ctx);
    assertAllowed(ctx, 'promotions.manage', {});
    return this.uow.run(ctx, { reason: `Promotion ${body.code}` }, async (tx) => {
      const row = await sql<{ id: string }>`
        INSERT INTO catalog.promotions (company_id, code, type, rules, validity, channels, max_uses, status)
        VALUES (${companyId}::uuid, ${body.code}, ${body.type}, ${JSON.stringify(body.rules)}::jsonb,
                tstzrange(${body.validFrom}::timestamptz, ${body.validTo ?? null}::timestamptz), ${body.channels}::text[], ${body.maxUses ?? null}, 'DRAFT')
        RETURNING id`.execute(tx.db);
      return { id: row.rows[0]!.id };
    });
  }

  /** Brouillon → active → en pause / terminée. Une promotion terminée ne se réactive pas. */
  setPromotionStatus(ctx: RequestContext, id: string, body: Pricing.SetPromotionStatusBody): Promise<void> {
    assertAllowed(ctx, 'promotions.manage', {});
    const allowed: Record<string, string[]> = { DRAFT: ['ACTIVE', 'ENDED'], ACTIVE: ['PAUSED', 'ENDED'], PAUSED: ['ACTIVE', 'ENDED'], ENDED: [] };
    return this.uow.run(ctx, { reason: body.reason }, async (tx) => {
      const p = await tx.db.selectFrom('catalog.promotions').select('status').where('id', '=', id).forUpdate().executeTakeFirst();
      if (!p) throw notFound('promotion');
      if (!allowed[p.status]?.includes(body.status)) throw new AppError('INVALID_TRANSITION', undefined, { from: p.status, to: body.status });
      await tx.db.updateTable('catalog.promotions').set({ status: body.status }).where('id', '=', id).execute();
    });
  }

  coupons(ctx: RequestContext, promotionId: string): Promise<Pricing.Coupon[]> {
    return this.uow.read(ctx, async (db) => {
      const rows = await db
        .selectFrom('catalog.coupons')
        .select(['id', sql<string>`code::text`.as('code'), 'max_uses', 'max_uses_per_customer', 'used_count'])
        .where('promotion_id', '=', promotionId)
        .orderBy('created_at')
        .execute();
      return rows.map((c) => ({ id: c.id, code: c.code, maxUses: c.max_uses, maxUsesPerCustomer: c.max_uses_per_customer, usedCount: c.used_count ?? 0 }));
    });
  }

  createCoupon(ctx: RequestContext, promotionId: string, body: Pricing.CreateCouponBody): Promise<{ id: string }> {
    assertAllowed(ctx, 'promotions.manage', {});
    return this.uow.run(ctx, { reason: `Coupon ${body.code}` }, async (tx) => {
      const p = await tx.db.selectFrom('catalog.promotions').select('id').where('id', '=', promotionId).executeTakeFirst();
      if (!p) throw notFound('promotion');
      const c = await tx.db
        .insertInto('catalog.coupons')
        .values({ promotion_id: promotionId, code: body.code, max_uses: body.maxUses ?? null, max_uses_per_customer: body.maxUsesPerCustomer ?? null })
        .returning('id')
        .executeTakeFirstOrThrow();
      return { id: c.id };
    });
  }

  // ------------------------------------------------------------------ dérogations

  overrides(ctx: RequestContext, status: Pricing.PriceOverride['status'] | undefined): Promise<Pricing.PriceOverride[]> {
    return this.uow.read(ctx, async (db) => {
      const rows = await sql<{
        id: string; order_id: string; order_number: string; line_no: number; sku: string; name: string; quantity: string; list_price: string;
        requested_price: string; reason: string; requested_by: string; requested_by_label: string; status: string; approved_by: string | null; created_at: Date;
      }>`
        SELECT r.id, o.id AS order_id, o.number AS order_number, l.line_no, l.sku_snapshot AS sku, l.name_snapshot AS name, l.quantity::text AS quantity,
               l.unit_price::text AS list_price, r.requested_price::text AS requested_price, r.reason, r.requested_by,
               coalesce(u.email::text, u.phone, '—') AS requested_by_label, r.status, r.approved_by, r.created_at
        FROM catalog.price_override_requests r
        JOIN sales.order_lines l ON l.id = r.order_line_id
        JOIN sales.orders o ON o.id = l.order_id
        JOIN core.users u ON u.id = r.requested_by
        WHERE o.company_id = ${companyOf(ctx)}::uuid ${status ? sql`AND r.status = ${status}` : sql``}
        ORDER BY r.created_at DESC LIMIT 200`.execute(db);
      return rows.rows.map((r) => ({
        id: r.id,
        orderId: r.order_id,
        orderNumber: r.order_number,
        lineNo: r.line_no,
        sku: r.sku,
        name: r.name,
        quantity: Quantity.of(r.quantity).toString(),
        listPrice: Money.of(r.list_price).toString(),
        requestedPrice: Money.of(r.requested_price).toString(),
        reason: r.reason,
        requestedBy: r.requested_by,
        requestedByLabel: r.requested_by_label,
        status: r.status as Pricing.PriceOverride['status'],
        approvedBy: r.approved_by,
        createdAt: r.created_at.toISOString(),
      }));
    });
  }

  /** Décision sur une dérogation : par une autre personne que le demandeur (contrainte de la base). */
  decideOverride(ctx: RequestContext, id: string, body: Pricing.DecideOverrideBody): Promise<void> {
    const approver = requireUserId(ctx);
    return this.uow.run(ctx, { reason: body.reason }, async (tx) => {
      const r = await tx.db.selectFrom('catalog.price_override_requests').select(['status', 'requested_by', 'order_line_id']).where('id', '=', id).forUpdate().executeTakeFirst();
      if (!r) throw notFound('price_override');
      // Périmètre : l'agence et le magasin de la commande (lecture seule du schéma sales).
      const scope = await sql<{ branch_id: string; store_id: string | null }>`
        SELECT o.branch_id, o.store_id FROM sales.order_lines l JOIN sales.orders o ON o.id = l.order_id WHERE l.id = ${r.order_line_id}::uuid`.execute(tx.db);
      assertAllowed(ctx, 'prices.approve_override', { branchId: scope.rows[0]?.branch_id ?? null, storeId: scope.rows[0]?.store_id ?? null });
      if (r.status !== 'PENDING') throw new AppError('INVALID_TRANSITION', undefined, { status: r.status });
      if (r.requested_by === approver) throw new AppError('SEGREGATION_OF_DUTIES');
      await tx.db
        .updateTable('catalog.price_override_requests')
        .set({ status: body.approve ? 'APPROVED' : 'REJECTED', approved_by: approver })
        .where('id', '=', id)
        .execute();
    });
  }

  // ------------------------------------------------------------------ outils

  private async lockList(tx: TxContext, listId: string): Promise<void> {
    const l = await tx.db.selectFrom('catalog.price_lists').select('id').where('id', '=', listId).forUpdate().executeTakeFirst();
    if (!l) throw notFound('price_list');
  }

  private async bump(tx: TxContext, listId: string): Promise<void> {
    await tx.db.updateTable('catalog.price_lists').set({ version: sql<string>`version + 1` }).where('id', '=', listId).execute();
    tx.outbox.publish('pricing.price_list.updated', { priceListId: listId }, { aggregateId: listId });
  }

  private async itemsIn(tx: TxContext, listId: string, variantId: string): Promise<Pricing.PriceItem[]> {
    const rows = await sql<ItemRow>`
      SELECT i.id, l.id AS price_list_id, l.code AS price_list_code, l.name AS price_list_name, i.variant_id, v.sku, coalesce(t.name, p.code) AS name,
             i.product_unit_id, u.code AS unit_code, i.min_qty::text AS min_qty, i.unit_price::text AS unit_price,
             lower(i.validity) AS valid_from, upper(i.validity) AS valid_to, i.validity @> now() AS current
      FROM catalog.price_list_items i
      JOIN catalog.price_lists l ON l.id = i.price_list_id
      JOIN catalog.product_variants v ON v.id = i.variant_id
      JOIN catalog.products p ON p.id = v.product_id
      LEFT JOIN catalog.product_translations t ON t.product_id = p.id AND t.locale = 'fr'
      LEFT JOIN catalog.product_units pu ON pu.id = i.product_unit_id
      LEFT JOIN catalog.units u ON u.id = pu.unit_id
      WHERE i.price_list_id = ${listId}::uuid AND i.variant_id = ${variantId}::uuid AND (upper(i.validity) IS NULL OR upper(i.validity) > now())
      ORDER BY i.product_unit_id NULLS FIRST, i.min_qty, lower(i.validity)`.execute(tx.db);
    return rows.rows.map(toItem);
  }
}
