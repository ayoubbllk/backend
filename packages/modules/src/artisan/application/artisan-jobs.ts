import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Injectable } from '@nestjs/common';
import type { MobileServices } from '@erp/contracts';
import { AppError, Money, type RequestContext, requireUserId } from '@erp/kernel';
import { sql } from 'kysely';
import { notFound, type TxContext, UnitOfWork } from '../../platform';
import { kindOf, numberOf, OWNER_TYPE, storageRoot } from './client-requests';

type Db = Pick<TxContext, 'db'>['db'];

/** Demandes encore ouvertes aux devis. */
const QUOTABLE = ['OPEN', 'QUOTED'];
/** Messages renvoyés par discussion (les plus récents). */
const MESSAGES_PAGE = 200;

/** Profil artisan vérifié du compte connecté. */
async function myArtisan(db: Db, userId: string): Promise<{ id: string }> {
  const p = (await sql<{ id: string; status: string }>`SELECT id, status FROM artisan.artisan_profiles WHERE user_id = ${userId}::uuid`.execute(db)).rows[0];
  if (!p) throw new AppError('FORBIDDEN', 'Ce compte n’est pas un compte artisan');
  if (p.status !== 'VERIFIED') throw new AppError('FORBIDDEN', 'Profil artisan pas encore vérifié par BigPod');
  return { id: p.id };
}

