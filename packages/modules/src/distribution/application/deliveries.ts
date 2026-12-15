import { Injectable } from '@nestjs/common';
import type { Distribution } from '@erp/contracts';
import { AppError, Decimal, Money, Quantity, type RequestContext } from '@erp/kernel';
import { sql } from 'kysely';
import { FinanceApi } from '../../finance';
import { InventoryApi } from '../../inventory';
import { notFound, type TxContext, UnitOfWork } from '../../platform';
import { SalesApi } from '../../sales';
import { deviceTime } from './device-time';
import { distributorOf, routeInProgress } from './route-access';

/** Statuts d'une commande qui peut encore être remise au client. */
const DELIVERABLE = ['CONFIRMED', 'READY', 'OUT_FOR_DELIVERY'];

/**
 * Remise d'une commande EXISTANTE au client (aucune nouvelle vente).
 *
 * Une transaction : livraison verrouillée → commande → solde client → stock du
 * camion → numéros de paiement en dernier. La marchandise sort du camion
 * (mouvement SALE / DELIVERY, compté « livré » dans la clôture), les espèces
 * entrent dans le portefeuille du distributeur, le registre client reçoit la
 * facture (valeur livrée) et les paiements.
 *
 * Rejouable : la même confirmation renvoyée après une coupure rend la même réponse.
 */
