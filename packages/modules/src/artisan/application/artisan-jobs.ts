import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Injectable } from '@nestjs/common';
import type { MobileServices } from '@erp/contracts';
import { AppError, type RequestContext, requireUserId } from '@erp/kernel';
import { sql } from 'kysely';
import { notFound, type TxContext, UnitOfWork } from '../../platform';
import { kindOf, numberOf, OWNER_TYPE, storageRoot } from './client-requests';
import { type ReportingRow, reportingColumns, toReporting } from './report-rules';
import { sweepDirectJobs } from './request-deadlines';

type Db = Pick<TxContext, 'db'>['db'];

/** Messages renvoyés par discussion (les plus récents). */
const MESSAGES_PAGE = 200;

/** Client bloqué ou désactivé dans l'ERP : plus de message ni d'action sur ses discussions. */
export async function assertCustomerActive(db: Db, conversationId: string): Promise<void> {
  const c = (await sql<{ status: string }>`
    SELECT c.status FROM artisan.conversations cv
    LEFT JOIN artisan.service_requests r ON r.id = cv.request_id
    JOIN sales.customers c ON c.id = coalesce(r.customer_id, cv.customer_id)
    WHERE cv.id = ${conversationId}::uuid`.execute(db)).rows[0];
  if (c && c.status !== 'ACTIVE') throw new AppError('CUSTOMER_BLOCKED');
}

/** Profil artisan vérifié du compte connecté. */
async function myArtisan(db: Db, userId: string): Promise<{ id: string }> {
  const p = (await sql<{ id: string; status: string }>`SELECT id, status FROM artisan.artisan_profiles WHERE user_id = ${userId}::uuid`.execute(db)).rows[0];
  if (!p) throw new AppError('FORBIDDEN', 'Ce compte n’est pas un compte artisan');
  if (p.status !== 'VERIFIED') throw new AppError('FORBIDDEN', 'Profil artisan pas encore vérifié par BigPod');
  return { id: p.id };
}

/**
 * Espace artisan de l'application : les demandes où un client l'a contacté.
 * Il répond « J'accepte » ou « Je ne peux pas » ; une fois confirmé par le
 * client, il voit l'adresse complète et déclare « Travail terminé ».
 */
@Injectable()
export class ArtisanJobs {
  constructor(private readonly uow: UnitOfWork) {}

  list(ctx: RequestContext): Promise<MobileServices.ArtisanJobSummary[]> {
    return this.uow.run(ctx, {}, async (tx) => {
      const userId = requireUserId(tx.ctx);
      const me = await myArtisan(tx.db, userId);
      const rows = await sql<JobRow>`SELECT ${jobColumns(userId)} ${jobFrom(me.id)} ORDER BY r.created_at DESC, r.id DESC LIMIT 100`.execute(tx.db);
      return rows.rows.map(toJob);
    });
  }

  /** Détail d'une demande ; la première ouverture la marque « vue ». */
  get(ctx: RequestContext, id: string): Promise<MobileServices.ArtisanJobDetail> {
    return this.uow.run(ctx, {}, async (tx) => {
      const userId = requireUserId(tx.ctx);
      const me = await myArtisan(tx.db, userId);
      await sql`UPDATE artisan.request_artisans SET status = 'VIEWED' WHERE request_id = ${id}::uuid AND artisan_id = ${me.id}::uuid AND status = 'INVITED'`.execute(tx.db);
      return this.detail(tx.db, me.id, userId, id);
    });
  }

