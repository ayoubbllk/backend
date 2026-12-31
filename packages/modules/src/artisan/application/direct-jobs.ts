import { createHash } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Injectable } from '@nestjs/common';
import { MobileServices } from '@erp/contracts';
import { AppError, newId, type RequestContext, requireUserId } from '@erp/kernel';
import { sql } from 'kysely';
import { notFound, type TxContext, UnitOfWork } from '../../platform';
import { assertCustomerActive, chatColumns, chatFrom, type ChatRow, type JobJson, jobSelect, toChat, toDirectJob } from './artisan-jobs';
import { numberOf, REQUEST_PHOTO_MAX_BYTES, sniff, storageRoot } from './client-requests';
import { reportGate } from './report-rules';
import { sweepDirectJobs } from './request-deadlines';

type Db = Pick<TxContext, 'db'>['db'];
type Status = MobileServices.DirectJobStatus;

export const REPORT_OWNER_TYPE = 'artisan_report';
const MAX_REPORT_PHOTOS = 5;

/** Texte ajouté dans la discussion à chaque étape (historique visible des deux côtés). */
const NOTE: Record<string, string> = {
  choose: '📋 Je vous confie ce travail',
  confirm: '✅ Je confirme le travail',
  decline: '❌ Je ne peux pas prendre ce travail',
  withdraw: '❌ Je me désiste de ce travail',
  'work-done': '🔔 Travail terminé, merci de valider',
  cancel: '↩️ J’annule ce travail',
  done: '✅ C’est fait, travail validé',
  'not-done': '⏳ Pas encore terminé',
};

interface Ctx { userId: string; chat: ChatRow; customerId: string; companyId: string }

/**
 * « Choisir un artisan » : le client discute librement avec les artisans
 * vérifiés (discussion directe, 10 nouveaux artisans par jour au plus) puis, dans
 * une discussion, confie un travail à un seul artisan à la fois.
 *
 * WAITING (48 h) → IN_PROGRESS → TO_VALIDATE (7 jours) → DONE ; l'artisan peut
 * refuser ou se désister, le client annuler ou changer d'artisan, avec un motif.
 */
@Injectable()
export class DirectJobs {
  constructor(private readonly uow: UnitOfWork) {}

  /** « Choisir cet artisan » (client). Un autre travail actif est annulé avec le motif donné. */
  choose(ctx: RequestContext, conversationId: string, body: MobileServices.ChooseArtisanBody): Promise<MobileServices.ConversationSummary> {
    return this.uow.run(ctx, { reason: 'Travail confié à un artisan' }, async (tx) => {
      const c = await this.direct(tx, conversationId, 'CLIENT');
      if (!c.chat.open) throw new AppError('BUSINESS_RULE_VIOLATED', 'Cet artisan n’est plus disponible');
      await assertCustomerActive(tx.db, conversationId);
      const sp = (await sql<{ id: string; name_fr: string }>`
        SELECT s.id, s.name_fr FROM artisan.specialties s JOIN artisan.artisan_specialties x ON x.specialty_id = s.id AND x.artisan_id = ${c.chat.artisan_id}::uuid
        WHERE s.code = ${body.specialtyCode}`.execute(tx.db)).rows[0];
      if (!sp) throw new AppError('VALIDATION_FAILED', 'Choisissez un des métiers de cet artisan');
      const active = (await sql<{ id: string; conversation_id: string; business_name: string; status: Status }>`
        SELECT j.id, j.conversation_id, p.business_name, j.status FROM artisan.jobs j JOIN artisan.artisan_profiles p ON p.id = j.artisan_id
        WHERE j.customer_id = ${c.customerId}::uuid AND j.status IN ('WAITING', 'IN_PROGRESS', 'TO_VALIDATE') FOR UPDATE OF j`.execute(tx.db)).rows[0];
      if (active) {
        if (active.conversation_id === conversationId) throw new AppError('BUSINESS_RULE_VIOLATED', 'Vous avez déjà confié un travail à cet artisan');
        // Travail déclaré terminé : le client le valide (ou dit « pas encore ») avant de changer d'artisan.
        if (active.status === 'TO_VALIDATE') {
          throw new AppError('BUSINESS_RULE_VIOLATED', `${active.business_name} a terminé le travail : validez-le ou dites qu’il n’est pas fini avant de changer d’artisan`, { activeArtisan: active.business_name });
        }
        if (!body.replaceReasonCode) {
          throw new AppError('BUSINESS_RULE_VIOLATED', `Vous avez déjà choisi ${active.business_name}. Donnez un motif pour changer d’artisan`, { activeArtisan: active.business_name });
        }
        await sql`
          UPDATE artisan.jobs SET status = 'CANCELLED_CLIENT', closed_at = now(), reason_code = ${body.replaceReasonCode}, reason_text = ${body.replaceReasonText ?? null}
          WHERE id = ${active.id}::uuid`.execute(tx.db);
        await this.note(tx.db, active.conversation_id, c.userId, `${NOTE.cancel}${reasonSuffix(body.replaceReasonCode, body.replaceReasonText)}`);
      }
      await sql`
        INSERT INTO artisan.jobs (conversation_id, customer_id, artisan_id, specialty_id, description)
        VALUES (${conversationId}::uuid, ${c.customerId}::uuid, ${c.chat.artisan_id}::uuid, ${sp.id}::uuid, ${body.description})`.execute(tx.db);
      await this.note(tx.db, conversationId, c.userId, `${NOTE.choose} (${sp.name_fr}) : ${body.description}`);
      return this.summary(tx.db, c.userId, conversationId);
    });
  }

