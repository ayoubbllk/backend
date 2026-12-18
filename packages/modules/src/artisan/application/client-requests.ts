import { createHash } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { Injectable } from '@nestjs/common';
import type { MobileServices } from '@erp/contracts';
import { AppError, Money, newId, type RequestContext, requireUserId } from '@erp/kernel';
import { sql } from 'kysely';
import { notFound, type TxContext, UnitOfWork } from '../../platform';
import { SalesApi } from '../../sales';

type Db = Pick<TxContext, 'db'>['db'];

/** Pièces jointes d'une demande : 5 photos (8 Mo chacune) et 1 vidéo MP4 (50 Mo). */
export const REQUEST_PHOTO_MAX_BYTES = 8 * 1024 * 1024;
export const REQUEST_VIDEO_MAX_BYTES = 50 * 1024 * 1024;
export const REQUEST_FILE_MIME_TYPES = ['image/jpeg', 'image/png', 'video/mp4'] as const;
const MAX_PHOTOS = 5;
const MAX_VIDEOS = 1;
/** Demandes en cours (pas encore attribuées) qu'un client peut avoir en même temps. */
const MAX_OPEN_REQUESTS = 10;
/** Artisans à qui un client peut demander un devis pour une même demande. */
const MAX_CHOSEN_ARTISANS = 3;
export const OWNER_TYPE = 'service_request';
const EXTENSION: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'video/mp4': 'mp4' };

/** Même dossier que les justificatifs artisan (disque du serveur, plus tard stockage objet). */
export function storageRoot(): string {
  return resolve(process.env.FILE_STORAGE_DIR ?? join(process.cwd(), 'storage'));
}

/** Vérifie le contenu réel du fichier, pas seulement le Content-Type annoncé. */
function sniff(buffer: Buffer): string | null {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  // MP4 / ISO BMFF : boîte « ftyp » en tête (octets 4 à 7).
  if (buffer.length >= 12 && buffer.subarray(4, 8).toString('latin1') === 'ftyp') return 'video/mp4';
  return null;
}

export const kindOf = (mime: string): MobileServices.AttachmentKind => (mime.startsWith('video/') ? 'VIDEO' : 'PHOTO');
export const numberOf = (id: string) => `DI-${id.replace(/-/g, '').slice(-6).toUpperCase()}`;

/**
 * Demandes d'intervention du client, depuis l'application (compte obligatoire) :
 * création avec le métier, la description, l'adresse et la date souhaitée, puis
 * photos et vidéo. La demande arrive OPEN dans l'ERP (« Demandes de service ») où
 * l'équipe la traite ; le client suit son état et peut l'annuler tant qu'aucun
 * devis n'est accepté.
 */