  /** « J'accepte » : l'artisan est prêt à prendre la demande ; le client le confirme ensuite. */
  accept(ctx: RequestContext, id: string): Promise<MobileServices.ArtisanJobDetail> {
    return this.act(ctx, id, 'L’artisan accepte la demande', async (db, r, artisanId) => {
      if (r.status !== 'OPEN') throw new AppError('INVALID_TRANSITION', 'Le client a déjà confirmé un artisan ou la demande est close', { status: r.status });
      if (r.invitation !== 'INVITED' && r.invitation !== 'VIEWED') throw new AppError('INVALID_TRANSITION', 'Réponse déjà donnée', { status: r.invitation });
      await sql`UPDATE artisan.request_artisans SET status = 'ACCEPTED' WHERE request_id = ${id}::uuid AND artisan_id = ${artisanId}::uuid`.execute(db);
      // Seul artisan demandé (« Choisir un artisan ») : il est retenu d'office, la discussion s'ouvre.
      // Plusieurs artisans invités : c'est au client de choisir, même si les autres ont refusé.
      const others = await sql<{ n: number }>`
        SELECT count(*)::int AS n FROM artisan.request_artisans
        WHERE request_id = ${id}::uuid AND artisan_id <> ${artisanId}::uuid`.execute(db);
      if (others.rows[0]!.n === 0) {
        await sql`UPDATE artisan.request_artisans SET status = 'SELECTED' WHERE request_id = ${id}::uuid AND artisan_id = ${artisanId}::uuid`.execute(db);
        await sql`UPDATE artisan.service_requests SET status = 'ACCEPTED', confirmed_at = now(), artisan_done_at = NULL WHERE id = ${id}::uuid`.execute(db);
      }
    });
  }

  /** « Je ne peux pas » : avant la confirmation du client. */
  decline(ctx: RequestContext, id: string): Promise<MobileServices.ArtisanJobDetail> {
    return this.act(ctx, id, 'Demande refusée par l’artisan', async (db, r, artisanId) => {
      if (r.status !== 'OPEN' || !['INVITED', 'VIEWED', 'ACCEPTED'].includes(r.invitation)) {
        throw new AppError('INVALID_TRANSITION', 'Refus possible seulement avant la confirmation du client', { status: r.invitation });
      }
      await sql`UPDATE artisan.request_artisans SET status = 'DECLINED' WHERE request_id = ${id}::uuid AND artisan_id = ${artisanId}::uuid`.execute(db);
    });
  }

  /** « Travail terminé » : le client confirme ou répond « pas encore » (7 jours sans réponse = terminé). */
  workDone(ctx: RequestContext, id: string): Promise<MobileServices.ArtisanJobDetail> {
    return this.act(ctx, id, 'L’artisan déclare le travail terminé', async (db, r) => {
      if (r.status !== 'ACCEPTED' || r.invitation !== 'SELECTED') throw new AppError('INVALID_TRANSITION', 'Le client ne vous a pas confirmé sur cette demande', { status: r.status });
      await sql`UPDATE artisan.service_requests SET artisan_done_at = coalesce(artisan_done_at, now()) WHERE id = ${id}::uuid`.execute(db);
    });
  }

  /** Photo ou vidéo de la demande, pour l'artisan contacté. */
  async file(ctx: RequestContext, id: string, attachmentId: string): Promise<{ mime: string; content: Buffer }> {
    const a = await this.uow.run(ctx, {}, async (tx) => {
      const me = await myArtisan(tx.db, requireUserId(tx.ctx));
      await this.invited(tx.db, me.id, id);
      const row = (
        await sql<{ mime: string; s3_key: string }>`
          SELECT mime, s3_key FROM core.attachments WHERE id = ${attachmentId}::uuid AND owner_type = ${OWNER_TYPE} AND owner_id = ${id}::uuid`.execute(tx.db)
      ).rows[0];
      if (!row) throw notFound('attachment');
      return row;
    });
    const content = await readFile(join(storageRoot(), a.s3_key)).catch(() => {
      throw new AppError('NOT_FOUND', 'Fichier introuvable sur le serveur', { entity: 'attachment_file' });
    });
    return { mime: a.mime, content };
  }

  private act(
    ctx: RequestContext,
    id: string,
    reason: string,
    apply: (db: Db, r: { status: string; invitation: string }, artisanId: string) => Promise<void>,
  ): Promise<MobileServices.ArtisanJobDetail> {
    return this.uow.run(ctx, { reason }, async (tx) => {
      const userId = requireUserId(tx.ctx);
      const me = await myArtisan(tx.db, userId);
      const r = await this.invited(tx.db, me.id, id, true);
      await apply(tx.db, r, me.id);
      return this.detail(tx.db, me.id, userId, id);
    });
  }

