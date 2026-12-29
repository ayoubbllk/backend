import type { EventType } from '@erp/contracts';

/** Files BullMQ (§Événements) : chaque consommateur réessaie de son côté sans bloquer les autres. */
export const QUEUES = {
  critical: { concurrency: 10, attempts: 10 },
  notifications: { concurrency: 20, attempts: 5 },
  documents: { concurrency: 4, attempts: 3 },
  integrations: { concurrency: 5, attempts: 8 },
  reporting: { concurrency: 2, attempts: 5 },
  'imports-exports': { concurrency: 2, attempts: 1 },
} as const;

export type QueueName = keyof typeof QUEUES;

export interface Subscription {
  /** Nom stable du consommateur : clé de core.consumed_events. */
  readonly consumer: string;
  readonly queue: QueueName;
}

/**
 * Abonnés par type d'événement. Un événement sans abonné est simplement marqué
 * publié. Ajouter un abonné = ajouter une ligne ici et son processeur.
 */
export const SUBSCRIPTIONS: Partial<Record<EventType, readonly Subscription[]>> = {
  'sales.order.completed': [{ consumer: 'reporting.daily-sales', queue: 'reporting' }],
  'artisan.profile.verified': [{ consumer: 'notifications.dispatch', queue: 'notifications' }],
  'ecommerce.order.confirmed': [{ consumer: 'notifications.dispatch', queue: 'notifications' }],
  'ecommerce.shipment.shipped': [{ consumer: 'notifications.dispatch', queue: 'notifications' }],
  'ecommerce.shipment.delivered': [{ consumer: 'notifications.dispatch', queue: 'notifications' }],
};