  /** Étapes du travail : l'artisan (confirm, decline, withdraw, work-done), le client (cancel, done, not-done, rate). */
  act(ctx: RequestContext, conversationId: string, action: MobileServices.JobAction, body: MobileServices.JobActionBody): Promise<MobileServices.ConversationSummary> {
    const artisanSide = ['confirm', 'decline', 'withdraw', 'work-done'].includes(action);
    return this.uow.run(ctx, { reason: `Travail : ${action}` }, async (tx) => {
      const c = await this.direct(tx, conversationId, artisanSide ? 'ARTISAN' : 'CLIENT');
      // Artisan suspendu : il peut encore refuser ou se désister, plus confirmer ni déclarer fini.
      if (artisanSide && !c.chat.open && (action === 'confirm' || action === 'work-done')) {
        throw new AppError('BUSINESS_RULE_VIOLATED', 'Compte artisan suspendu : action impossible');
      }
      // Client bloqué : il peut encore annuler, rien d'autre.
      if (!artisanSide && action !== 'cancel') await assertCustomerActive(tx.db, conversationId);
      const job = (await sql<{ id: string; status: Status; rating: number | null; artisan_id: string }>`
        SELECT id, status, rating, artisan_id FROM artisan.jobs WHERE conversation_id = ${conversationId}::uuid
        ORDER BY created_at DESC, id DESC LIMIT 1 FOR UPDATE`.execute(tx.db)).rows[0];
      if (!job) throw notFound('job');
      const need = (...allowed: Status[]) => {
        if (!allowed.includes(job.status)) throw new AppError('INVALID_TRANSITION', 'Action impossible à cette étape du travail', { status: job.status });
      };
      const set = async (status: Status, extra = sql``) => {
        await sql`UPDATE artisan.jobs SET status = ${status} ${extra} WHERE id = ${job.id}::uuid`.execute(tx.db);
      };
      let note = NOTE[action];
      switch (action) {
        case 'confirm':
          need('WAITING');
          await set('IN_PROGRESS', sql`, confirmed_at = now()`);
          break;
        case 'decline':
        case 'withdraw': {
          need(...(action === 'decline' ? ['WAITING'] : ['IN_PROGRESS', 'TO_VALIDATE']) as Status[]);
          const r = reason(MobileServices.ArtisanJobReason.options, body);
          await set(action === 'decline' ? 'DECLINED' : 'CANCELLED_ARTISAN', sql`, closed_at = now(), reason_code = ${r.code}, reason_text = ${r.text}`);
          note += reasonSuffix(r.code, r.text);
          break;
        }
        case 'work-done':
          need('IN_PROGRESS');
          await set('TO_VALIDATE', sql`, done_declared_at = now()`);
          break;
        case 'cancel': {
          need('WAITING', 'IN_PROGRESS');
          const r = reason(MobileServices.ClientJobReason.options, body);
          await set('CANCELLED_CLIENT', sql`, closed_at = now(), reason_code = ${r.code}, reason_text = ${r.text}`);
          note += reasonSuffix(r.code, r.text);
          break;
        }
        case 'done':
          need('TO_VALIDATE');
          await set('DONE', sql`, closed_at = now()`);
          break;
        case 'not-done':
          need('TO_VALIDATE');
          await set('IN_PROGRESS', sql`, done_declared_at = NULL`);
          break;
        case 'rate':
          need('DONE');
          if (job.rating !== null) throw new AppError('BUSINESS_RULE_VIOLATED', 'Travail déjà noté');
          if (!body.rating) throw new AppError('VALIDATION_FAILED', 'Note de 1 à 5');
          await sql`UPDATE artisan.jobs SET rating = ${body.rating}, rating_comment = ${body.comment || null}, rated_at = now() WHERE id = ${job.id}::uuid`.execute(tx.db);
          await refreshRating(tx.db, job.artisan_id);
          note = undefined;
          break;
      }
      if (note) await this.note(tx.db, conversationId, c.userId, note);
      return this.summary(tx.db, c.userId, conversationId);
    });
  }