  private async invited(db: Db, artisanId: string, id: string, lock = false) {
    const r = (
      await sql<{ status: string; invitation: string }>`
        SELECT r.status, ra.status AS invitation FROM artisan.service_requests r
        JOIN artisan.request_artisans ra ON ra.request_id = r.id AND ra.artisan_id = ${artisanId}::uuid
        WHERE r.id = ${id}::uuid AND r.handled_by = 'ARTISAN' ${lock ? sql`FOR UPDATE OF r, ra` : sql``}`.execute(db)
    ).rows[0];
    if (!r) throw notFound('service_request');
    return r;
  }

  private async detail(db: Db, artisanId: string, userId: string, id: string): Promise<MobileServices.ArtisanJobDetail> {
    const r = (await sql<JobRow & { address: string | null }>`
      SELECT ${jobColumns(userId)},
             CASE WHEN ra.status = 'SELECTED' AND r.status IN ('ACCEPTED', 'DONE') AND ad.id IS NOT NULL THEN ad.address_line || ', ' || ad.commune END AS address
      ${jobFrom(artisanId)} AND r.id = ${id}::uuid`.execute(db)).rows[0];
    if (!r) throw notFound('service_request');
    const files = await sql<{ id: string; mime: string; size_bytes: string | number; created_at: Date }>`
      SELECT id, mime, size_bytes, created_at FROM core.attachments WHERE owner_type = ${OWNER_TYPE} AND owner_id = ${id}::uuid ORDER BY created_at, id`.execute(db);
    return {
      ...toJob(r),
      address: r.address,
      attachments: files.rows.map((a) => ({ id: a.id, kind: kindOf(a.mime), mime: a.mime, sizeBytes: Number(a.size_bytes), createdAt: new Date(a.created_at).toISOString() })),
    };
  }
}

const jobFrom = (artisanId: string) => sql`
  FROM artisan.request_artisans ra JOIN artisan.service_requests r ON r.id = ra.request_id AND r.handled_by = 'ARTISAN'
  JOIN artisan.specialties s ON s.id = r.specialty_id JOIN sales.customers c ON c.id = r.customer_id
  LEFT JOIN sales.customer_addresses ad ON ad.id = r.address_id
  LEFT JOIN artisan.conversations cv ON cv.request_id = r.id AND cv.artisan_id = ra.artisan_id
  WHERE ra.artisan_id = ${artisanId}::uuid`;

const jobColumns = (userId: string) => sql`
  r.id, s.name_fr AS specialty, r.description, r.status AS request_status, ra.status AS invitation_status,
  coalesce(nullif(trim(coalesce(c.first_name, '') || ' ' || left(coalesce(c.last_name, ''), 1) || CASE WHEN coalesce(c.last_name, '') <> '' THEN '.' ELSE '' END), ''), c.display_name) AS client_name,
  CASE WHEN ad.id IS NULL THEN NULL ELSE ad.commune || ' · ' || lpad(ad.wilaya_code::text, 2, '0') END AS place,
  r.desired_date::text, r.created_at,
  (SELECT count(*)::int FROM core.attachments a WHERE a.owner_type = 'service_request' AND a.owner_id = r.id AND a.mime LIKE 'image/%') AS photos,
  (SELECT count(*)::int FROM core.attachments a WHERE a.owner_type = 'service_request' AND a.owner_id = r.id AND a.mime LIKE 'video/%') AS videos,
  CASE WHEN ra.status = 'SELECTED' THEN r.confirmed_at END AS confirmed_at,
  CASE WHEN ra.status = 'SELECTED' THEN r.artisan_done_at END AS done_declared_at,
  CASE WHEN ra.status = 'SELECTED' THEN r.closed_reason END AS closed_reason,
  cv.id AS conversation_id,
  (SELECT count(*)::int FROM artisan.messages m WHERE m.conversation_id = cv.id AND m.sender_user_id <> ${userId}::uuid AND m.read_at IS NULL) AS unread`;

interface JobRow {
  id: string; specialty: string; description: string; request_status: MobileServices.ArtisanJobSummary['requestStatus'];
  invitation_status: MobileServices.InvitationStatus; client_name: string; place: string | null; desired_date: string | null; created_at: Date;
  photos: number; videos: number; confirmed_at: Date | null; done_declared_at: Date | null; closed_reason: MobileServices.ClosedReason | null;
  conversation_id: string | null; unread: number;
}

