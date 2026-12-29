import { Injectable } from '@nestjs/common';
import type { EventCatalog, EventEnvelope } from '@erp/contracts';
import { systemContext } from '@erp/kernel';
import { sql } from 'kysely';
import { type TxContext, UnitOfWork } from '../../platform';
import { NotificationApi } from './notification-api';

const CONSUMER = 'notifications.dispatch';

export type DispatchedEvent =
  | EventEnvelope<'artisan.profile.verified', EventCatalog['artisan.profile.verified']>
  | EventEnvelope<'ecommerce.order.confirmed', EventCatalog['ecommerce.order.confirmed']>
  | EventEnvelope<'ecommerce.shipment.shipped', EventCatalog['ecommerce.shipment.shipped']>
  | EventEnvelope<'ecommerce.shipment.delivered', EventCatalog['ecommerce.shipment.delivered']>;

/**
 * Consommateur d'événements (worker, file « notifications ») : prévient les clients et
 * les artisans dans l'application (et met en file les envois push ou e-mail). Idempotent
 * par core.consumed_events : un événement rejoué ne notifie jamais deux fois.
 */
@Injectable()
export class NotificationDispatcher {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly notifications: NotificationApi,
  ) {}

  async handle(event: DispatchedEvent): Promise<'applied' | 'duplicate'> {
    const ctx = systemContext(CONSUMER, {
      requestId: event.id,
      traceId: event.traceparent?.split('-')[1] ?? event.id.replace(/-/g, ''),
      traceparent: event.traceparent,
      companyId: event.companyId,
    });
    return this.uow.run(ctx, { retry: true }, async (tx) => {
      const claimed = await tx.db
        .insertInto('core.consumed_events')
        .values({ event_id: event.id, consumer: CONSUMER })
        .onConflict((oc) => oc.columns(['event_id', 'consumer']).doNothing())
        .returning('event_id')
        .executeTakeFirst();
      if (!claimed) return 'duplicate';
      if (event.type === 'artisan.profile.verified') {
        await this.notifications.notify(tx, { userIds: await customerUsers(tx, event.data.customerId), code: 'artisan.verified', data: {}, channels: ['EMAIL'] });
      } else if (event.type === 'ecommerce.order.confirmed') {
        await this.notifications.notify(tx, { userIds: await customerUsers(tx, event.data.customerId), code: 'order.confirmed', data: { number: event.data.number }, channels: ['PUSH'] });
      } else if (event.type === 'ecommerce.shipment.delivered') {
        await this.notifications.notify(tx, { userIds: await customerUsers(tx, event.data.customerId), code: 'order.delivered', data: { number: event.data.number }, channels: ['PUSH'] });
      } else {
        await this.notifications.notify(tx, {
          userIds: await customerUsers(tx, event.data.customerId),
          code: 'order.out_for_delivery',
          data: { number: event.data.number, carrier: event.data.carrier ?? '', trackingNumber: event.data.trackingNumber ?? '' },
          channels: ['PUSH'],
        });
      }
      return 'applied';
    });
  }
}

/** Comptes rattachés à la fiche client (propriétaire, acheteurs). */
async function customerUsers(tx: Pick<TxContext, 'db'>, customerId: string): Promise<string[]> {
  const r = await sql<{ user_id: string }>`SELECT user_id FROM sales.customer_users WHERE customer_id = ${customerId}::uuid AND role IN ('OWNER', 'BUYER')`.execute(tx.db);
  return r.rows.map((x) => x.user_id);
}
