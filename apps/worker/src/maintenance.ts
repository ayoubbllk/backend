import { createHash, randomBytes } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { newId, systemContext } from '@erp/kernel';
import { ServiceRequestDeadlines } from '@erp/modules/artisan';
import { Database } from '@erp/modules/platform';
import { ExpirePendingOrders } from '@erp/modules/sales';
import { sql } from 'kysely';

const GENESIS = '0'.repeat(64);
const PURGE_BATCH = 5_000;

function jobContext(job: string, companyId: string | null) {
  return systemContext(job, { requestId: newId(), traceId: randomBytes(16).toString('hex'), companyId });
}

/**
 * Travaux planifiés. Chacun est idempotent : rejoué ou exécuté par deux
 * workers à la fois, il ne produit aucun effet en double. Une anomalie est
 * journalisée au niveau « error » avec le préfixe ALERTE (règle de supervision).
 */
@Injectable()
export class Maintenance {
  private readonly logger = new Logger('Maintenance');

  constructor(
    private readonly database: Database,
    private readonly expirePendingOrders: ExpirePendingOrders,
    private readonly requestDeadlines: ServiceRequestDeadlines,
  ) {}

  /** Chaque minute : commandes en ligne non confirmées dont la réservation a expiré. */
  async expireReservations(): Promise<number> {
    let total = 0;
    for (;;) {
      const cancelled = await this.expirePendingOrders.run((companyId) => jobContext('reservations.expire', companyId), 50);
      total += cancelled;
      if (cancelled < 50) break;
    }
    if (total > 0) this.logger.log({ msg: 'Commandes expirées annulées, stock libéré', cancelled: total });
    return total;
  }

  /** Chaque heure : délais des demandes d'intervention (48 h sans réponse, 7 j après « Travail terminé », 45 j sans nouvelles). */
  async serviceRequestDeadlines(): Promise<number> {
    const result = await this.requestDeadlines.run(jobContext('service-requests.deadlines', null));
    const total = result.noResponse + result.autoDone + result.noConfirmation;
    if (total > 0) this.logger.log({ msg: 'Délais des demandes d’intervention appliqués', ...result });
    return total;
  }

  /** Chaque nuit et chaque mois : partitions à venir créées, partitions hors rétention supprimées. */
  async partitionMaintenance(): Promise<void> {
    const result = await sql<{ parent: string; created: number; dropped: number }>`SELECT * FROM core.run_partition_maintenance()`.execute(this.database.ops);
    const dropped = result.rows.filter((r) => r.dropped > 0);
    this.logger.log({ msg: 'Maintenance des partitions', tables: result.rows.length, dropped });
    const orphans = await sql<{ default_partition: string }>`SELECT * FROM core.default_partitions_with_rows()`.execute(this.database.ops);
    for (const o of orphans.rows) {
      this.logger.error({ msg: 'ALERTE partition DEFAULT non vide : partition manquante', partition: o.default_partition });
    }
  }

  /** Chaque nuit : clés d'idempotence expirées, événements publiés et consommés anciens (par lots). */
  async purge(): Promise<void> {
    const purged = {
      idempotencyKeys: await this.purgeBatched(sql`DELETE FROM core.idempotency_keys WHERE ctid IN (
        SELECT ctid FROM core.idempotency_keys WHERE expires_at < now() LIMIT ${PURGE_BATCH})`),
      outboxEvents: await this.purgeBatched(sql`DELETE FROM core.outbox_events WHERE ctid IN (
        SELECT ctid FROM core.outbox_events WHERE published_at < now() - interval '7 days' LIMIT ${PURGE_BATCH})`),
      consumedEvents: await this.purgeBatched(sql`DELETE FROM core.consumed_events WHERE ctid IN (
        SELECT ctid FROM core.consumed_events WHERE processed_at < now() - interval '30 days' LIMIT ${PURGE_BATCH})`),
    };
    this.logger.log({ msg: 'Purge des tables à fort renouvellement', ...purged });
  }