const toJob = (r: JobRow): MobileServices.ArtisanJobSummary => ({
  id: r.id,
  number: numberOf(r.id),
  specialty: r.specialty,
  description: r.description,
  requestStatus: r.request_status,
  invitationStatus: r.invitation_status,
  clientName: r.client_name,
  place: r.place,
  desiredDate: r.desired_date,
  photos: r.photos,
  videos: r.videos,
  confirmedAt: r.confirmed_at ? new Date(r.confirmed_at).toISOString() : null,
  doneDeclaredAt: r.done_declared_at ? new Date(r.done_declared_at).toISOString() : null,
  closedReason: r.closed_reason,
  conversationId: r.conversation_id,
  unread: r.unread,
  createdAt: new Date(r.created_at).toISOString(),
});

/**
 * Discussion entre le client et un artisan choisi, une par demande et par
 * artisan. L'application rafraîchit la discussion ouverte toutes les quelques
 * secondes (`after`). Lire marque comme lus les messages de l'autre.
 */
@Injectable()
export class RequestChats {
  constructor(private readonly uow: UnitOfWork) {}

  list(ctx: RequestContext): Promise<MobileServices.ConversationSummary[]> {
    return this.uow.run(ctx, {}, async (tx) => {
      const userId = requireUserId(tx.ctx);
      await sweepDirectJobs(tx.db);
      const rows = await sql<ChatRow>`
        SELECT ${chatColumns(userId)} ${chatFrom(userId)}
        ORDER BY coalesce((SELECT max(m.sent_at) FROM artisan.messages m WHERE m.conversation_id = cv.id), cv.created_at) DESC LIMIT 100`.execute(tx.db);
      return rows.rows.map(toChat);
    });
  }

  messages(ctx: RequestContext, id: string, after?: string): Promise<MobileServices.ConversationMessages> {
    return this.uow.run(ctx, {}, async (tx) => {
      const userId = requireUserId(tx.ctx);
      await sweepDirectJobs(tx.db);
      const c = await this.mine(tx.db, userId, id);
      await sql`UPDATE artisan.messages SET read_at = now() WHERE conversation_id = ${id}::uuid AND sender_user_id <> ${userId}::uuid AND read_at IS NULL`.execute(tx.db);
      const rows = await sql<{ id: string; sender_user_id: string; body: string; sent_at: Date; read_at: Date | null }>`
        SELECT * FROM (
          SELECT id, sender_user_id, body, sent_at, read_at FROM artisan.messages
          WHERE conversation_id = ${id}::uuid ${after ? sql`AND date_trunc('milliseconds', sent_at) > ${after}::timestamptz` : sql``}
          ORDER BY sent_at DESC, id DESC LIMIT ${MESSAGES_PAGE}
        ) m ORDER BY sent_at, id`.execute(tx.db);
      return {
        ...toChat({ ...c, unread: 0 }),
        messages: rows.rows.map((m) => ({
          id: m.id,
          mine: m.sender_user_id === userId,
          body: m.body,
          sentAt: new Date(m.sent_at).toISOString(),
          readAt: m.read_at ? new Date(m.read_at).toISOString() : null,
        })),
      };
    });
  }

  send(ctx: RequestContext, id: string, body: string): Promise<MobileServices.ChatMessage> {
    return this.uow.run(ctx, { reason: 'Message envoyé' }, async (tx) => {
      const userId = requireUserId(tx.ctx);
      const c = await this.mine(tx.db, userId, id);
      if (!c.open) throw new AppError('BUSINESS_RULE_VIOLATED', c.request_id ? 'Discussion fermée : la demande est terminée ou confiée à un autre artisan' : 'Discussion fermée : cet artisan n’est plus disponible');
      // Client bloqué dans l'ERP : plus aucun message, même dans une discussion déjà ouverte.
      if (c.my_role === 'CLIENT') await assertCustomerActive(tx.db, id);
      const m = (await sql<{ id: string; sent_at: Date }>`
        INSERT INTO artisan.messages (conversation_id, sender_user_id, body) VALUES (${id}::uuid, ${userId}::uuid, ${body}) RETURNING id, sent_at`.execute(tx.db)).rows[0]!;
      await sql`UPDATE artisan.conversations SET updated_at = now() WHERE id = ${id}::uuid`.execute(tx.db);
      return { id: m.id, mine: true, body, sentAt: new Date(m.sent_at).toISOString(), readAt: null };
    });
  }