  /** « Signaler » (client ou artisan) : un message ou le travail. L'équipe BigPod le voit dans l'ERP. */
  report(ctx: RequestContext, conversationId: string, body: MobileServices.ReportBody): Promise<{ id: string }> {
    return this.uow.run(ctx, { reason: 'Signalement' }, async (tx) => {
      const c = await this.direct(tx, conversationId);
      if (body.messageId) {
        const m = (await sql`SELECT 1 FROM artisan.messages WHERE id = ${body.messageId}::uuid AND conversation_id = ${conversationId}::uuid`.execute(tx.db)).rows[0];
        if (!m) throw notFound('message');
      }
      // Délai, un seul en attente, une seule fois pour la sécurité (report-rules.ts).
      const added = await reportGate(tx.db, conversationId, c.userId, c.chat.my_role, body);
      if (added) return { id: added };
      const r = (await sql<{ id: string }>`
        INSERT INTO artisan.job_reports (conversation_id, job_id, message_id, reporter_user_id, reporter_role, reason_code, reason_text)
        VALUES (${conversationId}::uuid,
                (SELECT id FROM artisan.jobs WHERE conversation_id = ${conversationId}::uuid ORDER BY created_at DESC, id DESC LIMIT 1),
                ${body.messageId ?? null}, ${c.userId}::uuid, ${c.chat.my_role}, ${body.reasonCode}, ${body.text || null})
        RETURNING id`.execute(tx.db)).rows[0]!;
      return { id: r.id };
    });
  }

