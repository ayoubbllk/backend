import { Money } from '@erp/kernel';
import { sql } from 'kysely';
import type { TxContext } from '../../platform';

/**
 * Argent d'une commande, recalculé depuis les écritures (jamais stocké en double) :
 * encaissé (paiements confirmés affectés à la commande ou à ses factures), avoirs
 * émis sur ses factures, remboursements versés.
 */
export async function orderMoney(tx: Pick<TxContext, 'db'>, orderId: string): Promise<{ paid: Money; credited: Money; refunded: Money }> {
  const row = await sql<{ paid: string; credited: string; refunded: string }>`
    SELECT
      (SELECT coalesce(sum(a.amount), 0) FROM finance.payment_allocations a JOIN finance.payments p ON p.id = a.payment_id
        WHERE p.status = 'CONFIRMED' AND p.direction = 'IN'
          AND (a.order_id = ${orderId}::uuid OR a.invoice_id IN (SELECT i.id FROM sales.invoices i WHERE i.order_id = ${orderId}::uuid)))::text AS paid,
      (SELECT coalesce(sum(cn.grand_total), 0) FROM sales.invoices cn JOIN sales.invoices i ON i.id = cn.original_invoice_id
        WHERE cn.type = 'CREDIT_NOTE' AND cn.status = 'ISSUED' AND i.order_id = ${orderId}::uuid)::text AS credited,
      (SELECT coalesce(sum(rf.amount), 0) FROM sales.refunds rf JOIN sales.returns rt ON rt.id = rf.return_id
        WHERE rf.status = 'PAID' AND rt.order_id = ${orderId}::uuid)::text AS refunded`.execute(tx.db);
  const r = row.rows[0]!;
  return { paid: Money.of(r.paid), credited: Money.of(r.credited), refunded: Money.of(r.refunded) };
}

/**
 * Statut de paiement d'une commande, puis clôture automatique d'une commande
 * back-office livrée, facturée et soldée.
 */
export async function refreshPaymentStatus(tx: Pick<TxContext, 'db'>, orderId: string): Promise<void> {
  const order = await tx.db.selectFrom('sales.orders').select(['grand_total', 'status', 'payment_status', 'sales_channel']).where('id', '=', orderId).executeTakeFirst();
  if (!order) return;
  const { paid, credited, refunded } = await orderMoney(tx, orderId);
  const due = Money.of(order.grand_total).sub(credited);
  let status: string;
  if (refunded.isPositive()) status = paid.sub(refunded).isPositive() ? 'PARTIALLY_REFUNDED' : 'REFUNDED';
  else if (paid.isPositive() && !paid.lt(due)) status = 'PAID';
  else if (paid.isPositive()) status = 'PARTIALLY_PAID';
  else status = order.sales_channel === 'POS' ? order.payment_status : 'UNPAID';
  if (status !== order.payment_status) await tx.db.updateTable('sales.orders').set({ payment_status: status }).where('id', '=', orderId).execute();
  if (order.sales_channel === 'BACKOFFICE' && order.status === 'DELIVERED' && status === 'PAID') {
    const invoiced = await tx.db.selectFrom('sales.invoices').select('id').where('order_id', '=', orderId).where('type', '=', 'INVOICE').where('status', '=', 'ISSUED').executeTakeFirst();
    if (invoiced) await tx.db.updateTable('sales.orders').set({ status: 'COMPLETED' }).where('id', '=', orderId).execute();
  }
}