  private async mine(db: Db, userId: string, id: string): Promise<ChatRow> {
    const c = (await sql<ChatRow>`SELECT ${chatColumns(userId)} ${chatFrom(userId)} AND cv.id = ${id}::uuid`.execute(db)).rows[0];
    if (!c) throw notFound('conversation');
    return c;
  }
}

/**
 * Discussions où le compte est le client ou l'artisan : celles d'une demande
 * (request_id) et les discussions directes ouvertes depuis le profil d'un
 * artisan (request_id NULL, customer_id renseigné).
 */
export const chatFrom = (userId: string) => sql`
  FROM artisan.conversations cv LEFT JOIN artisan.service_requests r ON r.id = cv.request_id
  LEFT JOIN artisan.specialties s ON s.id = r.specialty_id
  JOIN sales.customers c ON c.id = coalesce(r.customer_id, cv.customer_id)
  JOIN artisan.artisan_profiles p ON p.id = cv.artisan_id
  LEFT JOIN artisan.request_artisans ra ON ra.request_id = r.id AND ra.artisan_id = p.id
  WHERE (cv.request_id IS NULL OR (ra.request_id IS NOT NULL AND ra.status NOT IN ('INVITED', 'VIEWED')))
    AND (p.user_id = ${userId}::uuid
         OR EXISTS (SELECT 1 FROM sales.customer_users cu WHERE cu.customer_id = c.id AND cu.user_id = ${userId}::uuid AND cu.role IN ('OWNER', 'BUYER')))`;

export const chatColumns = (userId: string) => sql`
  cv.id, r.id AS request_id,
  coalesce(s.name_fr, (SELECT string_agg(sp.name_fr, ', ' ORDER BY sp.name_fr) FROM artisan.artisan_specialties x JOIN artisan.specialties sp ON sp.id = x.specialty_id WHERE x.artisan_id = p.id), 'Artisan') AS specialty,
  CASE WHEN p.user_id = ${userId}::uuid THEN 'ARTISAN' ELSE 'CLIENT' END AS my_role,
  CASE WHEN p.user_id = ${userId}::uuid
       THEN coalesce(nullif(trim(coalesce(c.first_name, '') || ' ' || left(coalesce(c.last_name, ''), 1) || CASE WHEN coalesce(c.last_name, '') <> '' THEN '.' ELSE '' END), ''), c.display_name)
       ELSE p.business_name END AS other_name,
  (SELECT m.body FROM artisan.messages m WHERE m.conversation_id = cv.id ORDER BY m.sent_at DESC, m.id DESC LIMIT 1) AS last_message,
  (SELECT max(m.sent_at) FROM artisan.messages m WHERE m.conversation_id = cv.id) AS last_at,
  (SELECT count(*)::int FROM artisan.messages m WHERE m.conversation_id = cv.id AND m.sender_user_id <> ${userId}::uuid AND m.read_at IS NULL) AS unread,
  CASE WHEN cv.request_id IS NULL THEN p.status = 'VERIFIED'
       ELSE r.handled_by = 'ARTISAN' AND ((r.status = 'OPEN' AND ra.status = 'ACCEPTED') OR (r.status = 'ACCEPTED' AND ra.status = 'SELECTED')) END AS open,
  p.id AS artisan_id,
  coalesce((SELECT json_agg(json_build_object('code', sp.code, 'name', sp.name_fr) ORDER BY sp.name_fr)
            FROM artisan.artisan_specialties x JOIN artisan.specialties sp ON sp.id = x.specialty_id WHERE x.artisan_id = p.id), '[]') AS artisan_trades,
  (SELECT row_to_json(j) FROM (${jobSelect} WHERE jb.conversation_id = cv.id ORDER BY jb.created_at DESC, jb.id DESC LIMIT 1) j) AS job,
  (cv.request_id IS NULL AND EXISTS (SELECT 1 FROM artisan.jobs o WHERE o.customer_id = c.id AND o.artisan_id <> p.id AND o.status IN ('IN_PROGRESS', 'TO_VALIDATE'))) AS client_chose_other,
  (SELECT json_build_object('conversationId', o.conversation_id, 'artisanName', op.business_name, 'status', o.status)
     FROM artisan.jobs o JOIN artisan.artisan_profiles op ON op.id = o.artisan_id
    WHERE o.customer_id = c.id AND o.conversation_id <> cv.id AND o.status IN ('WAITING', 'IN_PROGRESS', 'TO_VALIDATE') LIMIT 1) AS active_elsewhere,
  ${reportingColumns(userId)}`;