  /** Photo d'un signalement (JPEG ou PNG, 8 Mo, 5 au plus), par celui qui l'a fait. */
  async reportPhoto(ctx: RequestContext, conversationId: string, reportId: string, mime: string, file: Buffer): Promise<{ id: string }> {
    const real = sniff(file);
    if (!file.length || !real || real !== mime || !real.startsWith('image/')) throw new AppError('VALIDATION_FAILED', 'Photo JPEG ou PNG uniquement');
    if (file.length > REQUEST_PHOTO_MAX_BYTES) throw new AppError('PAYLOAD_TOO_LARGE', 'Photo trop lourde (8 Mo au plus)');
    const id = newId();
    const check = async (tx: TxContext) => {
      const c = await this.direct(tx, conversationId);
      const ok = (await sql`SELECT 1 FROM artisan.job_reports WHERE id = ${reportId}::uuid AND conversation_id = ${conversationId}::uuid AND reporter_user_id = ${c.userId}::uuid`.execute(tx.db)).rows[0];
      if (!ok) throw notFound('report');
      return c;
    };
    const owner = await this.uow.run(ctx, {}, check);
    const key = `artisan-reports/${owner.companyId}/${reportId}/${id}.${real === 'image/png' ? 'png' : 'jpg'}`;
    const path = join(storageRoot(), key);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, file);
    try {
      await this.uow.run(ctx, { reason: 'Photo ajoutée au signalement' }, async (tx) => {
        const c = await check(tx);
        const n = (await sql<{ n: number }>`SELECT count(*)::int AS n FROM core.attachments WHERE owner_type = ${REPORT_OWNER_TYPE} AND owner_id = ${reportId}::uuid`.execute(tx.db)).rows[0]!.n;
        if (n >= MAX_REPORT_PHOTOS) throw new AppError('BUSINESS_RULE_VIOLATED', 'Cinq photos au plus');
        await sql`
          INSERT INTO core.attachments (id, company_id, owner_type, owner_id, s3_key, mime, size_bytes, checksum_sha256, is_private)
          VALUES (${id}::uuid, ${c.companyId}::uuid, ${REPORT_OWNER_TYPE}, ${reportId}::uuid, ${key}, ${real}, ${file.length},
                  ${createHash('sha256').update(file).digest('hex')}, true)`.execute(tx.db);
      });
    } catch (error) {
      await unlink(path).catch(() => undefined);
      throw error;
    }
    return { id };
  }

  // ------------------------------------------------------------------------ ERP

  erpList(ctx: RequestContext, status?: Status): Promise<MobileServices.ErpDirectJob[]> {
    return this.uow.run(ctx, {}, async (tx) => {
      await sweepDirectJobs(tx.db);
      const rows = await sql<JobJson & { customer_name: string; customer_phone: string | null; artisan_id: string; artisan_name: string; artisan_phone: string | null; reports: number }>`
        SELECT j.*, c.display_name AS customer_name, c.phone AS customer_phone, p.id AS artisan_id, p.business_name AS artisan_name,
               pc.phone AS artisan_phone, (SELECT count(*)::int FROM artisan.job_reports r WHERE r.job_id = j.id) AS reports
        FROM (${jobSelect}) j
        JOIN artisan.jobs jj ON jj.id = j.id
        JOIN sales.customers c ON c.id = jj.customer_id AND c.company_id = ${ctx.companyId}::uuid
        JOIN artisan.artisan_profiles p ON p.id = jj.artisan_id JOIN sales.customers pc ON pc.id = p.customer_id
        ${status ? sql`WHERE j.status = ${status}` : sql``}
        ORDER BY j.created_at DESC LIMIT 300`.execute(tx.db);
      return rows.rows.map((r) => ({
        ...toDirectJob(r),
        number: numberOf(r.id).replace('DI-', 'TR-'),
        clientName: r.customer_name,
        clientPhone: r.customer_phone,
        artisanId: r.artisan_id,
        artisanName: r.artisan_name,
        artisanPhone: r.artisan_phone,
        reports: r.reports,
      }));
    });
  }

  erpStats(ctx: RequestContext): Promise<MobileServices.ErpDirectJobStats> {
    return this.uow.run(ctx, {}, async (tx) => {
      await sweepDirectJobs(tx.db);
      const scope = sql`JOIN sales.customers c ON c.id = j.customer_id AND c.company_id = ${ctx.companyId}::uuid`;
      const byStatus = await sql<{ status: Status; count: number }>`
        SELECT j.status, count(*)::int AS count FROM artisan.jobs j ${scope} GROUP BY j.status ORDER BY count DESC`.execute(tx.db);
      const byArtisan = await sql<{ artisan_id: string; artisan_name: string; done: number; cancelled: number; declined: number; reports: number; rating_avg: string | null }>`
        SELECT p.id AS artisan_id, p.business_name AS artisan_name,
               count(*) FILTER (WHERE j.status = 'DONE')::int AS done,
               count(*) FILTER (WHERE j.status IN ('CANCELLED_CLIENT', 'CANCELLED_ARTISAN'))::int AS cancelled,
               count(*) FILTER (WHERE j.status IN ('DECLINED', 'EXPIRED'))::int AS declined,
               (SELECT count(*)::int FROM artisan.job_reports r JOIN artisan.conversations cv ON cv.id = r.conversation_id WHERE cv.artisan_id = p.id) AS reports,
               round(avg(j.rating), 1)::text AS rating_avg
        FROM artisan.jobs j ${scope} JOIN artisan.artisan_profiles p ON p.id = j.artisan_id
        GROUP BY p.id, p.business_name ORDER BY done DESC, p.business_name`.execute(tx.db);
      const reasons = await sql<{ kind: 'CLIENT' | 'ARTISAN' | 'REPORT'; code: string; count: number }>`
        SELECT CASE WHEN j.status = 'CANCELLED_CLIENT' THEN 'CLIENT' ELSE 'ARTISAN' END AS kind, j.reason_code AS code, count(*)::int AS count
        FROM artisan.jobs j ${scope} WHERE j.reason_code IS NOT NULL GROUP BY 1, 2
        UNION ALL
        SELECT 'REPORT', r.reason_code, count(*)::int FROM artisan.job_reports r
        JOIN artisan.conversations cv ON cv.id = r.conversation_id JOIN sales.customers c ON c.id = cv.customer_id AND c.company_id = ${ctx.companyId}::uuid
        GROUP BY 1, 2 ORDER BY 3 DESC`.execute(tx.db);
      return {
        byStatus: byStatus.rows,
        byArtisan: byArtisan.rows.map((r) => ({ artisanId: r.artisan_id, artisanName: r.artisan_name, done: r.done, cancelled: r.cancelled, declined: r.declined, reports: r.reports, ratingAvg: r.rating_avg })),
        reasons: reasons.rows,
      };
    });
  }

  erpReports(ctx: RequestContext): Promise<MobileServices.ErpJobReport[]> {
    return this.uow.read(ctx, async (db) => {
      const rows = await sql<{
        id: string; created_at: Date; reporter_role: 'CLIENT' | 'ARTISAN'; reason_code: string; reason_text: string | null; message: string | null;
        customer_name: string; customer_phone: string | null; artisan_name: string; artisan_phone: string | null; job_id: string | null;
        job_status: Status | null; photo_ids: string[]; handled_at: Date | null;
      }>`
        SELECT r.id, r.created_at, r.reporter_role, r.reason_code, r.reason_text, m.body AS message,
               c.display_name AS customer_name, c.phone AS customer_phone, p.business_name AS artisan_name, pc.phone AS artisan_phone,
               r.job_id, j.status AS job_status, r.handled_at,
               coalesce((SELECT array_agg(a.id ORDER BY a.created_at) FROM core.attachments a WHERE a.owner_type = ${REPORT_OWNER_TYPE} AND a.owner_id = r.id), '{}') AS photo_ids
        FROM artisan.job_reports r
        JOIN artisan.conversations cv ON cv.id = r.conversation_id
        JOIN sales.customers c ON c.id = cv.customer_id AND c.company_id = ${ctx.companyId}::uuid
        JOIN artisan.artisan_profiles p ON p.id = cv.artisan_id JOIN sales.customers pc ON pc.id = p.customer_id
        LEFT JOIN artisan.messages m ON m.id = r.message_id LEFT JOIN artisan.jobs j ON j.id = r.job_id
        ORDER BY (r.handled_at IS NULL) DESC, r.created_at DESC LIMIT 300`.execute(db);
      return rows.rows.map((r) => ({
        id: r.id,
        createdAt: new Date(r.created_at).toISOString(),
        reporterRole: r.reporter_role,
        reasonCode: r.reason_code,
        text: r.reason_text,
        message: r.message,
        clientName: r.customer_name,
        clientPhone: r.customer_phone,
        artisanName: r.artisan_name,
        artisanPhone: r.artisan_phone,
        jobNumber: r.job_id ? numberOf(r.job_id).replace('DI-', 'TR-') : null,
        jobStatus: r.job_status,
        photoIds: r.photo_ids,
        handledAt: r.handled_at ? new Date(r.handled_at).toISOString() : null,
      }));
    });
  }

  /** Signalement traité (après l'appel de l'équipe). */
  erpHandle(ctx: RequestContext, id: string): Promise<{ id: string }> {
    return this.uow.run(ctx, { reason: 'Signalement traité' }, async (tx) => {
      const r = await sql`
        UPDATE artisan.job_reports r SET handled_at = now(), handled_by = ${requireUserId(tx.ctx)}::uuid
        FROM artisan.conversations cv, sales.customers c
        WHERE r.id = ${id}::uuid AND cv.id = r.conversation_id AND c.id = cv.customer_id AND c.company_id = ${ctx.companyId}::uuid AND r.handled_at IS NULL`.execute(tx.db);
      if (!Number(r.numAffectedRows ?? 0n)) throw notFound('report');
      return { id };
    });
  }

  async erpReportPhoto(ctx: RequestContext, id: string, photoId: string): Promise<{ mime: string; content: Buffer }> {
    const a = await this.uow.read(ctx, async (db) => {
      const row = (await sql<{ mime: string; s3_key: string }>`
        SELECT a.mime, a.s3_key FROM core.attachments a
        JOIN artisan.job_reports r ON r.id = a.owner_id JOIN artisan.conversations cv ON cv.id = r.conversation_id
        JOIN sales.customers c ON c.id = cv.customer_id AND c.company_id = ${ctx.companyId}::uuid
        WHERE a.id = ${photoId}::uuid AND a.owner_type = ${REPORT_OWNER_TYPE} AND r.id = ${id}::uuid`.execute(db)).rows[0];
      if (!row) throw notFound('attachment');
      return row;
    });
    const content = await readFile(join(storageRoot(), a.s3_key)).catch(() => {
      throw new AppError('NOT_FOUND', 'Fichier introuvable sur le serveur', { entity: 'attachment_file' });
    });
    return { mime: a.mime, content };
  }

  // ------------------------------------------------------------------------ outils

  /** Discussion directe du compte connecté, avec son rôle attendu. */
  private async direct(tx: TxContext, conversationId: string, role?: 'CLIENT' | 'ARTISAN'): Promise<Ctx> {
    const userId = requireUserId(tx.ctx);
    await sweepDirectJobs(tx.db);
    const chat = (await sql<ChatRow & { customer_id: string; company_id: string }>`
      SELECT ${chatColumns(userId)}, c.id AS customer_id, c.company_id ${chatFrom(userId)} AND cv.id = ${conversationId}::uuid`.execute(tx.db)).rows[0];
    if (!chat) throw notFound('conversation');
    if (chat.request_id) throw new AppError('BUSINESS_RULE_VIOLATED', 'Cette discussion suit une demande d’intervention');
    if (role && chat.my_role !== role) throw new AppError('FORBIDDEN', role === 'CLIENT' ? 'Action réservée au client' : 'Action réservée à l’artisan');
    return { userId, chat, customerId: chat.customer_id, companyId: chat.company_id };
  }

  private async summary(db: Db, userId: string, conversationId: string): Promise<MobileServices.ConversationSummary> {
    const c = (await sql<ChatRow>`SELECT ${chatColumns(userId)} ${chatFrom(userId)} AND cv.id = ${conversationId}::uuid`.execute(db)).rows[0]!;
    return toChat(c);
  }

  private async note(db: Db, conversationId: string, userId: string, body: string): Promise<void> {
    await sql`INSERT INTO artisan.messages (conversation_id, sender_user_id, body) VALUES (${conversationId}::uuid, ${userId}::uuid, ${body.slice(0, 2000)})`.execute(db);
    await sql`UPDATE artisan.conversations SET updated_at = now() WHERE id = ${conversationId}::uuid`.execute(db);
  }
}

