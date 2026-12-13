import { Injectable } from '@nestjs/common';
import { AppError, Money, newId, type Quantity } from '@erp/kernel';
import { sql } from 'kysely';
import type { DocumentTotals } from '../../pricing';
import { DocumentNumbering, notFound, type TxContext } from '../../platform';

export type SalesChannel = 'POS' | 'WEB' | 'MOBILE' | 'DISTRIBUTION' | 'BACKOFFICE';
export type OrderStatus = 'DRAFT' | 'PENDING' | 'CONFIRMED' | 'COMPLETED' | 'CANCELLED';
export type PaymentStatus = 'UNPAID' | 'PARTIALLY_PAID' | 'PAID';

export interface NewOrderLine {
  readonly id: string;
  readonly lineNo: number;
  readonly variantId: string;
  readonly productUnitId: string;
  readonly sku: string;
  readonly name: string;
  readonly quantity: Quantity;
  readonly quantityBase: Quantity;
  readonly unitPrice: Money;
  readonly discount: Money;
  readonly taxRate: string;
  readonly lineTotal: Money;
  readonly unitCost: string;
  readonly fulfillLocationId: string | null;
}

export interface NewOrder {
  readonly id: string;
  readonly number: string;
  readonly channel: SalesChannel;
  readonly status: OrderStatus;
  readonly paymentStatus: PaymentStatus;
  readonly fulfillmentStatus: 'UNFULFILLED' | 'FULFILLED';
  readonly branchId: string;
  readonly storeId: string | null;
  readonly customerId: string | null;
  readonly priceListId: string;
  readonly totals: DocumentTotals;
  readonly clientRef?: string | null;
  readonly shippingSnapshot?: Record<string, unknown> | null;
  readonly lines: readonly NewOrderLine[];
}

export interface SaleCustomer {
  readonly id: string;
  readonly code: string;
  readonly type: string;
  readonly status: string;
  readonly displayName: string;
  readonly defaultPriceListId: string | null;
  readonly snapshot: Record<string, string | null>;
}

export interface LedgerEntry {
  readonly customerId: string;
  readonly type: 'INVOICE' | 'CREDIT_NOTE' | 'PAYMENT' | 'REFUND' | 'ADJUSTMENT' | 'OPENING';
  readonly debit?: Money;
  readonly credit?: Money;
  readonly sourceType: string;
  readonly sourceId: string;
  readonly dueDate?: string | null;
}

/**
 * API publique des ventes : vente unique dans sales.orders quel que soit le
 * canal, registre client en insertion seule et solde projeté verrouillable,
 * factures immuables numérotées sans trous.
 */
@Injectable()
export class SalesApi {
  constructor(private readonly numbering: DocumentNumbering) {}

  async customerForSale(tx: TxContext, customerId: string): Promise<SaleCustomer> {
    const c = await tx.db
      .selectFrom('sales.customers')
      .select(['id', 'code', 'type', 'status', 'display_name', 'nif', 'nis', 'rc', 'art_imposition', 'phone', 'email', 'default_price_list_id'])
      .where('id', '=', customerId)
      .executeTakeFirst();
    if (!c) throw notFound('customer');
    if (c.status === 'ARCHIVED') throw new AppError('INVALID_REFERENCE', 'Client archivé', { customerId });
    return {
      id: c.id,
      code: c.code,
      type: c.type,
      status: c.status,
      displayName: c.display_name,
      defaultPriceListId: c.default_price_list_id,
      snapshot: { code: c.code, name: c.display_name, nif: c.nif, nis: c.nis, rc: c.rc, artImposition: c.art_imposition, phone: c.phone },
    };
  }

  /** Fiche client rattachée à un compte de la boutique (propriétaire ou acheteur). */
  async customerOfUser(tx: TxContext, userId: string): Promise<SaleCustomer> {
    const link = await tx.db
      .selectFrom('sales.customer_users as cu')
      .innerJoin('sales.customers as c', 'c.id', 'cu.customer_id')
      .select('c.id')
      .where('cu.user_id', '=', userId)
      .where('cu.role', 'in', ['OWNER', 'BUYER'])
      .where('c.status', '<>', 'ARCHIVED')
      .orderBy('cu.role', 'desc')
      .executeTakeFirst();
    if (!link) throw new AppError('FORBIDDEN', 'Aucune fiche client associée à ce compte');
    return this.customerForSale(tx, link.id);
  }