@Injectable()
export class Deliveries {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly inventory: InventoryApi,
    private readonly finance: FinanceApi,
    private readonly sales: SalesApi,
  ) {}

  confirm(ctx: RequestContext, deliveryId: string, body: Distribution.ConfirmDeliveryBody): Promise<Distribution.DeliveryResult> {
    return this.uow.run(ctx, { idempotency: { key: deliveryId, scope: 'distribution.delivery.confirm', request: body } }, async (tx) => {
      const distributor = await distributorOf(tx.db, ctx);
      const delivery = await this.ownAssignment(tx, distributor.id, deliveryId);
      if (delivery.status !== 'ASSIGNED') {
        throw new AppError('INVALID_TRANSITION', 'Livraison déjà traitée', { status: delivery.status });
      }
      const route = await routeInProgress(tx.db, distributor.id, delivery.route_id);

      const order = await tx.db
        .selectFrom('sales.orders')
        .select(['id', 'number', 'status', 'customer_id', 'grand_total'])
        .where('id', '=', delivery.order_id)
        .forUpdate()
        .executeTakeFirstOrThrow();
      if (!DELIVERABLE.includes(order.status)) {
        throw new AppError('INVALID_TRANSITION', 'Commande non livrable', { status: order.status });
      }

      const plan = await this.deliveredLines(tx, order.id, body.lines);
      const deliveredAmount = plan.full ? Money.of(order.grand_total) : plan.value;
      const prepaid = await this.paidBefore(tx, order.id);
      // Payé d'avance au-delà de la valeur livrée (livraison partielle) : le remboursement se décide dans l'ERP.
      const remaining = deliveredAmount.sub(prepaid);
      const due = remaining.isNegative() ? Money.zero() : remaining;
      const cash = Money.of(body.cashCollected);
      if (cash.gt(due)) {
        throw new AppError('PAYMENT_MISMATCH', 'Montant encaissé supérieur au reste à payer', { due: due.toString(), collected: cash.toString() });
      }
      const onCredit = due.sub(cash);
      if (onCredit.isPositive() && !order.customer_id) {
        throw new AppError('PAYMENT_MISMATCH', 'Livraison non payée sans client identifié', { due: onCredit.toString() });
      }
      if (order.customer_id) await this.sales.lockBalanceAndCheckCredit(tx, order.customer_id, onCredit);

      // Stock réservé pour la commande (chargé dans le camion) : libéré puis sorti du camion.
      await this.inventory.releaseForOrderLines(tx, plan.lines.map((l) => l.id), 'RELEASED');
      const costs = await this.inventory.issueToCustomer(tx, {
        fromLocationId: route.vehicleLocationId,
        sourceType: 'DELIVERY',
        sourceId: order.id,
        lines: plan.lines.map((l) => ({ key: l.id, variantId: l.variantId, quantityBase: l.quantityBase })),
      });
      for (const l of plan.lines) {
        await tx.db
          .updateTable('sales.order_lines')
          .set({ unit_cost_snapshot: costs.get(l.id) ?? '0', fulfill_location_id: route.vehicleLocationId })
          .where('id', '=', l.id)
          .execute();
      }

      const at = deviceTime(body.occurredAt, new Date());
      const status = plan.full ? 'DELIVERED' : 'PARTIAL';
      await tx.db
        .updateTable('distribution.delivery_assignments')
        .set({ status, delivered_at: at, proof_attachment_id: body.proofAttachmentId ?? null })
        .where('id', '=', delivery.id)
        .execute();

      const paid = prepaid.add(cash);
      const paymentStatus = paid.gte(deliveredAmount) ? 'PAID' : paid.isPositive() ? 'PARTIALLY_PAID' : 'UNPAID';
      await tx.db
        .updateTable('sales.orders')
        .set({ status: 'DELIVERED', fulfillment_status: plan.full ? 'FULFILLED' : 'PARTIALLY_FULFILLED', payment_status: paymentStatus })
        .where('id', '=', order.id)
        .execute();

      // Numéros en dernier (verrou de série court).
      const recorded = await this.finance.recordOrderPayments(tx, {
        orderId: order.id,
        customerId: order.customer_id,
        idempotencyBase: `delivery:${delivery.id}`,
        series: route.series,
        payments: [{ method: 'CASH', amount: cash, cashAccountId: distributor.walletAccountId }],
      });
      if (order.customer_id) {
        const earlier = await this.unledgeredPayments(tx, order.id);
        await this.sales.postLedger(tx, [
          { customerId: order.customer_id, type: 'INVOICE', debit: deliveredAmount, sourceType: 'ORDER', sourceId: order.id },
          ...earlier.map((p) => ({ customerId: order.customer_id!, type: 'PAYMENT' as const, credit: Money.of(p.amount), sourceType: 'PAYMENT', sourceId: p.id })),
        ]);
      }

      tx.outbox.publish(
        'distribution.delivery.confirmed',
        { deliveryId: delivery.id, orderId: order.id, routeId: route.id, status, payments: recorded.map((p) => p.id) },
        { aggregateId: delivery.id, branchId: route.branchId },
      );

      return {
        id: delivery.id,
        status,
        orderId: order.id,
        orderNumber: order.number,
        deliveredAmount: deliveredAmount.toString(),
        paid: paid.toString(),
        onCredit: onCredit.toString(),
        paymentStatus,
      };
    });
  }

  /**
   * Échec des livraisons encore en attente d'un arrêt (client absent, refus…) :
   * la commande revient « prête » pour une autre tournée.
   */
  async failPending(tx: TxContext, stopId: string, reason: string): Promise<number> {
    const failed = await tx.db
      .updateTable('distribution.delivery_assignments')
      .set({ status: 'FAILED', failure_reason: reason })
      .where('stop_id', '=', stopId)
      .where('status', '=', 'ASSIGNED')
      .returning(['id', 'order_id'])
      .execute();
    if (failed.length > 0) {
      await tx.db
        .updateTable('sales.orders')
        .set({ status: 'READY' })
        .where('id', 'in', failed.map((f) => f.order_id))
        .where('status', '=', 'OUT_FOR_DELIVERY')
        .execute();
      for (const f of failed) {
        tx.outbox.publish('distribution.delivery.failed', { deliveryId: f.id, orderId: f.order_id, reason }, { aggregateId: f.id });
      }
    }
    return failed.length;
  }

  /** Livraisons encore à confirmer pour un arrêt. */
  async pendingCount(tx: TxContext, stopId: string): Promise<number> {
    const row = await tx.db
      .selectFrom('distribution.delivery_assignments')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('stop_id', '=', stopId)
      .where('status', '=', 'ASSIGNED')
      .executeTakeFirstOrThrow();
    return Number(row.n);
  }

  private async ownAssignment(tx: TxContext, distributorId: string, deliveryId: string) {
    const a = await tx.db
      .selectFrom('distribution.delivery_assignments as da')
      .innerJoin('distribution.routes as r', 'r.id', 'da.route_id')
      .select(['da.id', 'da.status', 'da.route_id', 'da.stop_id', 'da.order_id'])
      .where('da.id', '=', deliveryId)
      .where('r.distributor_id', '=', distributorId)
      .forUpdate('da')
      .executeTakeFirst();
    if (!a) throw notFound('delivery');
    return a;
  }

  /** Lignes livrées : quantité ≤ commandée ; valeur au prorata des lignes. */
  private async deliveredLines(tx: TxContext, orderId: string, requested: Distribution.ConfirmDeliveryBody['lines']) {
    const lines = await tx.db
      .selectFrom('sales.order_lines')
      .select(['id', 'variant_id', 'quantity', 'quantity_base', 'line_total'])
      .where('order_id', '=', orderId)
      .execute();
    const byId = new Map(lines.map((l) => [l.id, l]));
    const seen = new Set<string>();
    const out: Array<{ id: string; variantId: string; quantityBase: Quantity; full: boolean }> = [];
    let value = Money.zero();
    requested.forEach((r, i) => {
      const line = byId.get(r.orderLineId);
      if (!line || seen.has(r.orderLineId)) {
        throw new AppError('VALIDATION_FAILED', undefined, {
          errors: [{ path: `body.lines.${i}.orderLineId`, message: 'Ligne absente de la commande ou en double', code: 'invalid' }],
        });
      }
      seen.add(r.orderLineId);
      const qty = Quantity.of(r.quantity);
      if (qty.gt(Quantity.of(line.quantity))) {
        throw new AppError('VALIDATION_FAILED', undefined, {
          errors: [{ path: `body.lines.${i}.quantity`, message: `Au plus ${Quantity.of(line.quantity).toString()}`, code: 'too_big' }],
        });
      }
      const ratio = new Decimal(qty.toString()).dividedBy(line.quantity);
      out.push({ id: line.id, variantId: line.variant_id, quantityBase: Quantity.of(line.quantity_base).mul(ratio).round(), full: ratio.eq(1) });
      value = value.add(Money.of(line.line_total).mul(ratio));
    });
    const full = out.length === lines.length && out.every((l) => l.full);
    return { lines: out, full, value: value.round() };
  }

  /** Paiements confirmés déjà affectés à la commande (paiement en ligne avant livraison). */
  private async paidBefore(tx: TxContext, orderId: string): Promise<Money> {
    const row = await sql<{ paid: string }>`
      SELECT coalesce(sum(a.amount), 0) AS paid
      FROM finance.payment_allocations a JOIN finance.payments p ON p.id = a.payment_id
      WHERE a.order_id = ${orderId}::uuid AND p.status = 'CONFIRMED'`.execute(tx.db);
    return Money.of(row.rows[0]?.paid ?? '0');
  }

  /** Paiements de la commande pas encore portés au registre client (y compris ceux de cette livraison). */
  private async unledgeredPayments(tx: TxContext, orderId: string): Promise<Array<{ id: string; amount: string }>> {
    const rows = await sql<{ id: string; amount: string }>`
      SELECT p.id, a.amount
      FROM finance.payment_allocations a JOIN finance.payments p ON p.id = a.payment_id
      WHERE a.order_id = ${orderId}::uuid AND p.status = 'CONFIRMED'
        AND NOT EXISTS (SELECT 1 FROM sales.customer_ledger_entries e
                        WHERE e.source_type = 'PAYMENT' AND e.source_id = p.id)
      ORDER BY p.id`.execute(tx.db);
    return rows.rows;
  }
}
