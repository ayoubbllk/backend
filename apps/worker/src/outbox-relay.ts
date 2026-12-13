import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import type { EventEnvelope, EventType } from '@erp/contracts';
import { pg } from '@erp/db';
import { Database, type OutboxPayload } from '@erp/modules/platform';
import type { Queue } from 'bullmq';
import { sql } from 'kysely';
import { QUEUE_REGISTRY, WORKER_OPTIONS, type WorkerOptions } from './tokens';
import { SUBSCRIPTIONS } from './subscriptions';

/**
 * Relais outbox → BullMQ. Réveillé immédiatement par pg_notify('outbox'),
 * sondage toutes les 500 ms en filet. Lit par lots en FOR UPDATE SKIP LOCKED
 * (plusieurs relais sans doublon), crée un job par abonné avec un identifiant
 * déterministe (événement_consommateur), puis marque l'événement publié.
 */
@Injectable()
export class OutboxRelay implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(OutboxRelay.name);
  private listener: pg.Client | null = null;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private pending = false;
  private stopped = false;

  constructor(
    private readonly database: Database,
    @Inject(QUEUE_REGISTRY) private readonly queues: ReadonlyMap<string, Queue>,
    @Inject(WORKER_OPTIONS) private readonly options: WorkerOptions,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.listen();
    this.timer = setInterval(() => this.trigger(), this.options.outboxPollMs);
    this.trigger();
  }

  async onApplicationShutdown(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    await this.listener?.end().catch(() => undefined);
  }

  /** Une seule boucle à la fois ; un réveil pendant un lot relance un tour à la fin. */
  trigger(): void {
    if (this.stopped) return;
    if (this.running) {
      this.pending = true;
      return;
    }
    this.running = true;
    void this.drain()
      .catch((error: unknown) => this.logger.error({ msg: 'Relais outbox en échec', err: error }))
      .finally(() => {
        this.running = false;
        if (this.pending) {
          this.pending = false;
          this.trigger();
        }
      });
  }

  private async drain(): Promise<void> {
    for (;;) {
      const published = await this.publishBatch();
      if (published < this.options.outboxBatchSize || this.stopped) return;
    }
  }

  private async publishBatch(): Promise<number> {
    return this.database.ops.transaction().execute(async (trx) => {
      await sql`SELECT set_config('statement_timeout', '10000', true), set_config('lock_timeout', '2000', true)`.execute(trx);
      const events = await trx
        .selectFrom('core.outbox_events')
        .select(['id', 'company_id', 'event_type', 'payload', 'occurred_at'])
        .where('published_at', 'is', null)
        .orderBy('occurred_at')
        .limit(this.options.outboxBatchSize)
        .forUpdate()
        .skipLocked()
        .execute();
      if (events.length === 0) return 0;

      const byQueue = new Map<string, Array<{ name: string; data: EventEnvelope; opts: { jobId: string } }>>();
      for (const event of events) {
        const payload = event.payload as unknown as OutboxPayload;
        const envelope: EventEnvelope = {
          id: event.id,
          type: event.event_type,
          version: payload.version,
          occurredAt: event.occurred_at.toISOString(),
          companyId: event.company_id,
          branchId: payload.branchId,
          actor: payload.actor,
          traceparent: payload.traceparent,
          data: payload.data,
        };
        for (const sub of SUBSCRIPTIONS[event.event_type as EventType] ?? []) {
          const jobs = byQueue.get(sub.queue) ?? [];
          jobs.push({ name: sub.consumer, data: envelope, opts: { jobId: `${event.id}_${sub.consumer}` } });
          byQueue.set(sub.queue, jobs);
        }
      }

      // Un aller-retour Redis par file ; en cas d'échec la transaction est annulée et
      // les événements restent à publier (ils survivent 7 jours dans l'outbox).
      for (const [queueName, jobs] of byQueue) {
        const queue = this.queues.get(queueName);
        if (!queue) throw new Error(`File inconnue : ${queueName}`);
        await queue.addBulk(jobs);
      }

      await trx
        .updateTable('core.outbox_events')
        .set({ published_at: sql<Date>`now()`, attempts: sql<number>`attempts + 1` })
        .where('id', 'in', events.map((e) => e.id))
        .execute();
      return events.length;
    });
  }

  /**
   * Connexion dédiée et directe à PostgreSQL (LISTEN ne traverse pas PgBouncer en
   * mode transaction). Perdue, elle est rétablie ; le sondage couvre l'intervalle.
   */
  private async listen(): Promise<void> {
    if (this.stopped) return;
    const client = new pg.Client({ connectionString: this.options.listenUrl, application_name: 'worker:outbox-listen' });
    client.on('notification', () => this.trigger());
    client.on('error', (error) => {
      this.logger.warn(`Écoute outbox perdue : ${error.message}`);
      this.listener = null;
      setTimeout(() => void this.listen().catch(() => undefined), 5_000).unref();
    });
    try {
      await client.connect();
      await client.query('LISTEN outbox');
      this.listener = client;
    } catch (error) {
      this.logger.warn(`LISTEN outbox impossible, sondage seul : ${(error as Error).message}`);
      await client.end().catch(() => undefined);
      setTimeout(() => void this.listen().catch(() => undefined), 5_000).unref();
    }
  }
}