@Injectable()
export class ClientServiceRequests {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly sales: SalesApi,
  ) {}

  create(ctx: RequestContext, body: MobileServices.ClientRequestBody, idempotencyKey: string): Promise<MobileServices.ClientRequestDetail> {
    return this.uow.run(ctx, { reason: 'Demande d’intervention envoyée depuis l’application', idempotency: { key: idempotencyKey, scope: 'shop.service-request', request: body } }, async (tx) => {
      const customer = await this.sales.customerOfUser(tx, requireUserId(tx.ctx));
      if (customer.status !== 'ACTIVE') throw new AppError('CUSTOMER_BLOCKED');
      await this.sales.deliveryAddress(tx, customer.id, body.addressId);
      if (body.desiredDate && body.desiredDate < today()) throw new AppError('BUSINESS_RULE_VIOLATED', 'La date souhaitée est déjà passée');
      const specialty = (await sql<{ id: string }>`SELECT id FROM artisan.specialties WHERE code = ${body.specialtyCode} AND is_active`.execute(tx.db)).rows[0];
      if (!specialty) throw new AppError('INVALID_REFERENCE', 'Métier inconnu', { field: 'specialtyCode' });
      const open = await sql<{ n: number }>`
        SELECT count(*)::int AS n FROM artisan.service_requests WHERE customer_id = ${customer.id}::uuid AND status IN ('OPEN', 'QUOTED')`.execute(tx.db);
      if (open.rows[0]!.n >= MAX_OPEN_REQUESTS) throw new AppError('BUSINESS_RULE_VIOLATED', 'Trop de demandes en cours : attendez la réponse de l’équipe');
      const r = await sql<{ id: string }>`
        INSERT INTO artisan.service_requests (customer_id, specialty_id, address_id, description, desired_date)
        VALUES (${customer.id}::uuid, ${specialty.id}::uuid, ${body.addressId}::uuid, ${body.description}, ${body.desiredDate ?? null}::date)
        RETURNING id`.execute(tx.db);
      return this.detail(tx.db, customer.id, r.rows[0]!.id);
    });
  }

  mine(ctx: RequestContext): Promise<MobileServices.ClientRequestSummary[]> {
    return this.uow.run(ctx, {}, async (tx) => {
      const customer = await this.sales.customerOfUser(tx, requireUserId(tx.ctx));
      const rows = await sql<SummaryRow>`
        SELECT ${columns} ${from} WHERE r.customer_id = ${customer.id}::uuid ORDER BY r.created_at DESC, r.id DESC LIMIT 100`.execute(tx.db);
      return rows.rows.map(toSummary);
    });
  }

  get(ctx: RequestContext, id: string): Promise<MobileServices.ClientRequestDetail> {
    return this.uow.run(ctx, {}, async (tx) => {
      const customer = await this.sales.customerOfUser(tx, requireUserId(tx.ctx));
      return this.detail(tx.db, customer.id, id);
    });
  }

  /** Annulation par le client tant qu'aucun devis n'est accepté. */
  cancel(ctx: RequestContext, id: string): Promise<MobileServices.ClientRequestDetail> {
    return this.uow.run(ctx, { reason: 'Demande d’intervention annulée par le client' }, async (tx) => {
      const customer = await this.sales.customerOfUser(tx, requireUserId(tx.ctx));
      const r = (await sql<{ status: string }>`
        SELECT status FROM artisan.service_requests WHERE id = ${id}::uuid AND customer_id = ${customer.id}::uuid FOR UPDATE`.execute(tx.db)).rows[0];
      if (!r) throw notFound('service_request');
      if (r.status !== 'OPEN' && r.status !== 'QUOTED') throw new AppError('INVALID_TRANSITION', 'Un devis est déjà accepté : appelez l’équipe pour annuler', { status: r.status });
      await sql`UPDATE artisan.quotes SET status = 'REJECTED' WHERE request_id = ${id}::uuid AND status = 'SENT'`.execute(tx.db);
      await sql`UPDATE artisan.service_requests SET status = 'CANCELLED' WHERE id = ${id}::uuid`.execute(tx.db);
      return this.detail(tx.db, customer.id, id);
    });
  }

  /** Artisans vérifiés du métier, de la même enseigne ; ceux de la wilaya d'abord. */
  artisanChoices(ctx: RequestContext, id: string): Promise<MobileServices.ArtisanChoice[]> {
    return this.uow.run(ctx, {}, async (tx) => {
      const customer = await this.sales.customerOfUser(tx, requireUserId(tx.ctx));
      const r = await this.owned(tx.db, customer.id, id);
      const rows = await sql<{ id: string; business_name: string; bio: string | null; tier: 'STANDARD' | 'PREMIUM'; rating_avg: string; rating_count: number; covers: boolean; chosen: boolean }>`
        SELECT p.id, p.business_name, p.bio, p.tier, p.rating_avg::text AS rating_avg, p.rating_count,
               EXISTS (SELECT 1 FROM artisan.service_areas a WHERE a.artisan_id = p.id AND a.wilaya_code = ${r.wilaya_code}) AS covers,
               EXISTS (SELECT 1 FROM artisan.request_artisans ra WHERE ra.request_id = ${id}::uuid AND ra.artisan_id = p.id) AS chosen
        FROM artisan.artisan_profiles p JOIN sales.customers pc ON pc.id = p.customer_id AND pc.company_id = ${r.company_id}::uuid
        WHERE p.status = 'VERIFIED' AND p.customer_id <> ${customer.id}::uuid
          AND EXISTS (SELECT 1 FROM artisan.artisan_specialties x WHERE x.artisan_id = p.id AND x.specialty_id = ${r.specialty_id}::uuid)
        ORDER BY covers DESC, (p.tier = 'PREMIUM') DESC, p.rating_avg DESC, p.business_name LIMIT 50`.execute(tx.db);
      return rows.rows.map((a) => ({
        artisanId: a.id,
        businessName: a.business_name,
        bio: a.bio,
        tier: a.tier,
        ratingAvg: Number(a.rating_avg).toFixed(1),
        ratingCount: a.rating_count,
        coversArea: a.covers,
        chosen: a.chosen,
      }));
    });
  }

  /** Le client demande un devis à un à trois artisans ; une discussion s'ouvre avec chacun. */
  chooseArtisans(ctx: RequestContext, id: string, artisanIds: string[]): Promise<MobileServices.ClientRequestDetail> {
    return this.uow.run(ctx, { reason: 'Artisans choisis par le client' }, async (tx) => {
      const customer = await this.sales.customerOfUser(tx, requireUserId(tx.ctx));
      const r = await this.owned(tx.db, customer.id, id, true);
      if (r.status !== 'OPEN' && r.status !== 'QUOTED') throw new AppError('INVALID_TRANSITION', 'Demande déjà attribuée ou close', { status: r.status });
      const wanted = [...new Set(artisanIds)];
      const ok = await sql<{ id: string }>`
        SELECT p.id FROM artisan.artisan_profiles p JOIN sales.customers pc ON pc.id = p.customer_id AND pc.company_id = ${r.company_id}::uuid
        WHERE p.id = ANY(${wanted}::uuid[]) AND p.status = 'VERIFIED' AND p.customer_id <> ${customer.id}::uuid
          AND EXISTS (SELECT 1 FROM artisan.artisan_specialties x WHERE x.artisan_id = p.id AND x.specialty_id = ${r.specialty_id}::uuid)`.execute(tx.db);
      if (ok.rows.length !== wanted.length) throw new AppError('BUSINESS_RULE_VIOLATED', 'Choisissez des artisans vérifiés du métier demandé');
      const already = await sql<{ n: number }>`
        SELECT count(*)::int AS n FROM artisan.request_artisans WHERE request_id = ${id}::uuid AND NOT (artisan_id = ANY(${wanted}::uuid[]))`.execute(tx.db);
      if (already.rows[0]!.n + wanted.length > MAX_CHOSEN_ARTISANS) throw new AppError('BUSINESS_RULE_VIOLATED', `${MAX_CHOSEN_ARTISANS} artisans au plus par demande`);
      for (const a of wanted) {
        await sql`INSERT INTO artisan.request_artisans (request_id, artisan_id) VALUES (${id}::uuid, ${a}::uuid) ON CONFLICT DO NOTHING`.execute(tx.db);
        await sql`INSERT INTO artisan.conversations (request_id, artisan_id) VALUES (${id}::uuid, ${a}::uuid) ON CONFLICT DO NOTHING`.execute(tx.db);
      }
      return this.detail(tx.db, customer.id, id);
    });
  }

  /** Le client accepte un devis : les autres sont refusés, l'artisan retenu voit l'adresse complète. */
  acceptQuote(ctx: RequestContext, id: string, quoteId: string): Promise<MobileServices.ClientRequestDetail> {
    return this.uow.run(ctx, { reason: 'Devis accepté par le client dans l’application' }, async (tx) => {
      const customer = await this.sales.customerOfUser(tx, requireUserId(tx.ctx));
      const r = await this.owned(tx.db, customer.id, id, true);
      if (r.status !== 'QUOTED') throw new AppError('INVALID_TRANSITION', 'Aucun devis à accepter', { status: r.status });
      const q = (await sql<{ artisan_id: string; status: string; expired: boolean }>`
        SELECT artisan_id, status, coalesce(valid_until < current_date, false) AS expired
        FROM artisan.quotes WHERE id = ${quoteId}::uuid AND request_id = ${id}::uuid FOR UPDATE`.execute(tx.db)).rows[0];
      if (!q) throw notFound('quote');
      if (q.status !== 'SENT') throw new AppError('INVALID_TRANSITION', 'Ce devis n’est plus valable', { status: q.status });
      if (q.expired) {
        await sql`UPDATE artisan.quotes SET status = 'EXPIRED' WHERE id = ${quoteId}::uuid`.execute(tx.db);
        throw new AppError('BUSINESS_RULE_VIOLATED', 'Devis expiré : demandez-en un nouveau à l’artisan');
      }
      await sql`UPDATE artisan.quotes SET status = 'ACCEPTED' WHERE id = ${quoteId}::uuid`.execute(tx.db);
      await sql`UPDATE artisan.quotes SET status = 'REJECTED' WHERE request_id = ${id}::uuid AND id <> ${quoteId}::uuid AND status = 'SENT'`.execute(tx.db);
      await sql`
        UPDATE artisan.request_artisans SET status = CASE WHEN artisan_id = ${q.artisan_id}::uuid THEN 'SELECTED' ELSE 'NOT_SELECTED' END
        WHERE request_id = ${id}::uuid`.execute(tx.db);
      await sql`UPDATE artisan.service_requests SET status = 'ACCEPTED' WHERE id = ${id}::uuid`.execute(tx.db);
      return this.detail(tx.db, customer.id, id);
    });
  }

  /** Photo ou vidéo ajoutée à une demande encore ouverte. */
  async upload(ctx: RequestContext, id: string, mime: string, file: Buffer): Promise<MobileServices.ClientRequestAttachment> {
    if (!file.length) throw new AppError('VALIDATION_FAILED', 'Fichier vide');
    const real = sniff(file);
    if (!real || real !== mime) throw new AppError('VALIDATION_FAILED', 'Photo (JPEG, PNG) ou vidéo MP4 uniquement');
    const kind = kindOf(real);
    const limit = kind === 'VIDEO' ? REQUEST_VIDEO_MAX_BYTES : REQUEST_PHOTO_MAX_BYTES;
    if (file.length > limit) throw new AppError('PAYLOAD_TOO_LARGE', kind === 'VIDEO' ? 'Vidéo trop lourde (50 Mo au plus)' : 'Photo trop lourde (8 Mo au plus)');

    const attachmentId = newId();
    const owner = await this.uow.run(ctx, {}, async (tx) => {
      const customer = await this.sales.customerOfUser(tx, requireUserId(tx.ctx));
      return this.owned(tx.db, customer.id, id);
    });
    const key = `service-requests/${owner.company_id}/${id}/${attachmentId}.${EXTENSION[real]}`;
    const path = join(storageRoot(), key);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, file);
    try {
      await this.uow.run(ctx, { reason: kind === 'VIDEO' ? 'Vidéo ajoutée à la demande' : 'Photo ajoutée à la demande' }, async (tx) => {
        const customer = await this.sales.customerOfUser(tx, requireUserId(tx.ctx));
        const r = await this.owned(tx.db, customer.id, id, true);
        if (r.status !== 'OPEN' && r.status !== 'QUOTED') throw new AppError('BUSINESS_RULE_VIOLATED', 'Demande déjà attribuée ou close : photos fermées');
        const count = await sql<{ n: number }>`
          SELECT count(*)::int AS n FROM core.attachments
          WHERE owner_type = ${OWNER_TYPE} AND owner_id = ${id}::uuid AND mime ${kind === 'VIDEO' ? sql`LIKE 'video/%'` : sql`LIKE 'image/%'`}`.execute(tx.db);
        if (count.rows[0]!.n >= (kind === 'VIDEO' ? MAX_VIDEOS : MAX_PHOTOS)) {
          throw new AppError('BUSINESS_RULE_VIOLATED', kind === 'VIDEO' ? 'Une vidéo au plus par demande' : 'Cinq photos au plus par demande');
        }
        await sql`
          INSERT INTO core.attachments (id, company_id, owner_type, owner_id, s3_key, mime, size_bytes, checksum_sha256, is_private)
          VALUES (${attachmentId}::uuid, ${r.company_id}::uuid, ${OWNER_TYPE}, ${id}::uuid, ${key}, ${real}, ${file.length},
                  ${createHash('sha256').update(file).digest('hex')}, true)`.execute(tx.db);
      });
    } catch (error) {
      await unlink(path).catch(() => undefined);
      throw error;
    }
    return { id: attachmentId, kind, mime: real, sizeBytes: file.length, createdAt: new Date().toISOString() };
  }

  /** Fichier d'une demande du client connecté. */
  async ownFile(ctx: RequestContext, id: string, attachmentId: string): Promise<{ mime: string; content: Buffer }> {
    const found = await this.uow.run(ctx, {}, async (tx) => {
      const customer = await this.sales.customerOfUser(tx, requireUserId(tx.ctx));
      await this.owned(tx.db, customer.id, id);
      return this.attachment(tx.db, id, attachmentId);
    });
    return this.read(found);
  }

  // ------------------------------------------------------------------------ ERP

  erpAttachments(ctx: RequestContext, id: string): Promise<MobileServices.ClientRequestAttachment[]> {
    return this.uow.read(ctx, async (db) => {
      await this.erpRequest(db, ctx, id);
      return this.attachments(db, id);
    });
  }

  async erpFile(ctx: RequestContext, id: string, attachmentId: string): Promise<{ mime: string; content: Buffer }> {
    const found = await this.uow.read(ctx, async (db) => {
      await this.erpRequest(db, ctx, id);
      return this.attachment(db, id, attachmentId);
    });
    return this.read(found);
  }

  // ---------------------------------------------------------------------- outils

  private async owned(db: Db, customerId: string, id: string, lock = false) {
    const r = (
      await sql<{ status: string; company_id: string; specialty_id: string; wilaya_code: number | null }>`
        SELECT r.status, c.company_id, r.specialty_id, ad.wilaya_code
        FROM artisan.service_requests r JOIN sales.customers c ON c.id = r.customer_id
        LEFT JOIN sales.customer_addresses ad ON ad.id = r.address_id
        WHERE r.id = ${id}::uuid AND r.customer_id = ${customerId}::uuid ${lock ? sql`FOR UPDATE OF r` : sql``}`.execute(db)
    ).rows[0];
    if (!r) throw notFound('service_request');
    return r;
  }

  private async erpRequest(db: Db, ctx: RequestContext, id: string) {
    const r = await sql`
      SELECT 1 FROM artisan.service_requests r JOIN sales.customers c ON c.id = r.customer_id AND c.company_id = ${ctx.companyId}::uuid
      WHERE r.id = ${id}::uuid`.execute(db);
    if (!r.rows.length) throw notFound('service_request');
  }

  private async attachment(db: Db, id: string, attachmentId: string) {
    const a = (
      await sql<{ mime: string; s3_key: string }>`
        SELECT mime, s3_key FROM core.attachments WHERE id = ${attachmentId}::uuid AND owner_type = ${OWNER_TYPE} AND owner_id = ${id}::uuid`.execute(db)
    ).rows[0];
    if (!a) throw notFound('attachment');
    return a;
  }

  private async read(a: { mime: string; s3_key: string }): Promise<{ mime: string; content: Buffer }> {
    const content = await readFile(join(storageRoot(), a.s3_key)).catch(() => {
      throw new AppError('NOT_FOUND', 'Fichier introuvable sur le serveur', { entity: 'attachment_file' });
    });
    return { mime: a.mime, content };
  }

  private async attachments(db: Db, id: string): Promise<MobileServices.ClientRequestAttachment[]> {
    const rows = await sql<{ id: string; mime: string; size_bytes: string | number; created_at: Date }>`
      SELECT id, mime, size_bytes, created_at FROM core.attachments
      WHERE owner_type = ${OWNER_TYPE} AND owner_id = ${id}::uuid ORDER BY created_at, id`.execute(db);
    return rows.rows.map((a) => ({ id: a.id, kind: kindOf(a.mime), mime: a.mime, sizeBytes: Number(a.size_bytes), createdAt: new Date(a.created_at).toISOString() }));
  }

  private async detail(db: Db, customerId: string, id: string): Promise<MobileServices.ClientRequestDetail> {
    const r = (await sql<SummaryRow>`SELECT ${columns} ${from} WHERE r.id = ${id}::uuid AND r.customer_id = ${customerId}::uuid`.execute(db)).rows[0];
    if (!r) throw notFound('service_request');
    const quotes = await sql<{ id: string; artisan_id: string; business_name: string; amount: string; details: { description?: string }; valid_until: string | null; status: string }>`
      SELECT q.id, q.artisan_id, p.business_name, q.amount::text, q.details, q.valid_until::text, q.status
      FROM artisan.quotes q JOIN artisan.artisan_profiles p ON p.id = q.artisan_id WHERE q.request_id = ${id}::uuid ORDER BY q.amount`.execute(db);
    const artisans = await sql<{ artisan_id: string; business_name: string; status: MobileServices.InvitationStatus; conversation_id: string | null; unread: number }>`
      SELECT ra.artisan_id, p.business_name, ra.status, cv.id AS conversation_id,
             (SELECT count(*)::int FROM artisan.messages m WHERE m.conversation_id = cv.id AND m.sender_user_id = p.user_id AND m.read_at IS NULL) AS unread
      FROM artisan.request_artisans ra JOIN artisan.artisan_profiles p ON p.id = ra.artisan_id
      LEFT JOIN artisan.conversations cv ON cv.request_id = ra.request_id AND cv.artisan_id = ra.artisan_id
      WHERE ra.request_id = ${id}::uuid ORDER BY ra.created_at, p.business_name`.execute(db);
    return {
      ...toSummary(r),
      attachments: await this.attachments(db, id),
      quoteList: quotes.rows.map((q) => ({
        id: q.id,
        artisanId: q.artisan_id,
        businessName: q.business_name,
        amount: Money.of(q.amount).toString(),
        description: q.details.description ?? null,
        validUntil: q.valid_until,
        status: q.status,
      })),
      artisans: artisans.rows.map((a) => ({
        artisanId: a.artisan_id,
        businessName: a.business_name,
        status: a.status,
        conversationId: a.conversation_id,
        unread: a.unread,
      })),
    };
  }
}

