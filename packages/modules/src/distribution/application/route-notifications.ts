import { Injectable } from '@nestjs/common';
import { type RequestContext, requireUserId } from '@erp/kernel';
import { sql } from 'kysely';
import { UnitOfWork } from '../../platform';
import type { Db } from './route-access';
import { Supervision } from './supervision';

interface Note {
  readonly type: string;
  readonly routeId: string;
  readonly title: string;
  readonly body: string;
  readonly link: string;
  /** Envoyée une fois par clé (ex. : un rappel par jour) au lieu d'une fois par tournée. */
  readonly key?: string;
}

const da = (v: string | number) => `${Math.round(Number(v)).toLocaleString('fr-FR').replace(/\u202f|\u00a0/g, ' ')} DA`;

/**
 * Notifications des tournées pour l'application mobile, créées quand l'app les
 * demande (elle interroge le serveur toutes les quelques secondes) : une seule
 * fois par tournée, par type et par compte.
 *
 * - Distributeur : tournée du jour chargée, clôture validée.
 * - Admin / chef de magasin : tournée démarrée, clôture à valider (mêmes tournées
 *   que le suivi), et nombre d'arrêts en retard.
 */
@Injectable()
export class RouteNotifications {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly supervision: Supervision,
  ) {}

  async sync(ctx: RequestContext): Promise<{ created: number }> {
    const userId = requireUserId(ctx);
    const notes: Note[] = [];
    notes.push(...(await this.uow.read(ctx, (db) => this.forDistributor(db, userId))));
    if (ctx.grants.hasAnywhere('distribution.read')) notes.push(...(await this.forSupervisor(ctx)));
    if (!notes.length) return { created: 0 };
    return this.uow.run(ctx, {}, async (tx) => {
      // L'app, l'écran des notifications et la boucle push du serveur appellent
      // sync en même temps : un verrou par compte évite les doublons.
      await sql`SELECT pg_advisory_xact_lock(hashtext('route-notifications'), hashtext(${userId}))`.execute(tx.db);
      let created = 0;
      for (const n of notes) {
        const r = await sql`
          INSERT INTO notification.notifications (user_id, type, title, body, data)
          SELECT ${userId}::uuid, ${n.type}, ${n.title}, ${n.body},
                 ${JSON.stringify({ routeId: n.routeId, link: n.link, ...(n.key ? { key: n.key } : {}) })}::jsonb
          WHERE NOT EXISTS (SELECT 1 FROM notification.notifications
                            WHERE user_id = ${userId}::uuid AND type = ${n.type}
                              AND data->>'routeId' = ${n.routeId}
                              AND coalesce(data->>'key', '') = ${n.key ?? ''})`.execute(tx.db);
        created += Number(r.numAffectedRows ?? 0);
      }
      return { created };
    });
  }

  private async forDistributor(db: Db, userId: string): Promise<Note[]> {
    const rows = await sql<{ id: string; number: string; status: string; stops: number; gap: string | null; reconciled: boolean }>`
      SELECT r.id, r.number, r.status,
             (SELECT count(*)::int FROM distribution.route_stops s WHERE s.route_id = r.id) AS stops,
             (SELECT rc.cash_declared - rc.cash_expected FROM distribution.reconciliations rc
               WHERE rc.route_id = r.id ORDER BY rc.id DESC LIMIT 1)::text AS gap,
             r.planned_date >= (now() AT TIME ZONE 'Africa/Algiers')::date - 2 AS reconciled
      FROM distribution.routes r
      WHERE r.distributor_id = distribution.distributor_of_user(${userId}::uuid)
        AND r.planned_date >= (now() AT TIME ZONE 'Africa/Algiers')::date - 2
        AND r.status <> 'CANCELLED'`.execute(db);
    const out: Note[] = [];
    for (const r of rows.rows) {
      if (['LOADED', 'IN_PROGRESS'].includes(r.status)) {
        out.push({
          type: 'distribution.route.ready',
          routeId: r.id,
          title: 'Votre tournée est prête',
          body: `${r.number} · camion chargé · ${r.stops} arrêt${r.stops > 1 ? 's' : ''}. Vous pouvez démarrer.`,
          link: '/distributeur/tournee',
        });
      }
      if (r.status === 'RECONCILED' && r.reconciled) {
        const gap = Number(r.gap ?? 0);
        out.push({
          type: 'distribution.closing.validated',
          routeId: r.id,
          title: 'Clôture validée',
          body: `${r.number} validée par votre responsable${gap ? ` · écart ${gap < 0 ? '−' : '+'} ${da(Math.abs(gap))}` : ' · caisse juste'}.`,
          link: '/distributeur/cloture',
        });
      }
    }
    // Tournée d'un jour passé encore en cours : rappel chaque jour jusqu'à la clôture.
    const late = await sql<{ id: string; number: string; day: string; today: string }>`
      SELECT r.id, r.number, to_char(r.planned_date, 'DD/MM/YYYY') AS day,
             (now() AT TIME ZONE 'Africa/Algiers')::date::text AS today
      FROM distribution.routes r
      WHERE r.distributor_id = distribution.distributor_of_user(${userId}::uuid)
        AND r.status = 'IN_PROGRESS'
        AND r.planned_date < (now() AT TIME ZONE 'Africa/Algiers')::date`.execute(db);
    for (const r of late.rows) {
      out.push({
        type: 'distribution.route.unfinished',
        routeId: r.id,
        key: r.today,
        title: 'Tournée pas terminée',
        body: `${r.number} du ${r.day} n'est pas clôturée. Terminez-la et envoyez la clôture pour passer à la tournée d'aujourd'hui.`,
        link: '/distributeur/tournee',
      });
    }
    return out;
  }

  private async forSupervisor(ctx: RequestContext): Promise<Note[]> {
    const out: Note[] = [];
    const today = await this.supervision.followedRoutes(ctx, {});
    for (const r of today.items) {
      if (['IN_PROGRESS', 'SUBMITTED', 'RECONCILED'].includes(r.status)) {
        out.push({
          type: 'distribution.route.started',
          routeId: r.id,
          title: 'Tournée démarrée',
          body: `${r.distributorName ?? 'Le distributeur'} est parti · ${r.number}. Suivez-le sur la carte.`,
          link: `/suivi/tournee?id=${r.id}`,
        });
      }
    }
    const closings = await this.supervision.closings(ctx, { status: 'TO_VALIDATE' });
    for (const c of closings.items) {
      const gap = Number(c.cashDifference);
      out.push({
        type: 'distribution.closing.submitted',
        routeId: c.routeId,
        title: 'Clôture à valider',
        body: `${c.distributorName} · ${c.number} · ${gap ? `écart ${gap < 0 ? '−' : '+'} ${da(Math.abs(gap))}` : 'caisse juste'}.`,
        link: '/entreprise/clotures',
      });
    }
    return out;
  }
}
