import { Injectable } from '@nestjs/common';
import type { Distribution } from '@erp/contracts';
import { AppError, Money, newId, Quantity, type RequestContext } from '@erp/kernel';
import { sql } from 'kysely';
import { z } from 'zod';
import { FinanceApi } from '../../finance';
import { InventoryApi } from '../../inventory';
import { DocumentNumbering, notFound, Settings, UnitOfWork } from '../../platform';
import { computeStampDuty, computeTotals, PricingApi, totalsToStrings } from '../../pricing';
import { SalesApi } from '../../sales';
import { deviceTime } from './device-time';
import { type Db, distributorOf, routeInProgress, stopOfRoute } from './route-access';

const StampDutySetting = z.object({
  enabled: z.boolean(),
  ratePercent: z.string().regex(/^\d{1,3}(\.\d{1,4})?$/),
  minimum: z.string().regex(/^\d{1,12}(\.\d{1,2})?$/),
  maximum: z.string().regex(/^\d{1,12}(\.\d{1,2})?$/).nullable(),
});
const NO_STAMP_DUTY = { enabled: false, ratePercent: '0', minimum: '0', maximum: null };

/**
 * Vente directe depuis le camion : même chemin que la caisse (prix décidé par le
 * serveur, sortie de stock, encaissement, registre client), mais la marchandise
 * sort du stock du véhicule et les espèces entrent dans le portefeuille du
 * distributeur. Une commande canal DISTRIBUTION + son extension field_sales.
 *
 * Hors ligne : la vente porte un UUIDv7 créé par le téléphone ; la renvoyer
 * rend le même reçu, jamais une seconde vente.
 */
