import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import type { EventEnvelope } from '@erp/contracts';
import { type DispatchedEvent, NotificationDispatcher } from '@erp/modules/notification';
import { DailySalesProjector, ReportingProjections } from '@erp/modules/reporting';
import { type Job, Queue, Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import { Maintenance } from './maintenance';
import { QUEUES, type QueueName } from './subscriptions';
import { QUEUE_CONNECTION, QUEUE_REGISTRY } from './tokens';

/** Jobs planifiés (planificateurs BullMQ dédupliqués dans Redis : une exécution même avec plusieurs workers). */
const SCHEDULES: ReadonlyArray<{ id: string; pattern: string; queue: QueueName }> = [
  { id: 'reservations.expire', pattern: '* * * * *', queue: 'critical' },
  { id: 'outbox.lag', pattern: '* * * * *', queue: 'critical' },
  { id: 'partitions.maintain', pattern: '30 1 * * *', queue: 'reporting' },
  { id: 'tables.purge', pattern: '0 2 * * *', queue: 'reporting' },
  { id: 'projections.check', pattern: '30 2 * * *', queue: 'reporting' },
  { id: 'invoices.verify-chain', pattern: '0 3 * * *', queue: 'reporting' },
  { id: 'audit.checkpoint', pattern: '30 3 * * *', queue: 'reporting' },
  { id: 'reporting.route-performance', pattern: '*/15 * * * *', queue: 'reporting' },
  { id: 'reporting.stock-snapshot', pattern: '55 23 * * *', queue: 'reporting' },
  { id: 'service-requests.deadlines', pattern: '5 * * * *', queue: 'reporting' },
];

export function createQueues(connection: Redis): Map<string, Queue> {
  return new Map(
    (Object.keys(QUEUES) as QueueName[]).map((name) => [
      name,
      new Queue(name, {
        connection,
        defaultJobOptions: {
          attempts: QUEUES[name].attempts,
          backoff: { type: 'exponential', delay: 2_000 },
          removeOnComplete: { age: 24 * 3600, count: 10_000 },
          // Les jobs en échec définitif restent visibles (file morte) pour analyse et rejeu.
          removeOnFail: false,
        },
      }),
    ]),
  );
}

/**
 * Processeurs : un Worker BullMQ par file, concurrence fixée par file. Tous
 * les traitements sont idempotents : un job interrompu au déploiement est repris
 * par un autre worker sans double effet.
 */
@Injectable()
export class QueueProcessors implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger('Jobs');
  private readonly workers: Worker[] = [];

  constructor(
    @Inject(QUEUE_CONNECTION) private readonly connection: Redis,
    @Inject(QUEUE_REGISTRY) private readonly queues: ReadonlyMap<string, Queue>,
    private readonly maintenance: Maintenance,
    private readonly dailySales: DailySalesProjector,
    private readonly notifications: NotificationDispatcher,
    private readonly projections: ReportingProjections,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    for (const schedule of SCHEDULES) {
      await this.queues.get(schedule.queue)!.upsertJobScheduler(schedule.id, { pattern: schedule.pattern, tz: 'Africa/Algiers' }, { name: schedule.id });
    }
    for (const name of Object.keys(QUEUES) as QueueName[]) {
      const worker = new Worker(name, (job) => this.process(job), {
        connection: this.connection.duplicate(),
        concurrency: QUEUES[name].concurrency,
      });
      worker.on('failed', (job, error) => {
        const exhausted = job && job.attemptsMade >= (job.opts.attempts ?? 1);
        this.logger[exhausted ? 'error' : 'warn']({
          msg: exhausted ? 'ALERTE job en file morte' : 'Job en échec, nouvel essai',
          job: job?.name,
          id: job?.id,
          attempts: job?.attemptsMade,
          err: error,
        });
      });
      this.workers.push(worker);
    }
  }

  /** Arrêt propre : plus de nouveaux jobs, ceux en cours se terminent (30 s maximum). */
  async onApplicationShutdown(): Promise<void> {
    await Promise.race([Promise.all(this.workers.map((w) => w.close())), new Promise((resolve) => setTimeout(resolve, 30_000))]);
    await Promise.all([...this.queues.values()].map((q) => q.close()));
  }

  private async process(job: Job): Promise<unknown> {
    switch (job.name) {
      case 'reporting.daily-sales':
        return this.dailySales.handle(job.data as EventEnvelope<'sales.order.completed', { orderId: string; channel: 'POS'; storeId: string | null }>);
      case 'notifications.dispatch':
        return this.notifications.handle(job.data as DispatchedEvent);
      case 'reservations.expire':
        return this.maintenance.expireReservations();
      case 'outbox.lag':
        return this.maintenance.outboxLag();
      case 'partitions.maintain':
        return this.maintenance.partitionMaintenance();
      case 'tables.purge':
        return this.maintenance.purge();
      case 'projections.check':
        return this.maintenance.checkProjections();
      case 'invoices.verify-chain':
        return this.maintenance.verifyInvoiceChains();
      case 'reporting.route-performance':
        return this.projections.refreshRoutes();
      case 'reporting.stock-snapshot':
        return this.projections.snapshotStock();
      case 'service-requests.deadlines':
        return this.maintenance.serviceRequestDeadlines();
      case 'audit.checkpoint':
        return this.maintenance.checkpointAuditChain();
      default:
        throw new Error(`Job inconnu : ${job.name}`);
    }
  }
}
