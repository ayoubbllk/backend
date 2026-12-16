import { Injectable } from '@nestjs/common';
import type { Sales } from '@erp/contracts';
import { AppError, Decimal, Money, newId, Quantity, type RequestContext } from '@erp/kernel';
import { sql } from 'kysely';
import { z } from 'zod';
import { InventoryApi } from '../../inventory';
import { assertAllowed, DocumentNumbering, notFound, Settings, type TxContext, UnitOfWork } from '../../platform';
import { computeLineAmounts, computeTotals, PricingApi, totalsToStrings, type PricedLine } from '../../pricing';
import { orderMoney, refreshPaymentStatus } from './order-money';
import { SalesApi } from './sales-api';

type Status = Sales.OrderFull['status'];
const OPEN: Status[] = ['CONFIRMED', 'PREPARING', 'READY', 'OUT_FOR_DELIVERY'];
const DiscountCapSetting = z.string().regex(/^\d{1,3}(\.\d{1,2})?$/);

/**
 * Commandes back-office (cadrage §5.5) : brouillon tarifé par le serveur (liste du
 * client, promotions, remise manuelle plafonnée), confirmation avec contrôle de
 * crédit sous verrou du solde client et réservation du stock, préparation,
 * livraison (sortie des réservations au CMUP), facture immuable et écriture au
 * registre client, annulation avec libération des réservations.
 */