@Injectable()
export class FieldSales {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly pricing: PricingApi,
    private readonly inventory: InventoryApi,
    private readonly finance: FinanceApi,
    private readonly sales: SalesApi,
    private readonly numbering: DocumentNumbering,
    private readonly settings: Settings,
  ) {}

  /** Ce que le camion peut vendre, au prix du client (ou au tarif public). */
  offer(ctx: RequestContext, query: Distribution.SaleOfferQuery): Promise<Distribution.SaleOfferLine[]> {
    return this.uow.run(ctx, {}, async (tx) => {
      const distributor = await distributorOf(tx.db, ctx);
      const route = await routeInProgress(tx.db, distributor.id);
      if (query.customerId) await this.sales.customerForSale(tx, query.customerId);

      const rows = await tx.db
        .selectFrom('inventory.stock_balances as b')
        .innerJoin('catalog.product_variants as pv', 'pv.id', 'b.variant_id')
        .innerJoin('catalog.products as p', 'p.id', 'pv.product_id')
        .leftJoin('catalog.product_translations as t', (join) => join.onRef('t.product_id', '=', 'p.id').on('t.locale', '=', ctx.locale))
        .leftJoin('catalog.product_translations as tf', (join) => join.onRef('tf.product_id', '=', 'p.id').on('tf.locale', '=', 'fr'))
        .select(['b.variant_id', 'pv.sku', sql<string>`coalesce(t.name, tf.name, p.code)`.as('name'), sql<string>`sum(b.on_hand - b.reserved)`.as('free')])
        .where('b.location_id', '=', route.vehicleLocationId)
        .groupBy(['b.variant_id', 'pv.sku', 't.name', 'tf.name', 'p.code'])
        .having(sql`sum(b.on_hand - b.reserved)`, '>', 0)
        .orderBy(sql`3`)
        .execute();
      if (rows.length === 0) return [];

      const units = await tx.db
        .selectFrom('catalog.product_units as pu')
        .innerJoin('catalog.units as u', 'u.id', 'pu.unit_id')
        .select(['pu.id', 'pu.variant_id', 'pu.factor', 'u.code'])
        .where('pu.variant_id', 'in', rows.map((r) => r.variant_id))
        .where('pu.is_sales_unit', '=', true)
        .orderBy('pu.factor')
        .execute();
      const prices = await this.pricing.quote(
        tx,
        units.map((u) => ({ variantId: u.variant_id, productUnitId: u.id, quantity: '1' })),
        { customerId: query.customerId ?? null, branchId: route.branchId },
      );
      return rows.map((r) => ({
        variantId: r.variant_id,
        sku: r.sku,
        productName: r.name,
        available: Quantity.of(r.free).toString(),
        units: units.flatMap((u, i) =>
          u.variant_id === r.variant_id
            ? [
                {
                  productUnitId: u.id,
                  unitCode: u.code,
                  factor: Quantity.of(u.factor).toString(),
                  unitPrice: prices[i]?.unitPrice.toString() ?? null,
                  taxRate: prices[i]?.taxRate,
                  pricesIncludeTax: prices[i]?.pricesIncludeTax,
                },
              ]
            : [],
        ),
      }));
    });
  }

  create(ctx: RequestContext, body: Distribution.FieldSaleBody): Promise<Distribution.FieldSaleReceipt> {
    const saleId = body.clientOperationId;
    return this.uow.run(ctx, { idempotency: { key: saleId, scope: 'distribution.field_sale', request: body } }, async (tx) => {
      const distributor = await distributorOf(tx.db, ctx);
      const route = await routeInProgress(tx.db, distributor.id);
      const stop = body.stopId ? await stopOfRoute(tx.db, route.id, body.stopId) : null;
      // Arrêt déclaré en échec (ou reporté) : plus de vente possible à cet arrêt.
      if (stop && (stop.status === 'FAILED' || stop.status === 'SKIPPED')) {
        throw new AppError('BUSINESS_RULE_VIOLATED', 'Arrêt déclaré en échec : la vente n’est plus possible', { stopStatus: stop.status });
      }
      const customerId = body.customerId ?? stop?.customer_id ?? null;
      const customer = customerId ? await this.sales.customerForSale(tx, customerId) : null;

      const lines = await this.pricing.priceLines(tx, body.lines, { customerId, branchId: route.branchId });
      const beforeStamp = computeTotals(lines.map((l) => l.amounts));
      const cashPart = body.payment === 'CASH' ? beforeStamp.grandTotal : Money.of(body.cashAmount ?? '0');
      // Droit de timbre sur la part payée en espèces (même réglage que la caisse).
      const stampPolicy = await this.settings.get(tx, 'sales.stamp_duty', StampDutySetting, NO_STAMP_DUTY);
      const stampDuty = computeStampDuty(stampPolicy, cashPart.min(beforeStamp.grandTotal));
      const totals = computeTotals(lines.map((l) => l.amounts), Money.zero(), stampDuty);
      const cash = body.payment === 'CASH' ? totals.grandTotal : cashPart;
      if (cash.gt(totals.grandTotal)) {
        throw new AppError('PAYMENT_MISMATCH', 'Acompte supérieur au total', { total: totals.grandTotal.toString() });
      }
      const onCredit = totals.grandTotal.sub(cash);
      const paymentStatus = onCredit.isZero() ? 'PAID' : cash.isPositive() ? 'PARTIALLY_PAID' : 'UNPAID';

      if (onCredit.isPositive()) {
        if (!customer) throw new AppError('PAYMENT_MISMATCH', 'Vente à crédit sans client identifié', { due: onCredit.toString() });
        const cap = Money.of(distributor.maxCreditPerSale);
        if (onCredit.gt(cap)) {
          throw new AppError('CREDIT_LIMIT_EXCEEDED', 'Crédit au-delà du plafond par vente du distributeur', {
            customerId: customer.id,
            requested: onCredit.toString(),
            maxPerSale: cap.toString(),
          });
        }
      }
      if (customer) await this.sales.lockBalanceAndCheckCredit(tx, customer.id, onCredit);

      const unitCosts = await this.inventory.issueToCustomer(tx, {
        fromLocationId: route.vehicleLocationId,
        sourceType: 'FIELD_SALE',
        sourceId: saleId,
        lines: lines.map((l) => ({ key: String(l.lineNo), variantId: l.variantId, quantityBase: l.quantityBase })),
      });

      const orderNumber = await this.numbering.next(tx, 'ORDER', route.series);
      await this.sales.insertOrder(tx, {
        id: saleId,
        number: orderNumber,
        channel: 'DISTRIBUTION',
        status: 'COMPLETED',
        paymentStatus,
        fulfillmentStatus: 'FULFILLED',
        branchId: route.branchId,
        storeId: null,
        customerId: customer?.id ?? null,
        priceListId: lines[0]!.priceListId,
        totals,
        clientRef: saleId,
        lines: lines.map((l) => ({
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
          unitCost: unitCosts.get(String(l.lineNo)) ?? '0',
          fulfillLocationId: route.vehicleLocationId,
        })),
      });
      await tx.db
        .insertInto('distribution.field_sales')
        .values({
          order_id: saleId,
          route_id: route.id,
          stop_id: stop?.id ?? null,
          vehicle_location_id: route.vehicleLocationId,
          client_operation_id: saleId,
          device_time: deviceTime(body.occurredAt, new Date()),
        })
        .execute();

      const recorded = await this.finance.recordOrderPayments(tx, {
        orderId: saleId,
        customerId: customer?.id ?? null,
        idempotencyBase: `field_sale:${saleId}`,
        series: route.series,
        payments: [{ method: 'CASH', amount: cash, cashAccountId: distributor.walletAccountId }],
      });
      if (customer) {
        await this.sales.postLedger(tx, [
          { customerId: customer.id, type: 'INVOICE', debit: totals.grandTotal, sourceType: 'ORDER', sourceId: saleId },
          ...recorded.map((p) => ({ customerId: customer.id, type: 'PAYMENT' as const, credit: Money.of(p.amount), sourceType: 'PAYMENT', sourceId: p.id })),
        ]);
      }

      tx.outbox.publish('sales.order.completed', { orderId: saleId, channel: 'DISTRIBUTION', storeId: null }, { aggregateId: saleId, branchId: route.branchId });

      return {
        orderId: saleId,
        orderNumber,
        routeNumber: route.number,
        soldAt: new Date().toISOString(),
        customer: customer ? { id: customer.id, code: customer.code, name: customer.displayName } : null,
        lines: lines.map((l) => ({
          lineNo: l.lineNo,
          sku: l.sku,
          productName: l.name,
          quantity: l.quantity.toString(),
          unitPrice: l.unitPrice.toString(),
          lineTotal: l.amounts.lineTotal.toString(),
        })),
        totals: totalsToStrings(totals),
        paid: cash.toString(),
        onCredit: onCredit.toString(),
        paymentStatus,
      };
    });
  }

  /** Reçu d'une vente faite par le distributeur connecté (réimpression, dernier reçu). */
  receipt(ctx: RequestContext, orderId: string): Promise<Distribution.FieldSaleReceipt> {
    return this.uow.read(ctx, async (db) => {
      const distributor = await distributorOf(db, ctx);
      return this.readReceipt(db, distributor.id, orderId);
    });
  }

  /** Dernière vente de la tournée en cours. */
  last(ctx: RequestContext): Promise<Distribution.FieldSaleReceipt> {
    return this.uow.read(ctx, async (db) => {
      const distributor = await distributorOf(db, ctx);
      const route = await routeInProgress(db, distributor.id);
      const last = await db
        .selectFrom('distribution.field_sales')
        .select('order_id')
        .where('route_id', '=', route.id)
        .orderBy('server_time', 'desc')
        .orderBy('order_id', 'desc')
        .executeTakeFirst();
      if (!last) throw notFound('field_sale');
      return this.readReceipt(db, distributor.id, last.order_id);
    });
  }

  private async readReceipt(db: Db, distributorId: string, orderId: string): Promise<Distribution.FieldSaleReceipt> {
    const o = await db
      .selectFrom('distribution.field_sales as fs')
      .innerJoin('distribution.routes as r', 'r.id', 'fs.route_id')
      .innerJoin('sales.orders as o', 'o.id', 'fs.order_id')
      .leftJoin('sales.customers as c', 'c.id', 'o.customer_id')
      .select([
        'o.id',
        'o.number',
        'o.created_at',
        'o.payment_status',
        'o.subtotal',
        'o.discount_total',
        'o.tax_total',
        'o.shipping_total',
        'o.stamp_duty',
        'o.grand_total',
        'r.number as route_number',
        'c.id as customer_id',
        'c.code as customer_code',
        'c.display_name',
      ])
      .where('fs.order_id', '=', orderId)
      .where('r.distributor_id', '=', distributorId)
      .executeTakeFirst();
    if (!o) throw notFound('field_sale');
    const lines = await db
      .selectFrom('sales.order_lines')
      .select(['line_no', 'sku_snapshot', 'name_snapshot', 'quantity', 'unit_price', 'line_total'])
      .where('order_id', '=', orderId)
      .orderBy('line_no')
      .execute();
    const paidRow = await sql<{ paid: string }>`
      SELECT coalesce(sum(a.amount), 0) AS paid
      FROM finance.payment_allocations a JOIN finance.payments p ON p.id = a.payment_id
      WHERE a.order_id = ${orderId}::uuid AND p.status = 'CONFIRMED'`.execute(db);
    const paid = Money.of(paidRow.rows[0]?.paid ?? '0');
    const total = Money.of(o.grand_total);
    const rest = total.sub(paid);
    return {
      orderId: o.id,
      orderNumber: o.number,
      routeNumber: o.route_number,
      soldAt: o.created_at.toISOString(),
      customer: o.customer_id ? { id: o.customer_id, code: o.customer_code!, name: o.display_name! } : null,
      lines: lines.map((l) => ({
        lineNo: l.line_no,
        sku: l.sku_snapshot,
        productName: l.name_snapshot,
        quantity: Quantity.of(l.quantity).toString(),
        unitPrice: Money.of(l.unit_price).toString(),
        lineTotal: Money.of(l.line_total).toString(),
      })),
      totals: {
        subtotal: Money.of(o.subtotal).toString(),
        discountTotal: Money.of(o.discount_total).toString(),
        taxTotal: Money.of(o.tax_total).toString(),
        shippingTotal: Money.of(o.shipping_total).toString(),
        stampDuty: Money.of(o.stamp_duty).toString(),
        grandTotal: total.toString(),
      },
      paid: paid.toString(),
      onCredit: (rest.isNegative() ? Money.zero() : rest).toString(),
      paymentStatus: o.payment_status,
    };
  }
}
