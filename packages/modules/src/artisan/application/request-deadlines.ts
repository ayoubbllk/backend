import { Injectable } from '@nestjs/common';
import type { RequestContext } from '@erp/kernel';
import { sql } from 'kysely';
import { type TxContext, UnitOfWork } from '../../platform';

/** Artisan contacté qui n'a ni répondu (« J'accepte », « Je ne peux pas ») ni écrit. */
export const NO_RESPONSE_HOURS = 48;
/** Après « Travail terminé » de l'artisan, sans réponse du client. */
export const AUTO_DONE_DAYS = 7;
/** Après la confirmation de l'artisan, sans aucune nouvelle. */
export const NO_CONFIRMATION_DAYS = 45;

export interface DeadlineResult {
  noResponse: number;
  autoDone: number;
  noConfirmation: number;
  jobsExpired: number;
  jobsAutoDone: number;
}

/**
 * Travaux confiés depuis une discussion directe : 48 h sans réponse de
 * l'artisan → EXPIRED ; 7 jours sans réponse du client après « Travail
 * terminé » → DONE. Appelé par le worker et au début des appels du chat.
 */
export async function sweepDirectJobs(db: Pick<TxContext, 'db'>['db']): Promise<{ expired: number; autoDone: number }> {
  const expired = await sql`
    UPDATE artisan.jobs SET status = 'EXPIRED', closed_at = now()
    WHERE status = 'WAITING' AND created_at < now() - make_interval(hours => ${NO_RESPONSE_HOURS})`.execute(db);
  const autoDone = await sql`
    UPDATE artisan.jobs SET status = 'DONE', closed_at = now(), auto_closed = true
    WHERE status = 'TO_VALIDATE' AND done_declared_at < now() - make_interval(days => ${AUTO_DONE_DAYS})`.execute(db);
  return { expired: Number(expired.numAffectedRows ?? 0n), autoDone: Number(autoDone.numAffectedRows ?? 0n) };
}

/**
 * Job (worker, chaque heure) : délais du parcours « artisan choisi par le
 * client ». Idempotent (mises à jour conditionnelles) : rejoué ou lancé par deux
 * workers, il ne produit aucun effet en double.
 */
@Injectable()
export class ServiceRequestDeadlines {
  constructor(private readonly uow: UnitOfWork) {}

  run(ctx: RequestContext): Promise<DeadlineResult> {
    return this.uow.run(ctx, { reason: 'Délais des demandes d’intervention' }, async (tx) => {
      // 48 h sans réponse : la place se libère, le client peut contacter un autre artisan.
      const noResponse = await sql`
        UPDATE artisan.request_artisans ra SET status = 'NO_RESPONSE'
        FROM artisan.service_requests r, artisan.artisan_profiles p
        WHERE r.id = ra.request_id AND p.id = ra.artisan_id
          AND r.handled_by = 'ARTISAN' AND r.status = 'OPEN' AND ra.status IN ('INVITED', 'VIEWED')
          AND ra.updated_at < now() - make_interval(hours => ${NO_RESPONSE_HOURS})
          AND NOT EXISTS (
            SELECT 1 FROM artisan.conversations cv JOIN artisan.messages m ON m.conversation_id = cv.id
            WHERE cv.request_id = r.id AND cv.artisan_id = ra.artisan_id AND m.sender_user_id = p.user_id)`.execute(tx.db);
      // 7 jours après « Travail terminé » sans réponse du client.
      const autoDone = await sql`
        UPDATE artisan.service_requests SET status = 'DONE', closed_at = now(), closed_reason = 'AUTO_AFTER_ARTISAN_DONE'
        WHERE handled_by = 'ARTISAN' AND status = 'ACCEPTED' AND artisan_done_at < now() - make_interval(days => ${AUTO_DONE_DAYS})`.execute(tx.db);
      // 45 jours après la confirmation sans aucune nouvelle : clôturée sans confirmation.
      const noConfirmation = await sql`
        UPDATE artisan.service_requests SET status = 'DONE', closed_at = now(), closed_reason = 'NO_CONFIRMATION'
        WHERE handled_by = 'ARTISAN' AND status = 'ACCEPTED' AND confirmed_at < now() - make_interval(days => ${NO_CONFIRMATION_DAYS})`.execute(tx.db);
      const jobs = await sweepDirectJobs(tx.db);
      return {
        jobsExpired: jobs.expired,
        jobsAutoDone: jobs.autoDone,
        noResponse: Number(noResponse.numAffectedRows ?? 0n),
        autoDone: Number(autoDone.numAffectedRows ?? 0n),
        noConfirmation: Number(noConfirmation.numAffectedRows ?? 0n),
      };
    });
  }
}
