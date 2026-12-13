import { EVENT_AGGREGATES, EVENT_VERSIONS, type EventCatalog, type EventType } from '@erp/contracts';
import { newId, type RequestContext } from '@erp/kernel';
import type { DB } from '@erp/db';
import type { Transaction } from 'kysely';

/** Contenu de core.outbox_events.payload : l'enveloppe sans les colonnes déjà présentes. */
export interface OutboxPayload<T = unknown> {
  readonly version: number;
  readonly branchId: string | null;
  readonly actor: string;
  readonly traceparent: string | null;
  readonly data: T;
}

interface PendingEvent {
  readonly id: string;
  readonly type: EventType;
  readonly aggregateId: string;
  readonly companyId: string | null;
  readonly payload: OutboxPayload;
}

export function actorLabel(ctx: RequestContext): string {
  return ctx.actor.kind === 'user' ? `user:${ctx.actor.userId}` : `system:${ctx.actor.job}`;
}

/**
 * Événements d'une transaction. Écrits dans core.outbox_events juste avant le
 * COMMIT, dans la même transaction que le fait métier : un événement n'existe que
 * si le fait existe.
 */
export class OutboxWriter {
  private readonly pending: PendingEvent[] = [];

  constructor(private readonly ctx: RequestContext) {}

  publish<T extends EventType>(type: T, data: EventCatalog[T], options: { aggregateId: string; branchId?: string | null; companyId?: string | null }): void {
    this.pending.push({
      id: newId(),
      type,
      aggregateId: options.aggregateId,
      companyId: options.companyId !== undefined ? options.companyId : this.ctx.companyId,
      payload: {
        version: EVENT_VERSIONS[type],
        branchId: options.branchId ?? null,
        actor: actorLabel(this.ctx),
        traceparent: this.ctx.traceparent,
        data,
      },
    });
  }

  get size(): number {
    return this.pending.length;
  }

  async flush(db: Transaction<DB>): Promise<void> {
    if (this.pending.length === 0) return;
    await db
      .insertInto('core.outbox_events')
      .values(
        this.pending.map((e) => ({
          id: e.id,
          company_id: e.companyId,
          aggregate_type: EVENT_AGGREGATES[e.type],
          aggregate_id: e.aggregateId,
          event_type: e.type,
          payload: JSON.stringify(e.payload),
        })),
      )
      .execute();
    this.pending.length = 0;
  }
}