/**
 * Espace artisan de l'application : les demandes où un client l'a choisi, le
 * devis qu'il envoie lui-même (montant et contenu), et le refus. L'adresse
 * complète n'est montrée qu'une fois son devis accepté.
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

  /** Devis de l'artisan : un seul par demande, tant que le client n'a rien accepté. */
  quote(ctx: RequestContext, id: string, body: MobileServices.ArtisanQuoteBody): Promise<MobileServices.ArtisanJobDetail> {
    return this.uow.run(ctx, { reason: 'Devis envoyé par l’artisan depuis l’application' }, async (tx) => {
      const userId = requireUserId(tx.ctx);
      const me = await myArtisan(tx.db, userId);
      const r = await this.invited(tx.db, me.id, id, true);
      if (!QUOTABLE.includes(r.status)) throw new AppError('INVALID_TRANSITION', 'Demande déjà attribuée ou close', { status: r.status });
      if (r.invitation === 'DECLINED') throw new AppError('INVALID_TRANSITION', 'Vous avez refusé cette demande');
      const existing = await sql`SELECT 1 FROM artisan.quotes WHERE request_id = ${id}::uuid AND artisan_id = ${me.id}::uuid`.execute(tx.db);
      if (existing.rows.length) throw new AppError('CONFLICT', 'Devis déjà envoyé pour cette demande');
      if (body.validUntil && body.validUntil < today()) throw new AppError('BUSINESS_RULE_VIOLATED', 'Date de validité déjà passée');
      const amount = Money.of(body.amount);
      if (amount.isZero()) throw new AppError('VALIDATION_FAILED', 'Montant du devis à saisir');
      await sql`
        INSERT INTO artisan.quotes (request_id, artisan_id, amount, details, valid_until, status)
        VALUES (${id}::uuid, ${me.id}::uuid, ${amount.toString()}::numeric, ${JSON.stringify({ description: body.description })}::jsonb, ${body.validUntil ?? null}::date, 'SENT')`.execute(tx.db);
      await sql`UPDATE artisan.request_artisans SET status = 'QUOTED' WHERE request_id = ${id}::uuid AND artisan_id = ${me.id}::uuid`.execute(tx.db);
      if (r.status === 'OPEN') await sql`UPDATE artisan.service_requests SET status = 'QUOTED' WHERE id = ${id}::uuid`.execute(tx.db);
      return this.detail(tx.db, me.id, userId, id);
    });
  }

  /** L'artisan ne prend pas cette demande (avant d'avoir envoyé un devis). */
  decline(ctx: RequestContext, id: string): Promise<MobileServices.ArtisanJobDetail> {
    return this.uow.run(ctx, { reason: 'Demande refusée par l’artisan' }, async (tx) => {
      const userId = requireUserId(tx.ctx);
      const me = await myArtisan(tx.db, userId);
      const r = await this.invited(tx.db, me.id, id, true);
      if (r.invitation !== 'INVITED' && r.invitation !== 'VIEWED') throw new AppError('INVALID_TRANSITION', 'Refus possible seulement avant l’envoi du devis', { status: r.invitation });
      await sql`UPDATE artisan.request_artisans SET status = 'DECLINED' WHERE request_id = ${id}::uuid AND artisan_id = ${me.id}::uuid`.execute(tx.db);
      return this.detail(tx.db, me.id, userId, id);
    });
  }

  /** Photo ou vidéo de la demande, pour l'artisan choisi. */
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

  private async invited(db: Db, artisanId: string, id: string, lock = false) {
    const r = (
      await sql<{ status: string; invitation: string }>`
        SELECT r.status, ra.status AS invitation FROM artisan.service_requests r
        JOIN artisan.request_artisans ra ON ra.request_id = r.id AND ra.artisan_id = ${artisanId}::uuid
        WHERE r.id = ${id}::uuid ${lock ? sql`FOR UPDATE OF r, ra` : sql``}`.execute(db)
    ).rows[0];
    if (!r) throw notFound('service_request');
    return r;
  }

  private async detail(db: Db, artisanId: string, userId: string, id: string): Promise<MobileServices.ArtisanJobDetail> {
    const r = (await sql<JobRow & { address: string | null }>`
      SELECT ${jobColumns(userId)},
             CASE WHEN ra.status = 'SELECTED' AND ad.id IS NOT NULL THEN ad.address_line || ', ' || ad.commune END AS address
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
  FROM artisan.request_artisans ra JOIN artisan.service_requests r ON r.id = ra.request_id
  JOIN artisan.specialties s ON s.id = r.specialty_id JOIN sales.customers c ON c.id = r.customer_id
  LEFT JOIN sales.customer_addresses ad ON ad.id = r.address_id
  LEFT JOIN artisan.quotes q ON q.request_id = r.id AND q.artisan_id = ra.artisan_id
  LEFT JOIN artisan.conversations cv ON cv.request_id = r.id AND cv.artisan_id = ra.artisan_id
  WHERE ra.artisan_id = ${artisanId}::uuid`;

const jobColumns = (userId: string) => sql`
  r.id, s.name_fr AS specialty, r.description, r.status AS request_status, ra.status AS invitation_status,
  coalesce(nullif(trim(coalesce(c.first_name, '') || ' ' || left(coalesce(c.last_name, ''), 1) || CASE WHEN coalesce(c.last_name, '') <> '' THEN '.' ELSE '' END), ''), c.display_name) AS client_name,
  CASE WHEN ad.id IS NULL THEN NULL ELSE ad.commune || ' · ' || lpad(ad.wilaya_code::text, 2, '0') END AS place,
  r.desired_date::text, r.created_at,
  (SELECT count(*)::int FROM core.attachments a WHERE a.owner_type = 'service_request' AND a.owner_id = r.id AND a.mime LIKE 'image/%') AS photos,
  (SELECT count(*)::int FROM core.attachments a WHERE a.owner_type = 'service_request' AND a.owner_id = r.id AND a.mime LIKE 'video/%') AS videos,
  q.id AS quote_id, q.amount::text AS quote_amount, q.status AS quote_status, cv.id AS conversation_id,
  (SELECT count(*)::int FROM artisan.messages m WHERE m.conversation_id = cv.id AND m.sender_user_id <> ${userId}::uuid AND m.read_at IS NULL) AS unread`;

interface JobRow {
  id: string; specialty: string; description: string; request_status: MobileServices.ArtisanJobSummary['requestStatus'];
  invitation_status: MobileServices.InvitationStatus; client_name: string; place: string | null; desired_date: string | null; created_at: Date;
  photos: number; videos: number; quote_id: string | null; quote_amount: string | null; quote_status: string | null; conversation_id: string | null; unread: number;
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
  myQuote: r.quote_id ? { id: r.quote_id, amount: Money.of(r.quote_amount!).toString(), status: r.quote_status! } : null,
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
      const rows = await sql<ChatRow>`
        SELECT ${chatColumns(userId)} ${chatFrom(userId)}
        ORDER BY coalesce((SELECT max(m.sent_at) FROM artisan.messages m WHERE m.conversation_id = cv.id), cv.created_at) DESC LIMIT 100`.execute(tx.db);
      return rows.rows.map(toChat);
    });
  }

  messages(ctx: RequestContext, id: string, after?: string): Promise<MobileServices.ConversationMessages> {
    return this.uow.run(ctx, {}, async (tx) => {
      const userId = requireUserId(tx.ctx);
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
      if (!c.open) throw new AppError('BUSINESS_RULE_VIOLATED', 'Discussion fermée : la demande est close ou attribuée à un autre artisan');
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

/** Discussions où le compte est le client de la demande ou l'artisan. */
const chatFrom = (userId: string) => sql`
  FROM artisan.conversations cv JOIN artisan.service_requests r ON r.id = cv.request_id
  JOIN artisan.specialties s ON s.id = r.specialty_id JOIN sales.customers c ON c.id = r.customer_id
  JOIN artisan.artisan_profiles p ON p.id = cv.artisan_id
  JOIN artisan.request_artisans ra ON ra.request_id = r.id AND ra.artisan_id = p.id
  WHERE (p.user_id = ${userId}::uuid
         OR EXISTS (SELECT 1 FROM sales.customer_users cu WHERE cu.customer_id = r.customer_id AND cu.user_id = ${userId}::uuid AND cu.role IN ('OWNER', 'BUYER')))`;

const chatColumns = (userId: string) => sql`
  cv.id, r.id AS request_id, s.name_fr AS specialty,
  CASE WHEN p.user_id = ${userId}::uuid THEN 'ARTISAN' ELSE 'CLIENT' END AS my_role,
  CASE WHEN p.user_id = ${userId}::uuid
       THEN coalesce(nullif(trim(coalesce(c.first_name, '') || ' ' || left(coalesce(c.last_name, ''), 1) || CASE WHEN coalesce(c.last_name, '') <> '' THEN '.' ELSE '' END), ''), c.display_name)
       ELSE p.business_name END AS other_name,
  (SELECT m.body FROM artisan.messages m WHERE m.conversation_id = cv.id ORDER BY m.sent_at DESC, m.id DESC LIMIT 1) AS last_message,
  (SELECT max(m.sent_at) FROM artisan.messages m WHERE m.conversation_id = cv.id) AS last_at,
  (SELECT count(*)::int FROM artisan.messages m WHERE m.conversation_id = cv.id AND m.sender_user_id <> ${userId}::uuid AND m.read_at IS NULL) AS unread,
  (r.status IN ('OPEN', 'QUOTED') AND ra.status <> 'DECLINED') OR (r.status IN ('ACCEPTED', 'SCHEDULED') AND ra.status = 'SELECTED') AS open`;

interface ChatRow {
  id: string; request_id: string; specialty: string; my_role: 'CLIENT' | 'ARTISAN'; other_name: string;
  last_message: string | null; last_at: Date | null; unread: number; open: boolean;
}

const toChat = (c: ChatRow): MobileServices.ConversationSummary => ({
  id: c.id,
  requestId: c.request_id,
  number: numberOf(c.request_id),
  specialty: c.specialty,
  otherName: c.other_name,
  myRole: c.my_role,
  lastMessage: c.last_message,
  lastAt: c.last_at ? new Date(c.last_at).toISOString() : null,
  unread: c.unread,
  open: c.open,
});

const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Africa/Algiers' });