/** Motif obligatoire, « OTHER » avec un texte. */
function reason(codes: readonly string[], body: MobileServices.JobActionBody): { code: string; text: string | null } {
  if (!body.reasonCode || !codes.includes(body.reasonCode)) throw new AppError('VALIDATION_FAILED', 'Choisissez un motif');
  if (body.reasonCode === 'OTHER' && !body.reasonText) throw new AppError('VALIDATION_FAILED', 'Précisez le motif');
  return { code: body.reasonCode, text: body.reasonText || null };
}

const REASON_FR: Record<string, string> = {
  NO_ANSWER: 'ne répond pas', TOO_EXPENSIVE: 'prix trop cher', NOT_AVAILABLE_DATE: 'pas disponible à la date', NOT_COMFORTABLE: 'pas à l’aise',
  FOUND_OTHER: 'trouvé un autre artisan', NOT_AVAILABLE: 'pas disponible', TOO_FAR: 'trop loin', OUT_OF_SKILLS: 'hors de mes compétences',
};
const reasonSuffix = (code: string, text?: string | null) => ` — ${code === 'OTHER' ? text ?? '' : REASON_FR[code] ?? code}${code !== 'OTHER' && text ? ` (${text})` : ''}`;

/** Note de l'artisan : travaux notés + avis publiés (devis), comme tg_refresh_rating. */
async function refreshRating(db: Db, artisanId: string): Promise<void> {
  await sql`
    UPDATE artisan.artisan_profiles p SET rating_avg = s.avg, rating_count = s.cnt
    FROM (SELECT coalesce(round(avg(x.rating), 2), 0) AS avg, count(*)::int AS cnt FROM (
            SELECT rating FROM artisan.jobs WHERE artisan_id = ${artisanId}::uuid AND rating IS NOT NULL
            UNION ALL
            SELECT rv.rating FROM artisan.reviews rv JOIN artisan.appointments ap ON ap.id = rv.appointment_id
            JOIN artisan.quotes q ON q.id = ap.quote_id WHERE q.artisan_id = ${artisanId}::uuid AND rv.status = 'PUBLISHED') x) s
    WHERE p.id = ${artisanId}::uuid`.execute(db);
}