  /** Adresse de livraison du client, figée dans la commande. */
  async deliveryAddress(tx: TxContext, customerId: string, addressId: string): Promise<{ wilayaCode: number; snapshot: Record<string, unknown> }> {
    const a = await tx.db
      .selectFrom('sales.customer_addresses')
      .select(['id', 'label', 'wilaya_code', 'commune', 'address_line', 'phone'])
      .where('id', '=', addressId)
      .where('customer_id', '=', customerId)
      .executeTakeFirst();
    if (!a) throw notFound('customer_address');
    return {
      wilayaCode: a.wilaya_code,
      snapshot: { addressId: a.id, label: a.label, wilayaCode: a.wilaya_code, commune: a.commune, addressLine: a.address_line, phone: a.phone },
    };
  }

  /**
   * Read model des agrégats de vente : lignes d'une commande avec chiffre
   * d'affaires HT (recalculé depuis le mode TTC/HT de la liste) et coût de sortie.
   */
  async orderForReporting(tx: TxContext, orderId: string) {
    const rows = await sql<{
      created_at: Date;
      company_id: string;
      branch_id: string;
      store_id: string | null;
      sales_channel: string;
      variant_id: string;
      quantity_base: string;
      revenue_ht: string;
      cost: string;
    }>`
      SELECT o.created_at, o.company_id, o.branch_id, o.store_id, o.sales_channel, l.variant_id, l.quantity_base,
             CASE WHEN pl.prices_include_tax THEN round(l.line_total / (1 + l.tax_rate_snapshot / 100), 2)
                  ELSE l.line_total END AS revenue_ht,
             round(l.unit_cost_snapshot * l.quantity_base, 2) AS cost
      FROM sales.orders o
      JOIN sales.order_lines l ON l.order_id = o.id
      JOIN catalog.price_lists pl ON pl.id = o.price_list_id
      WHERE o.id = ${orderId}::uuid
      ORDER BY l.line_no`.execute(tx.db);
    return rows.rows;
  }

  /** Commandes PENDING portant ces lignes (candidates à l'annulation sur expiration). */
  async pendingOrdersOfLines(tx: TxContext, lineIds: readonly string[], limit: number): Promise<Array<{ orderId: string; companyId: string }>> {
    if (lineIds.length === 0) return [];
    const rows = await tx.db
      .selectFrom('sales.order_lines as l')
      .innerJoin('sales.orders as o', 'o.id', 'l.order_id')
      .select(['o.id', 'o.company_id'])
      .distinct()
      .where('l.id', 'in', lineIds)
      .where('o.status', '=', 'PENDING')
      .limit(limit)
      .execute();
    return rows.map((r) => ({ orderId: r.id, companyId: r.company_id }));
  }

  /**
   * Annulation d'une commande non encore confirmée (expiration, décision client).
   * Verrou SKIP LOCKED : une commande en cours de traitement ailleurs est ignorée.
   */
  async cancelPendingOrder(tx: TxContext, orderId: string): Promise<{ lineIds: string[]; branchId: string } | null> {
    const locked = await tx.db
      .selectFrom('sales.orders')
      .select('id')
      .where('id', '=', orderId)
      .where('status', '=', 'PENDING')
      .forUpdate()
      .skipLocked()
      .executeTakeFirst();
    if (!locked) return null;
    const order = await tx.db
      .updateTable('sales.orders')
      .set({ status: 'CANCELLED' })
      .where('id', '=', orderId)
      .returning(['id', 'branch_id'])
      .executeTakeFirstOrThrow();
    const lines = await tx.db.selectFrom('sales.order_lines').select('id').where('order_id', '=', orderId).execute();
    return { lineIds: lines.map((l) => l.id), branchId: order.branch_id };
  }

  /**
   * Verrou du solde client, puis contrôle de crédit si une part reste due. Le
   * verrou est pris pour TOUTE vente à un client identifié, avant le stock et les
   * numéros : le registre client sera écrit plus loin dans la même transaction,
   * et un ordre de verrouillage unique empêche tout interblocage. Deux commandes
   * simultanées d'un même client ne peuvent plus passer toutes deux le plafond.
   */
  async lockBalanceAndCheckCredit(tx: TxContext, customerId: string, amountOnCredit: Money): Promise<void> {
    const result = await sql<{ balance: string; credit_limit: string; status: string }>`
      SELECT balance, credit_limit, status FROM sales.lock_customer_balance(${customerId}::uuid)`.execute(tx.db);
    const row = result.rows[0];
    if (!row) throw notFound('customer');
    if (!amountOnCredit.isPositive()) return;
    if (row.status !== 'ACTIVE') throw new AppError('CUSTOMER_BLOCKED', undefined, { customerId });
    const balance = Money.of(row.balance);
    const limit = Money.of(row.credit_limit);
    if (balance.add(amountOnCredit).gt(limit)) {
      throw new AppError('CREDIT_LIMIT_EXCEEDED', undefined, {
        customerId,
        balance: balance.toString(),
        creditLimit: limit.toString(),
        requested: amountOnCredit.toString(),
      });
    }
  }

