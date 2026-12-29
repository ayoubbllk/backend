/**
 * Événements métier publiés par l'outbox. Nom : `contexte.entité.verbe_au_passé`.
 * Un changement incompatible de `data` crée la version 2 ; les deux coexistent
 * le temps de migrer les consommateurs.
 */
export interface EventEnvelope<TType extends string = string, TData = unknown> {
  readonly id: string;
  readonly type: TType;
  readonly version: number;
  readonly occurredAt: string;
  readonly companyId: string | null;
  readonly branchId: string | null;
  readonly actor: string;
  readonly traceparent: string | null;
  readonly data: TData;
}

export interface EventCatalog {
  'sales.order.completed': { orderId: string; channel: 'POS' | 'WEB' | 'MOBILE' | 'DISTRIBUTION' | 'BACKOFFICE'; storeId: string | null };
  'sales.order.placed': { orderId: string; channel: 'WEB' | 'MOBILE'; expiresAt: string | null };
  'sales.order.cancelled': { orderId: string; reason: string };
  'sales.invoice.issued': { invoiceId: string; orderId: string | null; number: string };
  'sales.customer.updated': { customerId: string };
  'finance.payment.confirmed': { paymentId: string; orderId: string | null; amount: string; method: string };
  'inventory.adjustment.posted': { adjustmentId: string; locationId: string };
  'inventory.reservation.expired': { count: number };
  'inventory.transfer.shipped': { transferId: string; fromLocationId: string; toLocationId: string };
  'inventory.transfer.received': { transferId: string; toLocationId: string };
  'inventory.count.posted': { countId: string; locationId: string };
  'purchasing.order.approved': { purchaseOrderId: string };
  'purchasing.receipt.validated': { receiptId: string; locationId: string };
  'pos.session.opened': { sessionId: string; terminalId: string };
  'pos.session.closed': { sessionId: string; terminalId: string; difference: string };
  'pos.session.approved': { sessionId: string; terminalId: string };
  'identity.permissions.changed': { userId: string };
  'identity.session.revoked': { sessionIds: string[]; reason: string };
  'distribution.delivery.confirmed': { deliveryId: string; orderId: string; routeId: string; status: 'DELIVERED' | 'PARTIAL'; payments: string[] };
  'distribution.delivery.failed': { deliveryId: string; orderId: string; reason: string };
  'distribution.return.received': { returnId: string; orderId: string; routeId: string };
  'distribution.expense.submitted': { expenseId: string; routeId: string; amount: string };
  'distribution.route.submitted': { routeId: string; reconciliationId: string; cashDifference: string };
  'pricing.price_list.updated': { priceListId: string };
  'catalog.product.updated': { productId: string };
  'artisan.profile.verified': { artisanId: string; customerId: string };
  'artisan.tier.changed': { artisanId: string; customerId: string; tier: 'STANDARD' | 'PREMIUM' };
  'ecommerce.order.confirmed': { orderId: string; customerId: string; number: string };
  'ecommerce.shipment.shipped': { orderId: string; customerId: string; number: string; carrier: string | null; trackingNumber: string | null };
  /** L'équipe a passé l'expédition à « Livrée » dans l'ERP : le client est prévenu. */
  'ecommerce.shipment.delivered': { orderId: string; customerId: string; number: string };
}

export type EventType = keyof EventCatalog;

/** Version courante de chaque type d'événement. */
export const EVENT_VERSIONS: { readonly [K in EventType]: number } = {
  'sales.order.completed': 1,
  'sales.order.placed': 1,
  'sales.order.cancelled': 1,
  'sales.invoice.issued': 1,
  'sales.customer.updated': 1,
  'finance.payment.confirmed': 1,
  'inventory.adjustment.posted': 1,
  'inventory.reservation.expired': 1,
  'inventory.transfer.shipped': 1,
  'inventory.transfer.received': 1,
  'inventory.count.posted': 1,
  'purchasing.order.approved': 1,
  'purchasing.receipt.validated': 1,
  'pos.session.opened': 1,
  'pos.session.closed': 1,
  'pos.session.approved': 1,
  'identity.permissions.changed': 1,
  'identity.session.revoked': 1,
  'distribution.delivery.confirmed': 1,
  'distribution.delivery.failed': 1,
  'distribution.return.received': 1,
  'distribution.expense.submitted': 1,
  'distribution.route.submitted': 1,
  'pricing.price_list.updated': 1,
  'catalog.product.updated': 1,
  'artisan.profile.verified': 1,
  'artisan.tier.changed': 1,
  'ecommerce.order.confirmed': 1,
  'ecommerce.shipment.shipped': 1,
  'ecommerce.shipment.delivered': 1,
};

/** Agrégat porteur de chaque événement (colonne core.outbox_events.aggregate_type). */
export const EVENT_AGGREGATES: { readonly [K in EventType]: string } = {
  'sales.order.completed': 'order',
  'sales.order.placed': 'order',
  'sales.order.cancelled': 'order',
  'sales.invoice.issued': 'invoice',
  'sales.customer.updated': 'customer',
  'finance.payment.confirmed': 'payment',
  'inventory.adjustment.posted': 'stock_adjustment',
  'inventory.reservation.expired': 'reservation',
  'inventory.transfer.shipped': 'stock_transfer',
  'inventory.transfer.received': 'stock_transfer',
  'inventory.count.posted': 'stock_count',
  'purchasing.order.approved': 'purchase_order',
  'purchasing.receipt.validated': 'goods_receipt',
  'pos.session.opened': 'pos_session',
  'pos.session.closed': 'pos_session',
  'pos.session.approved': 'pos_session',
  'identity.permissions.changed': 'user',
  'identity.session.revoked': 'session',
  'distribution.delivery.confirmed': 'delivery',
  'distribution.delivery.failed': 'delivery',
  'distribution.return.received': 'return',
  'distribution.expense.submitted': 'expense',
  'distribution.route.submitted': 'route',
  'pricing.price_list.updated': 'price_list',
  'catalog.product.updated': 'product',
  'artisan.profile.verified': 'artisan',
  'artisan.tier.changed': 'artisan',
  'ecommerce.order.confirmed': 'order',
  'ecommerce.shipment.shipped': 'shipment',
  'ecommerce.shipment.delivered': 'shipment',
};
