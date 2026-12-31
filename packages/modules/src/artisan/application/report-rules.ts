import type { MobileServices } from '@erp/contracts';
import { AppError } from '@erp/kernel';
import { sql } from 'kysely';
import type { TxContext } from '../../platform';

type Db = Pick<TxContext, 'db'>['db'];

/**
 * Règles du bouton « Signaler » d'une discussion directe (client ou artisan).
 *
 * - Sécurité (un message, « Comportement », « Message inapproprié ») : une
 *   seule fois par personne et par discussion.
 * - Travail (« Travail mal fait », « Retard ou absence », « Problème de
 *   paiement », « Autre ») : seulement quand l'artisan a confirmé un travail,
 *   jusqu'à 30 jours après sa fin. Un seul signalement en attente à la fois :
 *   un nouvel envoi ajoute une précision à celui-ci ; une fois traité dans
 *   l'ERP, on peut en refaire un.
 */
export const WORK_REPORT_DAYS = 30;
const SAFETY: readonly string[] = ['BEHAVIOUR', 'INAPPROPRIATE_MESSAGE'];
const CLIENT_ONLY: readonly string[] = ['BAD_WORK'];
const ARTISAN_ONLY: readonly string[] = ['NON_PAYMENT'];

const isSafety = (body: MobileServices.ReportBody) => !!body.messageId || SAFETY.includes(body.reasonCode);

/** Colonnes ajoutées à une discussion (alias cv) pour l'état du bouton. */
export const reportingColumns = (userId: string) => sql`
  (SELECT wj.closed_at FROM artisan.jobs wj WHERE wj.conversation_id = cv.id AND wj.confirmed_at IS NOT NULL
    ORDER BY wj.confirmed_at DESC, wj.id DESC LIMIT 1) AS report_job_closed_at,
  EXISTS (SELECT 1 FROM artisan.jobs wj WHERE wj.conversation_id = cv.id AND wj.confirmed_at IS NOT NULL) AS report_job_confirmed,
  EXISTS (SELECT 1 FROM artisan.job_reports jr WHERE jr.conversation_id = cv.id AND jr.reporter_user_id = ${userId}::uuid
            AND jr.message_id IS NULL AND jr.reason_code <> ALL(${SAFETY}::text[]) AND jr.handled_at IS NULL) AS report_work_pending,
  EXISTS (SELECT 1 FROM artisan.job_reports jr WHERE jr.conversation_id = cv.id AND jr.reporter_user_id = ${userId}::uuid
            AND (jr.message_id IS NOT NULL OR jr.reason_code = ANY(${SAFETY}::text[]))) AS report_safety_done`;

export interface ReportingRow {
  report_job_closed_at?: string | Date | null;
  report_job_confirmed?: boolean;
  report_work_pending?: boolean;
  report_safety_done?: boolean;
}

const until = (closedAt: string | Date | null | undefined) =>
  closedAt ? new Date(new Date(closedAt).getTime() + WORK_REPORT_DAYS * 86400_000) : null;

export const toReporting = (r: ReportingRow): MobileServices.Reporting => {
  const end = until(r.report_job_closed_at);
  const work = r.report_work_pending
    ? 'PENDING'
    : !r.report_job_confirmed
      ? 'NONE'
      : end && end.getTime() < Date.now()
        ? 'CLOSED'
        : 'OPEN';
  return { work, workUntil: end ? end.toISOString() : null, safetyDone: !!r.report_safety_done };
};

/**
 * Vérifie un signalement avant de l'enregistrer. Renvoie l'id du signalement
 * de travail en attente quand l'envoi n'est qu'une précision (déjà ajoutée).
 */
export async function reportGate(
  db: Db,
  conversationId: string,
  userId: string,
  role: 'CLIENT' | 'ARTISAN',
  body: MobileServices.ReportBody,
): Promise<string | null> {
  if (isSafety(body)) {
    const done = await sql`
      SELECT 1 FROM artisan.job_reports WHERE conversation_id = ${conversationId}::uuid AND reporter_user_id = ${userId}::uuid
        AND (message_id IS NOT NULL OR reason_code = ANY(${SAFETY}::text[])) LIMIT 1`.execute(db);
    if (done.rows.length) throw new AppError('CONFLICT', 'Vous avez déjà signalé cette personne : l’équipe BigPod s’en occupe');
    return null;
  }
  if (role === 'ARTISAN' && CLIENT_ONLY.includes(body.reasonCode)) throw new AppError('BUSINESS_RULE_VIOLATED', 'Motif réservé au client');
  if (role === 'CLIENT' && ARTISAN_ONLY.includes(body.reasonCode)) throw new AppError('BUSINESS_RULE_VIOLATED', 'Motif réservé à l’artisan');

  const pending = (await sql<{ id: string; reason_text: string | null }>`
    SELECT id, reason_text FROM artisan.job_reports WHERE conversation_id = ${conversationId}::uuid AND reporter_user_id = ${userId}::uuid
      AND message_id IS NULL AND reason_code <> ALL(${SAFETY}::text[]) AND handled_at IS NULL
    ORDER BY created_at DESC LIMIT 1 FOR UPDATE`.execute(db)).rows[0];
  if (pending) {
    const text = body.text?.trim();
    if (!text) throw new AppError('BUSINESS_RULE_VIOLATED', 'Signalement déjà envoyé : vous pouvez seulement ajouter une précision');
    const joined = (pending.reason_text ? `${pending.reason_text}\n+ ${text}` : text).slice(0, 1000);
    await sql`UPDATE artisan.job_reports SET reason_text = ${joined} WHERE id = ${pending.id}::uuid`.execute(db);
    return pending.id;
  }

  const job = (await sql<{ closed_at: Date | null }>`
    SELECT closed_at FROM artisan.jobs WHERE conversation_id = ${conversationId}::uuid AND confirmed_at IS NOT NULL
    ORDER BY confirmed_at DESC, id DESC LIMIT 1`.execute(db)).rows[0];
  if (!job) throw new AppError('BUSINESS_RULE_VIOLATED', 'Aucun travail confirmé à signaler dans cette discussion');
  const end = until(job.closed_at);
  if (end && end.getTime() < Date.now()) {
    throw new AppError('BUSINESS_RULE_VIOLATED', `Délai dépassé : un travail se signale jusqu’à ${WORK_REPORT_DAYS} jours après sa fin`);
  }
  return null;
}