  /** Écritures du registre client ; le solde projeté suit par trigger dans la même transaction. */
  async postLedger(tx: TxContext, entries: readonly LedgerEntry[]): Promise<void> {
    const rows = entries
      .filter((e) => (e.debit?.isPositive() ?? false) || (e.credit?.isPositive() ?? false))
      .map((e) => ({
        company_id: tx.ctx.companyId!,
        customer_id: e.customerId,
        type: e.type,
        debit: (e.debit ?? Money.zero()).toString(),
        credit: (e.credit ?? Money.zero()).toString(),
        source_type: e.sourceType,
        source_id: e.sourceId,
        due_date: e.dueDate ?? null,
      }));
    if (rows.length > 0) await tx.db.insertInto('sales.customer_ledger_entries').values(rows).execute();
  }

  async insertOrder(tx: TxContext, order: NewOrder): Promise<void> {
    const t = order.totals;
    await tx.db
      .insertInto('sales.orders')
      .values({
        id: order.id,
        company_id: tx.ctx.companyId!,
        branch_id: order.branchId,
        store_id: order.storeId,
        number: order.number,
        sales_channel: order.channel,
        customer_id: order.customerId,
        price_list_id: order.priceListId,
        status: order.status,
        payment_status: order.paymentStatus,
        fulfillment_status: order.fulfillmentStatus,
        subtotal: t.subtotal.toString(),
        discount_total: t.discountTotal.toString(),
        tax_total: t.taxTotal.toString(),
        shipping_total: t.shippingTotal.toString(),
        stamp_duty: t.stampDuty.toString(),
        grand_total: t.grandTotal.toString(),
        client_ref: order.clientRef ?? null,
        shipping_snapshot: order.shippingSnapshot ? JSON.stringify(order.shippingSnapshot) : null,
      })
      .execute();
    await tx.db
      .insertInto('sales.order_lines')
      .values(
        order.lines.map((l) => ({
          id: l.id,
          order_id: order.id,
          line_no: l.lineNo,
          variant_id: l.variantId,
          product_unit_id: l.productUnitId,
          sku_snapshot: l.sku,
          name_snapshot: l.name,
          quantity: l.quantity.toString(),
          quantity_base: l.quantityBase.toString(),
          unit_price: l.unitPrice.toString(),
          discount_amount: l.discount.toString(),
          tax_rate_snapshot: l.taxRate,
          line_total: l.lineTotal.toString(),
          unit_cost_snapshot: l.unitCost,
          fulfill_location_id: l.fulfillLocationId,
        })),
      )
      .execute();
  }

  /**
   * Facture d'une commande : brouillon + lignes, puis émission. Le numéro légal
   * est pris en dernier (verrou de série le plus court) ; la base calcule
   * l'empreinte chaînée à l'émission et fige la facture.
   */
  async issueInvoiceForOrder(
    tx: TxContext,
    params: { orderId: string; customer: SaleCustomer | null; series: string },
  ): Promise<{ id: string; number: string }> {
    const order = await tx.db
      .selectFrom('sales.orders')
      .select(['id', 'customer_id', 'subtotal', 'tax_total', 'stamp_duty', 'grand_total'])
      .where('id', '=', params.orderId)
      .executeTakeFirst();
    if (!order) throw notFound('order');
    const id = newId();
    await tx.db
      .insertInto('sales.invoices')
      .values({
        id,
        company_id: tx.ctx.companyId!,
        type: 'INVOICE',
        order_id: order.id,
        customer_id: order.customer_id,
        customer_snapshot: JSON.stringify(params.customer?.snapshot ?? {}),
        subtotal: order.subtotal,
        tax_total: order.tax_total,
        stamp_duty: order.stamp_duty,
        grand_total: order.grand_total,
        status: 'DRAFT',
        series: params.series.toUpperCase(),
      })
      .execute();
    await tx.db
      .insertInto('sales.invoice_lines')
      .columns(['invoice_id', 'order_line_id', 'description', 'quantity', 'unit_price', 'tax_rate', 'line_total'])
      .expression((eb) =>
        eb
          .selectFrom('sales.order_lines')
          .select([
            eb.val(id).as('invoice_id'),
            'id',
            'name_snapshot',
            'quantity',
            'unit_price',
            'tax_rate_snapshot',
            'line_total',
          ])
          .where('order_id', '=', order.id)
          .orderBy('line_no'),
      )
      .execute();
    const number = await this.numbering.next(tx, 'INVOICE', params.series);
    await tx.db.updateTable('sales.invoices').set({ status: 'ISSUED', number }).where('id', '=', id).execute();
    tx.outbox.publish('sales.invoice.issued', { invoiceId: id, orderId: order.id, number }, { aggregateId: id });
    return { id, number };
  }
}