  /** Chaque nuit : solde projeté = somme du journal, au centime près. */
  async checkProjections(): Promise<number> {
    const drifts = await sql<{ kind: string; id: string; projected: string; ledger: string }>`SELECT * FROM core.projection_drifts()`.execute(this.database.ops);
    for (const d of drifts.rows) {
      this.logger.error({ msg: 'ALERTE écart entre solde projeté et journal', ...d });
    }
    return drifts.rows.length;
  }

  /** Chaque nuit : chaîne d'empreintes des factures intacte pour chaque série. */
  async verifyInvoiceChains(): Promise<number> {
    const broken = await sql<{ company_id: string; type: string; series: string; number: string }>`
      SELECT s.company_id, s.type, s.series, v.number
      FROM (SELECT DISTINCT company_id, type, series FROM sales.invoices WHERE status <> 'DRAFT') s,
           LATERAL sales.verify_invoice_chain(s.company_id, s.type, s.series) v`.execute(this.database.ops);
    for (const b of broken.rows) {
      this.logger.error({ msg: 'ALERTE chaîne de factures rompue', ...b });
    }
    return broken.rows.length;
  }

  /**
   * Chaque nuit : prolonge la chaîne d'empreintes du journal d'audit (ordre des id)
   * par un point de contrôle. La dernière empreinte est à copier hors base.
   */
  async checkpointAuditChain(batchSize = 10_000): Promise<string | null> {
    const last = await this.database.ops
      .selectFrom('audit.audit_chain_checkpoints')
      .select(['to_id', 'hash'])
      .orderBy('id', 'desc')
      .executeTakeFirst();
    const fromExclusive = last?.to_id ?? '0';
    // Préfixe contigu de lignes de plus de 5 minutes : une transaction plus ancienne
    // encore en cours (identifiant plus petit) ne peut plus être sautée.
    const fetched = await sql<{ id: string; recent: boolean; line: string }>`
      SELECT id::text, occurred_at > now() - interval '5 minutes' AS recent, concat_ws('|', id, occurred_at, company_id, user_id, action, entity_type, entity_id,
                                 old_values::text, new_values::text, reason, request_id) AS line
      FROM audit.audit_logs WHERE id > ${fromExclusive}::bigint ORDER BY id LIMIT ${batchSize}`.execute(this.database.ops);
    const firstRecent = fetched.rows.findIndex((r) => r.recent);
    const rows = { rows: firstRecent === -1 ? fetched.rows : fetched.rows.slice(0, firstRecent) };
    if (rows.rows.length === 0) return last?.hash ?? null;

    const prev = last?.hash ?? GENESIS;
    let hash = prev;
    for (const r of rows.rows) hash = createHash('sha256').update(`${hash}|${r.line}`).digest('hex');
    await this.database.ops
      .insertInto('audit.audit_chain_checkpoints')
      .values({ from_id: rows.rows[0]!.id, to_id: rows.rows[rows.rows.length - 1]!.id, row_count: rows.rows.length, prev_hash: prev, hash })
      .execute();
    this.logger.log({ msg: 'Point de contrôle de la chaîne d’audit', rows: rows.rows.length, hash });
    return hash;
  }

  /** Chaque minute : retard de l'outbox (alerte au-delà de 60 s). */
  async outboxLag(): Promise<number> {
    const row = await sql<{ lag: number | null }>`
      SELECT extract(epoch FROM now() - min(occurred_at))::int AS lag FROM core.outbox_events WHERE published_at IS NULL`.execute(this.database.ops);
    const lag = row.rows[0]?.lag ?? 0;
    if (lag > 60) this.logger.error({ msg: 'ALERTE retard de l’outbox', lagSeconds: lag });
    return lag;
  }

  private async purgeBatched(statement: ReturnType<typeof sql>): Promise<number> {
    let total = 0;
    for (;;) {
      const result = await statement.execute(this.database.ops);
      const deleted = Number(result.numAffectedRows ?? 0n);
      total += deleted;
      if (deleted < PURGE_BATCH) return total;
    }
  }
}