/** Un travail confié depuis une discussion directe (alias jb), pour row_to_json. */
export const jobSelect = sql`
  SELECT jb.id, jb.status, sj.name_fr AS specialty, sj.code AS specialty_code, jb.description, jb.reason_code, jb.reason_text,
         jb.created_at, jb.confirmed_at, jb.done_declared_at, jb.closed_at, jb.auto_closed, jb.rating, jb.rating_comment
  FROM artisan.jobs jb JOIN artisan.specialties sj ON sj.id = jb.specialty_id`;

export interface JobJson {
  id: string; status: MobileServices.DirectJobStatus; specialty: string; specialty_code: string; description: string;
  reason_code: string | null; reason_text: string | null; created_at: string; confirmed_at: string | null;
  done_declared_at: string | null; closed_at: string | null; auto_closed: boolean; rating: number | null; rating_comment: string | null;
}

/** L'artisan répond en 48 h ; le client valide en 7 jours (voir request-deadlines). */
export const JOB_ANSWER_HOURS = 48;
export const JOB_VALIDATE_DAYS = 7;
const iso = (d: string | Date | null) => (d ? new Date(d).toISOString() : null);

export const toDirectJob = (j: JobJson): MobileServices.DirectJob => ({
  id: j.id,
  status: j.status,
  specialty: j.specialty,
  specialtyCode: j.specialty_code,
  description: j.description,
  reasonCode: j.reason_code,
  reasonText: j.reason_text,
  createdAt: iso(j.created_at)!,
  answerBefore: new Date(new Date(j.created_at).getTime() + JOB_ANSWER_HOURS * 3600_000).toISOString(),
  confirmedAt: iso(j.confirmed_at),
  doneDeclaredAt: iso(j.done_declared_at),
  validateBefore: j.done_declared_at ? new Date(new Date(j.done_declared_at).getTime() + JOB_VALIDATE_DAYS * 86400_000).toISOString() : null,
  closedAt: iso(j.closed_at),
  autoClosed: j.auto_closed,
  rating: j.rating,
  ratingComment: j.rating_comment,
});

export interface ChatRow {
  id: string; request_id: string | null; specialty: string; my_role: 'CLIENT' | 'ARTISAN'; other_name: string;
  last_message: string | null; last_at: Date | null; unread: number; open: boolean;
  artisan_id: string; artisan_trades: { code: string; name: string }[]; job: JobJson | null; client_chose_other: boolean;
  active_elsewhere: { conversationId: string; artisanName: string; status: string } | null;
}

export type ChatRowWithReporting = ChatRow & ReportingRow;

export const toChat = (c: ChatRow): MobileServices.ConversationSummary => ({
  id: c.id,
  requestId: c.request_id,
  number: c.request_id ? numberOf(c.request_id) : null,
  specialty: c.specialty,
  otherName: c.other_name,
  myRole: c.my_role,
  lastMessage: c.last_message,
  lastAt: c.last_at ? new Date(c.last_at).toISOString() : null,
  unread: c.unread,
  open: c.open,
  artisanId: c.artisan_id,
  artisanTrades: c.artisan_trades,
  job: c.job ? toDirectJob(c.job) : null,
  clientChoseOther: c.my_role === 'ARTISAN' && c.client_chose_other,
  activeJobElsewhere: c.my_role === 'CLIENT' ? c.active_elsewhere : null,
  ...(c.request_id ? {} : { reporting: toReporting(c as ChatRowWithReporting) }),
});