const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Africa/Algiers' });

const from = sql`
  FROM artisan.service_requests r JOIN artisan.specialties s ON s.id = r.specialty_id
  LEFT JOIN sales.customer_addresses ad ON ad.id = r.address_id`;

const columns = sql`
  r.id, s.code AS specialty_code, s.name_fr AS specialty, r.description, r.status, r.desired_date::text, r.created_at,
  CASE WHEN ad.id IS NULL THEN NULL ELSE ad.address_line || ', ' || ad.commune END AS address,
  (SELECT count(*)::int FROM core.attachments a WHERE a.owner_type = 'service_request' AND a.owner_id = r.id AND a.mime LIKE 'image/%') AS photos,
  (SELECT count(*)::int FROM core.attachments a WHERE a.owner_type = 'service_request' AND a.owner_id = r.id AND a.mime LIKE 'video/%') AS videos,
  (SELECT count(*)::int FROM artisan.quotes q WHERE q.request_id = r.id) AS quotes,
  (SELECT ap.scheduled_at FROM artisan.appointments ap JOIN artisan.quotes q ON q.id = ap.quote_id
    WHERE q.request_id = r.id AND ap.status IN ('SCHEDULED', 'RESCHEDULED', 'DONE') LIMIT 1) AS appointment_at`;

interface SummaryRow {
  id: string; specialty_code: string; specialty: string; description: string; status: MobileServices.ClientRequestSummary['status'];
  desired_date: string | null; created_at: Date; address: string | null; photos: number; videos: number; quotes: number; appointment_at: Date | null;
}

const toSummary = (r: SummaryRow): MobileServices.ClientRequestSummary => ({
  id: r.id,
  number: numberOf(r.id),
  specialtyCode: r.specialty_code,
  specialty: r.specialty,
  description: r.description,
  status: r.status,
  desiredDate: r.desired_date,
  address: r.address,
  photos: r.photos,
  videos: r.videos,
  quotes: r.quotes,
  appointmentAt: r.appointment_at ? new Date(r.appointment_at).toISOString() : null,
  createdAt: new Date(r.created_at).toISOString(),
});
