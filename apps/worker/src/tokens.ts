export interface WorkerOptions {
  readonly outboxBatchSize: number;
  readonly outboxPollMs: number;
  /** Connexion directe (hors PgBouncer) pour LISTEN outbox. */
  readonly listenUrl: string;
}

export const WORKER_OPTIONS = Symbol('WORKER_OPTIONS');
export const QUEUE_REGISTRY = Symbol('QUEUE_REGISTRY');
export const QUEUE_CONNECTION = Symbol('QUEUE_CONNECTION');