@Injectable()
export class BackofficeOrders {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly numbering: DocumentNumbering,
    private readonly pricing: PricingApi,
    private readonly inventory: InventoryApi,
    private readonly sales: SalesApi,
    private readonly settings: Settings,
  ) {}

  create(ctx: RequestContext, body: Sales.CreateBoOrderBody): Promise<Sales.OrderFull> {
    return this.uow.run(ctx, { reason: 'Création d’une commande back-office' }, async (tx) => {
      const location = await this.location(tx, body.fulfillLocationId, body.branchId);
      assertAllowed(ctx, 'sales.create', { branchId: body.branchId, storeId: location.store_id });
      const customer = await this.sales.customerForSale(tx, body.customerId);
      const shipping = body.addressId ? (await this.sales.deliveryAddress(tx, customer.id, body.addressId)).snapshot : null;
      const lines = await this.price(tx, body.lines, customer.id, body.branchId, location.store_id);
      const branch = await tx.db.selectFrom('core.branches').select('code').where('id', '=', body.branchId).executeTakeFirstOrThrow();
      const id = newId();
      const number = await this.numbering.next(tx, 'ORDER', branch.code);
      await this.sales.insertOrder(tx, {
        id,
        number,
        channel: 'BACKOFFICE',
        status: 'DRAFT',
        paymentStatus: 'UNPAID',
        fulfillmentStatus: 'UNFULFILLED',
        branchId: body.branchId,
        storeId: location.store_id,
        customerId: customer.id,
        priceListId: lines[0]!.priceListId,
        totals: computeTotals(lines.map((l) => l.amounts)),
        shippingSnapshot: shipping,
        lines: lines.map((l) => this.newLine(l, location.id)),
      });
      return this.detail(tx, id);
    });
  }

  update(ctx: RequestContext, id: string, version: number, body: Sales.UpdateBoOrderBody): Promise<Sales.OrderFull> {
    return this.uow.run(ctx, { reason: 'Modification d’une commande back-office' }, async (tx) => {
      const order = await this.lock(tx, id, ['DRAFT']);
      assertAllowed(ctx, 'sales.create', { branchId: order.branch_id, storeId: order.store_id });
      if (order.version !== version) throw new AppError('VERSION_CONFLICT', undefined, { currentVersion: order.version });
      const locationId = body.fulfillLocationId ?? order.fulfill_location_id;
      const location = await this.location(tx, locationId!, order.branch_id);
      if (body.addressId !== undefined) {
        const shipping = body.addressId ? (await this.sales.deliveryAddress(tx, order.customer_id!, body.addressId)).snapshot : null;
        await tx.db.updateTable('sales.orders').set({ shipping_snapshot: shipping ? JSON.stringify(shipping) : null }).where('id', '=', id).execute();
      }
      if (body.lines) {
        const existing = await tx.db.selectFrom('sales.order_lines').select('id').where('order_id', '=', id).execute();
        const overrides = await this.pricing.overridesOf(tx, existing.map((l) => l.id));
        if (overrides.size) throw new AppError('BUSINESS_RULE_VIOLATED', 'Une dérogation de prix porte sur cette commande : ses lignes sont figées');
      }
      const input = body.lines ?? (await this.currentLines(tx, id));
      await this.replaceLines(tx, id, order, input, location);
      return this.detail(tx, id);
    });
  }

  /** Confirmation : prix recalculés, crédit contrôlé sous verrou, stock réservé (sans expiration). */
  confirm(ctx: RequestContext, id: string): Promise<Sales.OrderFull> {
    return this.uow.run(ctx, { reason: 'Confirmation de la commande' }, async (tx) => {
      const order = await this.lock(tx, id, ['DRAFT']);
      assertAllowed(ctx, 'sales.create', { branchId: order.branch_id, storeId: order.store_id });
      const customer = await this.sales.customerForSale(tx, order.customer_id!);
      if (customer.status !== 'ACTIVE') throw new AppError('CUSTOMER_BLOCKED', undefined, { customerId: customer.id });
      const location = await this.location(tx, order.fulfill_location_id!, order.branch_id);
      const grand = await this.repriceInPlace(tx, id, order, location);

      // Verrou du solde d'abord, puis exposition : commandes confirmées non encore facturées.
      await this.sales.lockBalanceAndCheckCredit(tx, customer.id, Money.zero());
      const open = await sql<{ total: string }>`
        SELECT coalesce(sum(o.grand_total), 0)::text AS total FROM sales.orders o
        WHERE o.customer_id = ${customer.id}::uuid AND o.id <> ${id}::uuid AND o.status IN ('CONFIRMED','PREPARING','READY','OUT_FOR_DELIVERY','DELIVERED')
          AND NOT EXISTS (SELECT 1 FROM sales.invoices i WHERE i.order_id = o.id AND i.type = 'INVOICE' AND i.status = 'ISSUED')`.execute(tx.db);
      await this.sales.lockBalanceAndCheckCredit(tx, customer.id, grand.add(Money.of(open.rows[0]?.total ?? '0')));

      const lines = await tx.db.selectFrom('sales.order_lines').select(['id', 'variant_id', 'quantity_base']).where('order_id', '=', id).orderBy('line_no').execute();
      await this.inventory.reserve(tx, {
        locationId: location.id,
        expiresAt: null,
        lines: lines.map((l) => ({ key: l.id, variantId: l.variant_id, quantityBase: Quantity.of(l.quantity_base) })),
      });
      await tx.db.updateTable('sales.orders').set({ status: 'CONFIRMED', confirmed_at: sql`now()` }).where('id', '=', id).execute();
      return this.detail(tx, id);
    });
  }

  /** Préparation, prête, livraison, annulation, facturation. */
  act(ctx: RequestContext, id: string, action: Exclude<Sales.OrderActionBody, never> & { action: 'prepare' | 'ready' | 'deliver' | 'cancel' | 'invoice' }): Promise<Sales.OrderFull> {
    if (action.action === 'cancel' && !action.reason) {
      throw new AppError('VALIDATION_FAILED', undefined, { errors: [{ path: 'body.reason', message: 'Motif obligatoire', code: 'invalid' }] });
    }
    return this.uow.run(ctx, { reason: action.reason ?? `Commande : ${action.action}` }, async (tx) => {
      if (action.action === 'invoice') return this.invoice(tx, id);
      if (action.action === 'cancel') return this.cancel(tx, id);
      if (action.action === 'deliver') return this.deliver(tx, id);
      const rule = action.action === 'prepare' ? { from: ['CONFIRMED'] as Status[], to: 'PREPARING' as Status } : { from: ['CONFIRMED', 'PREPARING'] as Status[], to: 'READY' as Status };
      const order = await this.lock(tx, id, rule.from);
      this.assertFulfil(tx.ctx, order.branch_id, order.store_id);
      await tx.db.updateTable('sales.orders').set({ status: rule.to }).where('id', '=', id).execute();
      return this.detail(tx, id);
    });
  }

  private async deliver(tx: TxContext, id: string): Promise<Sales.OrderFull> {
    const order = await this.lock(tx, id, OPEN);
    this.assertFulfil(tx.ctx, order.branch_id, order.store_id);
    const lines = await tx.db.selectFrom('sales.order_lines').select('id').where('order_id', '=', id).execute();
    const costs = await this.inventory.issueReserved(tx, { orderLineIds: lines.map((l) => l.id), sourceType: 'ORDER', sourceId: id });
    if (costs.size !== lines.length) throw new AppError('RESERVATION_INVALID', 'Réservation absente pour une ligne : recréez la commande');
    for (const [lineId, cost] of costs) await tx.db.updateTable('sales.order_lines').set({ unit_cost_snapshot: cost }).where('id', '=', lineId).execute();
    await tx.db.updateTable('sales.orders').set({ status: 'DELIVERED', fulfillment_status: 'FULFILLED' }).where('id', '=', id).execute();
    tx.outbox.publish('sales.order.completed', { orderId: id, channel: 'BACKOFFICE', storeId: order.store_id }, { aggregateId: id, branchId: order.branch_id });
    await refreshPaymentStatus(tx, id);
    return this.detail(tx, id);
  }

  private async cancel(tx: TxContext, id: string): Promise<Sales.OrderFull> {
    const order = await this.lock(tx, id, ['DRAFT', ...OPEN]);
    assertAllowed(tx.ctx, 'sales.cancel', { branchId: order.branch_id, storeId: order.store_id });
    const invoiced = await this.issuedInvoice(tx, id);
    if (invoiced) throw new AppError('BUSINESS_RULE_VIOLATED', `Facture ${invoiced.number} émise : émettez un avoir avant d’annuler`);
    const lines = await tx.db.selectFrom('sales.order_lines').select('id').where('order_id', '=', id).execute();
    await this.inventory.releaseForOrderLines(tx, lines.map((l) => l.id), 'RELEASED');
    await tx.db.updateTable('sales.orders').set({ status: 'CANCELLED' }).where('id', '=', id).execute();
    tx.outbox.publish('sales.order.cancelled', { orderId: id, reason: 'Annulation back-office' }, { aggregateId: id, branchId: order.branch_id });
    return this.detail(tx, id);
  }

  /** Facture : émission immuable (empreinte chaînée par la base), dette au registre avec échéance. */
  private async invoice(tx: TxContext, id: string): Promise<Sales.OrderFull> {
    const order = await this.lock(tx, id, [...OPEN, 'DELIVERED', 'COMPLETED']);
    assertAllowed(tx.ctx, 'invoices.issue', { branchId: order.branch_id, storeId: order.store_id });
    const existing = await this.issuedInvoice(tx, id);
    if (existing) throw new AppError('CONFLICT', `Commande déjà facturée (${existing.number})`);
    const customer = await this.sales.customerForSale(tx, order.customer_id!);
    const terms = await tx.db.selectFrom('sales.customers').select('payment_terms_days').where('id', '=', customer.id).executeTakeFirstOrThrow();
    await this.sales.lockBalanceAndCheckCredit(tx, customer.id, Money.zero());
    const branch = await tx.db.selectFrom('core.branches').select('code').where('id', '=', order.branch_id).executeTakeFirstOrThrow();
    const invoice = await this.sales.issueInvoiceForOrder(tx, { orderId: id, customer, series: branch.code });
    const due = new Date(Date.now() + terms.payment_terms_days * 86_400_000).toISOString().slice(0, 10);
    await this.sales.postLedger(tx, [{ customerId: customer.id, type: 'INVOICE', debit: Money.of(order.grand_total), sourceType: 'INVOICE', sourceId: invoice.id, dueDate: due }]);
    await refreshPaymentStatus(tx, id);
    return this.detail(tx, id);
  }

  /**
   * Dérogation de prix sur une ligne d'un brouillon : prix inférieur à la grille, motif ;
   * décision par un responsable (prices.approve_override, autre personne) dans « Dérogations ».
   */
  requestOverride(ctx: RequestContext, id: string, lineId: string, body: Sales.RequestOverrideBody): Promise<Sales.OrderFull> {
    return this.uow.run(ctx, { reason: body.reason }, async (tx) => {
      const order = await this.lock(tx, id, ['DRAFT']);
      assertAllowed(ctx, 'sales.create', { branchId: order.branch_id, storeId: order.store_id });
      const line = await tx.db.selectFrom('sales.order_lines').select(['id', 'unit_price']).where('id', '=', lineId).where('order_id', '=', id).executeTakeFirst();
      if (!line) throw notFound('order_line');
      if (!Money.of(body.requestedPrice).lt(Money.of(line.unit_price))) throw new AppError('BUSINESS_RULE_VIOLATED', 'Le prix demandé doit être inférieur au prix de la grille');
      await this.pricing.requestOverride(tx, { orderLineId: lineId, requestedPrice: Money.of(body.requestedPrice), reason: body.reason });
      return this.detail(tx, id);
    });
  }

  /**
   * Re-tarification à la confirmation, lignes conservées (une dérogation y est rattachée) :
   * prix de la grille, ou prix de la dérogation accordée ; une dérogation en attente bloque.
   */
  private async repriceInPlace(tx: TxContext, id: string, order: LockedOrder, location: { id: string; store_id: string | null }): Promise<Money> {
    const rows = await tx.db
      .selectFrom('sales.order_lines')
      .select(['id', 'variant_id', 'product_unit_id', 'quantity', 'discount_amount'])
      .where('order_id', '=', id)
      .orderBy('line_no')
      .execute();
    const priced = await this.price(
      tx,
      rows.map((r) => ({ variantId: r.variant_id, productUnitId: r.product_unit_id, quantity: Quantity.of(r.quantity).toString(), ...(Money.of(r.discount_amount).isPositive() ? { discountAmount: Money.of(r.discount_amount).toString() } : {}) })),
      order.customer_id!,
      order.branch_id,
      location.store_id,
    );
    const overrides = await this.pricing.overridesOf(tx, rows.map((r) => r.id));
    if ([...overrides.values()].some((o) => o.status === 'PENDING')) throw new AppError('APPROVAL_REQUIRED', 'Une dérogation de prix attend la décision d’un responsable');
    const amounts = rows.map((r, i) => {
      const p = priced[i]!;
      const o = overrides.get(r.id);
      const unitPrice = o ? o.price : p.unitPrice;
      const a = o ? computeLineAmounts({ quantity: p.quantity, unitPrice, discount: Money.zero(), taxRatePercent: p.taxRate, pricesIncludeTax: p.pricesIncludeTax }) : p.amounts;
      return { id: r.id, p, unitPrice, a };
    });
    for (const { id: lineId, p, unitPrice, a } of amounts) {
      await tx.db
        .updateTable('sales.order_lines')
        .set({ unit_price: unitPrice.toString(), discount_amount: a.discount.toString(), tax_rate_snapshot: p.taxRate, line_total: a.lineTotal.toString(), fulfill_location_id: location.id })
        .where('id', '=', lineId)
        .execute();
    }
    const totals = computeTotals(amounts.map((x) => x.a));
    const t = totalsToStrings(totals);
    await tx.db
      .updateTable('sales.orders')
      .set({ price_list_id: priced[0]!.priceListId, subtotal: t.subtotal, discount_total: t.discountTotal, tax_total: t.taxTotal, stamp_duty: t.stampDuty, grand_total: t.grandTotal })
      .where('id', '=', id)
      .execute();
    return totals.grandTotal;
  }

  private assertFulfil(ctx: RequestContext, branchId: string, storeId: string | null) {
    if (!ctx.grants.allows('orders.fulfil', { branchId, storeId }) && !ctx.grants.allows('sales.create', { branchId, storeId })) throw new AppError('NOT_FOUND');
  }

  private async issuedInvoice(tx: TxContext, orderId: string) {
    return tx.db
      .selectFrom('sales.invoices')
      .select(['id', 'number'])
      .where('order_id', '=', orderId)
      .where('type', '=', 'INVOICE')
      .where('status', '=', 'ISSUED')
      .executeTakeFirst();
  }

  private async price(tx: TxContext, lines: Sales.CreateBoOrderBody['lines'], customerId: string, branchId: string, storeId: string | null = null): Promise<PricedLine[]> {
    const priced = await this.pricing.priceLines(
      tx,
      lines.map((l) => ({ variantId: l.variantId, productUnitId: l.productUnitId, quantity: l.quantity, ...(l.discountAmount ? { discountAmount: l.discountAmount } : {}) })),
      { customerId, branchId, channel: 'BACKOFFICE' },
    );
    const discounted = priced.filter((l) => l.manualDiscount.isPositive());
    if (discounted.length) {
      if (!tx.ctx.grants.allows('sales.discount', { branchId, storeId })) throw new AppError('FORBIDDEN', 'Remise non autorisée', { permission: 'sales.discount' });
      const cap = new Decimal(await this.settings.get(tx, 'sales.discount_cap_percent', DiscountCapSetting, '10'));
      const over = discounted.filter((l) => l.manualDiscount.amount.dividedBy(l.amounts.gross.amount).times(100).gt(cap));
      if (over.length) throw new AppError('APPROVAL_REQUIRED', `Remise au-delà de ${cap.toString()} % : demandez une dérogation de prix`, { lines: over.map((l) => l.lineNo) });
    }
    return priced;
  }

  private newLine(l: PricedLine, locationId: string) {
    return {
      id: newId(),
      lineNo: l.lineNo,
      variantId: l.variantId,
      productUnitId: l.productUnitId,
      sku: l.sku,
      name: l.name,
      quantity: l.quantity,
      quantityBase: l.quantityBase,
      unitPrice: l.unitPrice,
      discount: l.amounts.discount,
      taxRate: l.taxRate,
      lineTotal: l.amounts.lineTotal,
      unitCost: '0',
      fulfillLocationId: locationId,
    };
  }

  /** Re-tarifie et remplace les lignes d'un brouillon ; renvoie le total TTC. */
  private async replaceLines(tx: TxContext, id: string, order: LockedOrder, input: Sales.CreateBoOrderBody['lines'], location: { id: string; store_id: string | null }): Promise<Money> {
    const lines = await this.price(tx, input, order.customer_id!, order.branch_id, location.store_id);
    const totals = computeTotals(lines.map((l) => l.amounts));
    await tx.db.deleteFrom('sales.order_lines').where('order_id', '=', id).execute();
    await tx.db
      .insertInto('sales.order_lines')
      .values(
        lines.map((l) => {
          const n = this.newLine(l, location.id);
          return {
            id: n.id,
            order_id: id,
            line_no: n.lineNo,
            variant_id: n.variantId,
            product_unit_id: n.productUnitId,
            sku_snapshot: n.sku,
            name_snapshot: n.name,
            quantity: n.quantity.toString(),
            quantity_base: n.quantityBase.toString(),
            unit_price: n.unitPrice.toString(),
            discount_amount: n.discount.toString(),
            tax_rate_snapshot: n.taxRate,
            line_total: n.lineTotal.toString(),
            unit_cost_snapshot: '0',
            fulfill_location_id: location.id,
          };
        }),
      )
      .execute();
    const t = totalsToStrings(totals);
    await tx.db
      .updateTable('sales.orders')
      .set({ store_id: location.store_id, price_list_id: lines[0]!.priceListId, subtotal: t.subtotal, discount_total: t.discountTotal, tax_total: t.taxTotal, stamp_duty: t.stampDuty, grand_total: t.grandTotal })
      .where('id', '=', id)
      .execute();
    return totals.grandTotal;
  }

  private async currentLines(tx: TxContext, id: string): Promise<Sales.CreateBoOrderBody['lines']> {
    const rows = await tx.db
      .selectFrom('sales.order_lines')
      .select(['variant_id', 'product_unit_id', 'quantity', 'discount_amount'])
      .where('order_id', '=', id)
      .orderBy('line_no')
      .execute();
    return rows.map((r) => ({
      variantId: r.variant_id,
      productUnitId: r.product_unit_id,
      quantity: Quantity.of(r.quantity).toString(),
      ...(Money.of(r.discount_amount).isPositive() ? { discountAmount: Money.of(r.discount_amount).toString() } : {}),
    }));
  }

  private async location(tx: TxContext, id: string, branchId: string) {
    const l = await tx.db.selectFrom('inventory.stock_locations').select(['id', 'type', 'status', 'branch_id', 'store_id']).where('id', '=', id).executeTakeFirst();
    if (!l || l.status !== 'ACTIVE' || !['STORE', 'WAREHOUSE'].includes(l.type) || l.branch_id !== branchId) {
      throw new AppError('INVALID_REFERENCE', 'Livraison depuis un magasin ou un dépôt actif de l’agence', { field: 'fulfillLocationId' });
    }
    return l;
  }

  private async lock(tx: TxContext, id: string, allowed: Status[]): Promise<LockedOrder> {
    const order = await sql<LockedOrder>`
      SELECT o.id, o.status, o.branch_id, o.store_id, o.customer_id, o.version, o.grand_total::text, o.sales_channel,
             (SELECT l.fulfill_location_id FROM sales.order_lines l WHERE l.order_id = o.id ORDER BY l.line_no LIMIT 1) AS fulfill_location_id
      FROM sales.orders o WHERE o.id = ${id}::uuid FOR UPDATE OF o`.execute(tx.db);
    const row = order.rows[0];
    if (!row) throw notFound('order');
    if (row.sales_channel !== 'BACKOFFICE') throw new AppError('BUSINESS_RULE_VIOLATED', 'Seules les commandes back-office se gèrent ici');
    if (!allowed.includes(row.status)) throw new AppError('INVALID_TRANSITION', undefined, { status: row.status });
    return row;
  }

  detail(tx: Pick<TxContext, 'db'>, id: string): Promise<Sales.OrderFull> {
    return loadOrderFull(tx, id);
  }
}

interface LockedOrder {
  id: string;
  status: Status;
  branch_id: string;
  store_id: string | null;
  customer_id: string | null;
  version: number;
  grand_total: string;
  sales_channel: string;
  fulfill_location_id: string | null;
}

/** Commande complète (tous canaux) : lignes, réservations, retours, factures, paiements, historique. */
export async function loadOrderFull(tx: Pick<TxContext, 'db'>, id: string): Promise<Sales.OrderFull> {
  const head = await sql<{
    id: string; number: string; sales_channel: Sales.OrderFull['channel']; status: Status; payment_status: string; fulfillment_status: string; branch_id: string;
    branch_name: string; store_id: string | null; store_name: string | null; customer_id: string | null; customer_name: string | null; price_list_name: string;
    prices_include_tax: boolean; shipping_snapshot: Record<string, unknown> | null; subtotal: string; discount_total: string; tax_total: string; shipping_total: string;
    stamp_duty: string; grand_total: string; version: number; created_at: Date; confirmed_at: Date | null; created_name: string;
  }>`
    SELECT o.id, o.number, o.sales_channel, o.status, o.payment_status, o.fulfillment_status, o.branch_id, b.name AS branch_name, o.store_id, st.name AS store_name,
           o.customer_id, c.display_name AS customer_name, pl.name AS price_list_name, pl.prices_include_tax, o.shipping_snapshot,
           o.subtotal::text, o.discount_total::text, o.tax_total::text, o.shipping_total::text, o.stamp_duty::text, o.grand_total::text,
           o.version, o.created_at, o.confirmed_at, coalesce(u.email, u.phone, '—') AS created_name
    FROM sales.orders o
    JOIN core.branches b ON b.id = o.branch_id
    JOIN catalog.price_lists pl ON pl.id = o.price_list_id
    LEFT JOIN core.stores st ON st.id = o.store_id
    LEFT JOIN sales.customers c ON c.id = o.customer_id
    LEFT JOIN core.users u ON u.id = o.created_by
    WHERE o.id = ${id}::uuid`.execute(tx.db);
  const h = head.rows[0];
  if (!h) throw notFound('order');
  const [lines, invoices, payments, returns, history, money] = await Promise.all([
    sql<{
      id: string; line_no: number; variant_id: string; product_unit_id: string; sku: string; name: string; unit_code: string; quantity: string; quantity_base: string;
      unit_price: string; discount_amount: string; tax_rate: string; line_total: string; unit_cost: string; reserved: string; returned: string; location_id: string | null; location_code: string | null;
    }>`
      SELECT l.id, l.line_no, l.variant_id, l.product_unit_id, l.sku_snapshot AS sku, l.name_snapshot AS name, u.code AS unit_code, l.quantity::text, l.quantity_base::text,
             l.unit_price::text, l.discount_amount::text, l.tax_rate_snapshot::text AS tax_rate, l.line_total::text, l.unit_cost_snapshot::text AS unit_cost,
             coalesce((SELECT sum(r.quantity) FROM inventory.stock_reservations r WHERE r.order_line_id = l.id AND r.status = 'ACTIVE'), 0)::text AS reserved,
             coalesce((SELECT sum(rl.quantity) FROM sales.return_lines rl JOIN sales.returns rt ON rt.id = rl.return_id
                       WHERE rl.order_line_id = l.id AND rt.status IN ('ACCEPTED','REFUNDED')), 0)::text AS returned,
             l.fulfill_location_id AS location_id, sl.code AS location_code
      FROM sales.order_lines l
      JOIN catalog.product_units pu ON pu.id = l.product_unit_id
      JOIN catalog.units u ON u.id = pu.unit_id
      LEFT JOIN inventory.stock_locations sl ON sl.id = l.fulfill_location_id
      WHERE l.order_id = ${id}::uuid ORDER BY l.line_no`.execute(tx.db),
    sql<{ id: string; number: string | null; type: 'INVOICE' | 'CREDIT_NOTE'; grand_total: string; issue_date: string; status: string }>`
      SELECT i.id, i.number, i.type, i.grand_total::text, i.issue_date::text, i.status FROM sales.invoices i
      WHERE i.order_id = ${id}::uuid OR i.original_invoice_id IN (SELECT x.id FROM sales.invoices x WHERE x.order_id = ${id}::uuid)
      ORDER BY i.created_at`.execute(tx.db),
    sql<{ id: string; number: string; direction: 'IN' | 'OUT'; method: string; amount: string; status: string; created_at: Date }>`
      SELECT DISTINCT p.id, p.number, p.direction, p.method, p.amount::text, p.status, p.created_at FROM finance.payments p
      WHERE p.id IN (SELECT a.payment_id FROM finance.payment_allocations a WHERE a.order_id = ${id}::uuid
                     OR a.invoice_id IN (SELECT i.id FROM sales.invoices i WHERE i.order_id = ${id}::uuid))
         OR p.id IN (SELECT rf.refund_payment_id FROM sales.refunds rf JOIN sales.returns rt ON rt.id = rf.return_id WHERE rt.order_id = ${id}::uuid)
      ORDER BY p.created_at`.execute(tx.db),
    sql<{ id: string; number: string; status: string; created_at: Date }>`SELECT id, number, status, created_at FROM sales.returns WHERE order_id = ${id}::uuid ORDER BY created_at`.execute(tx.db),
    sql<{ from_status: string | null; to_status: string; changed_at: Date; by: string; reason: string | null }>`
      SELECT h.from_status, h.to_status, h.changed_at, coalesce(u.email, u.phone, '—') AS by, h.reason
      FROM sales.order_status_history h LEFT JOIN core.users u ON u.id = h.changed_by
      WHERE h.order_id = ${id}::uuid ORDER BY h.changed_at`.execute(tx.db),
    orderMoney(tx, id),
  ]);
  return {
    id: h.id,
    number: h.number,
    channel: h.sales_channel,
    status: h.status,
    paymentStatus: h.payment_status,
    fulfillmentStatus: h.fulfillment_status,
    branchId: h.branch_id,
    branchName: h.branch_name,
    storeId: h.store_id,
    storeName: h.store_name,
    customerId: h.customer_id,
    customerName: h.customer_name,
    priceListName: h.price_list_name,
    pricesIncludeTax: h.prices_include_tax,
    fulfillLocationId: lines.rows[0]?.location_id ?? null,
    fulfillLocationCode: lines.rows[0]?.location_code ?? null,
    shipping: h.shipping_snapshot,
    totals: {
      subtotal: Money.of(h.subtotal).toString(),
      discountTotal: Money.of(h.discount_total).toString(),
      taxTotal: Money.of(h.tax_total).toString(),
      shippingTotal: Money.of(h.shipping_total).toString(),
      stampDuty: Money.of(h.stamp_duty).toString(),
      grandTotal: Money.of(h.grand_total).toString(),
    },
    paid: money.paid.toString(),
    credited: money.credited.toString(),
    version: h.version,
    createdAt: h.created_at.toISOString(),
    confirmedAt: h.confirmed_at?.toISOString() ?? null,
    createdByName: h.created_name,
    lines: lines.rows.map((l) => ({
      id: l.id,
      lineNo: l.line_no,
      variantId: l.variant_id,
      productUnitId: l.product_unit_id,
      sku: l.sku,
      name: l.name,
      unitCode: l.unit_code,
      quantity: Quantity.of(l.quantity).toString(),
      quantityBase: Quantity.of(l.quantity_base).toString(),
      unitPrice: Money.of(l.unit_price).toString(),
      discountAmount: Money.of(l.discount_amount).toString(),
      taxRate: l.tax_rate,
      lineTotal: Money.of(l.line_total).toString(),
      unitCost: new Decimal(l.unit_cost).toFixed(2),
      reserved: Quantity.of(l.reserved).toString(),
      returned: Quantity.of(l.returned).toString(),
    })),
    invoices: invoices.rows.map((i) => ({ id: i.id, number: i.number, type: i.type, grandTotal: Money.of(i.grand_total).toString(), issueDate: i.issue_date, status: i.status })),
    payments: payments.rows.map((p) => ({ id: p.id, number: p.number, direction: p.direction, method: p.method, amount: Money.of(p.amount).toString(), status: p.status, createdAt: p.created_at.toISOString() })),
    returns: returns.rows.map((r) => ({ id: r.id, number: r.number, status: r.status, createdAt: r.created_at.toISOString() })),
    history: history.rows.map((x) => ({ from: x.from_status, to: x.to_status, at: x.changed_at.toISOString(), by: x.by, reason: x.reason })),
  };
}

