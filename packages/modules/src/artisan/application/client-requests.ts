import { createHash } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { Injectable } from '@nestjs/common';
import type { MobileServices } from '@erp/contracts';
import { AppError, newId, type RequestContext, requireUserId } from '@erp/kernel';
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
/** Demandes en cours qu'un client peut avoir en même temps. */
const MAX_OPEN_REQUESTS = 10;
/** Artisans contactés en même temps pour une demande (en attente ou ayant accepté). */
export const MAX_ACTIVE_ARTISANS = 3;
/** « Changer d'artisan » possibles par demande. */
export const MAX_ARTISAN_CHANGES = 2;
/** Artisans encore en lice tant que le client n'en a confirmé aucun. */
export const ACTIVE_INVITATIONS = ['INVITED', 'VIEWED', 'ACCEPTED'];
export const OWNER_TYPE = 'service_request';
const EXTENSION: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'video/mp4': 'mp4' };

/** Même dossier que les justificatifs artisan (disque du serveur, plus tard stockage objet). */
export function storageRoot(): string {
  return resolve(process.env.FILE_STORAGE_DIR ?? join(process.cwd(), 'storage'));
}

/** Vérifie le contenu réel du fichier, pas seulement le Content-Type annoncé. */
export function sniff(buffer: Buffer): string | null {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  // MP4 / ISO BMFF : boîte « ftyp » en tête (octets 4 à 7).
  if (buffer.length >= 12 && buffer.subarray(4, 8).toString('latin1') === 'ftyp') return 'video/mp4';
  return null;
}

export const kindOf = (mime: string): MobileServices.AttachmentKind => (mime.startsWith('video/') ? 'VIDEO' : 'PHOTO');
export const numberOf = (id: string) => `DI-${id.replace(/-/g, '').slice(-6).toUpperCase()}`;

/**
 * Demandes d'intervention du client, depuis l'application (compte obligatoire).
 *
 * BIGPOD : la demande arrive dans l'ERP, l'équipe appelle le client puis la
 * clôture. ARTISAN : le client contacte jusqu'à 3 artisans (une discussion avec
 * chacun), confirme celui qui a accepté, peut en changer deux fois, et clique
 * « C'est fait » à la fin. Aucun prix : ils s'entendent dans la discussion.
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
        SELECT count(*)::int AS n FROM artisan.service_requests WHERE customer_id = ${customer.id}::uuid AND status IN ('OPEN', 'QUOTED', 'ACCEPTED')`.execute(tx.db);
      if (open.rows[0]!.n >= MAX_OPEN_REQUESTS) throw new AppError('BUSINESS_RULE_VIOLATED', 'Trop de demandes en cours : terminez ou annulez-en une');
      const r = await sql<{ id: string }>`
        INSERT INTO artisan.service_requests (customer_id, specialty_id, address_id, description, desired_date, handled_by, contact_phone)
        VALUES (${customer.id}::uuid, ${specialty.id}::uuid, ${body.addressId}::uuid, ${body.description}, ${body.desiredDate ?? null}::date, ${body.handledBy}, ${body.contactPhone})
        RETURNING id`.execute(tx.db);
      const id = r.rows[0]!.id;
      if (body.artisanId) {
        // « Choisir un artisan » : la demande part à cet artisan ; la discussion s'ouvre quand il accepte.
        if (body.handledBy !== 'ARTISAN') throw new AppError('BUSINESS_RULE_VIOLATED', 'Un artisan choisi suppose une demande « artisan »', { field: 'artisanId' });
        const ok = await sql<{ id: string }>`
          SELECT p.id FROM artisan.artisan_profiles p
          JOIN sales.customers pc ON pc.id = p.customer_id AND pc.company_id = (SELECT company_id FROM sales.customers WHERE id = ${customer.id}::uuid)
          WHERE p.id = ${body.artisanId}::uuid AND p.status = 'VERIFIED' AND p.customer_id <> ${customer.id}::uuid`.execute(tx.db);
        if (!ok.rows[0]) throw new AppError('BUSINESS_RULE_VIOLATED', 'Choisissez un artisan vérifié', { field: 'artisanId' });
        await sql`INSERT INTO artisan.request_artisans (request_id, artisan_id) VALUES (${id}::uuid, ${body.artisanId}::uuid)`.execute(tx.db);
        await sql`INSERT INTO artisan.conversations (request_id, artisan_id) VALUES (${id}::uuid, ${body.artisanId}::uuid) ON CONFLICT DO NOTHING`.execute(tx.db);
      }
      return this.detail(tx.db, customer.id, id);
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

  /** Annulation par le client tant que la demande n'est pas terminée. */
  cancel(ctx: RequestContext, id: string): Promise<MobileServices.ClientRequestDetail> {
    return this.change(ctx, id, 'Demande d’intervention annulée par le client', async (db, r) => {
      if (!['OPEN', 'QUOTED', 'ACCEPTED'].includes(r.status)) throw new AppError('INVALID_TRANSITION', 'Demande déjà terminée ou annulée', { status: r.status });
      await sql`UPDATE artisan.quotes SET status = CASE WHEN status = 'ACCEPTED' THEN 'WITHDRAWN' ELSE 'REJECTED' END
                WHERE request_id = ${id}::uuid AND status IN ('SENT', 'ACCEPTED')`.execute(db);
      await sql`UPDATE artisan.service_requests SET status = 'CANCELLED', closed_at = now() WHERE id = ${id}::uuid`.execute(db);
    });
  }

  /**
   * Tous les artisans vérifiés de l'enseigne : le client choisit qui il veut.
   * Ceux du métier demandé d'abord, puis ceux de la wilaya.
   */
  artisanChoices(ctx: RequestContext, id: string): Promise<MobileServices.ArtisanChoice[]> {
    return this.uow.run(ctx, {}, async (tx) => {
      const customer = await this.sales.customerOfUser(tx, requireUserId(tx.ctx));
      const r = await this.owned(tx.db, customer.id, id);
      const rows = await sql<{ id: string; business_name: string; bio: string | null; tier: 'STANDARD' | 'PREMIUM'; rating_avg: string; rating_count: number; covers: boolean; chosen: boolean; does_trade: boolean; trades: string[] }>`
        SELECT p.id, p.business_name, p.bio, p.tier, p.rating_avg::text AS rating_avg, p.rating_count,
               EXISTS (SELECT 1 FROM artisan.artisan_specialties x WHERE x.artisan_id = p.id AND x.specialty_id = ${r.specialty_id}::uuid) AS does_trade,
               coalesce((SELECT array_agg(s.name_fr ORDER BY s.name_fr) FROM artisan.artisan_specialties x JOIN artisan.specialties s ON s.id = x.specialty_id WHERE x.artisan_id = p.id), '{}') AS trades,
               EXISTS (SELECT 1 FROM artisan.service_areas a WHERE a.artisan_id = p.id AND a.wilaya_code = ${r.wilaya_code}) AS covers,
               EXISTS (SELECT 1 FROM artisan.request_artisans ra WHERE ra.request_id = ${id}::uuid AND ra.artisan_id = p.id) AS chosen
        FROM artisan.artisan_profiles p JOIN sales.customers pc ON pc.id = p.customer_id AND pc.company_id = ${r.company_id}::uuid
        WHERE p.status = 'VERIFIED' AND p.customer_id <> ${customer.id}::uuid
        ORDER BY does_trade DESC, covers DESC, (p.tier = 'PREMIUM') DESC, p.rating_avg DESC, p.business_name LIMIT 50`.execute(tx.db);
      return rows.rows.map((a) => ({
        artisanId: a.id,
        businessName: a.business_name,
        bio: a.bio,
        tier: a.tier,
        ratingAvg: Number(a.rating_avg).toFixed(1),
        ratingCount: a.rating_count,
        coversArea: a.covers,
        chosen: a.chosen,
        doesTrade: a.does_trade,
        trades: a.trades,
      }));
    });
  }

  /** Le client contacte des artisans (3 en lice au plus) ; une discussion s'ouvre avec chacun. */
  chooseArtisans(ctx: RequestContext, id: string, artisanIds: string[]): Promise<MobileServices.ClientRequestDetail> {
    return this.change(ctx, id, 'Artisans contactés par le client', async (db, r, customerId) => {
      if (r.handled_by !== 'ARTISAN') throw new AppError('BUSINESS_RULE_VIOLATED', 'Demande confiée à l’équipe BigPod');
      if (r.status !== 'OPEN') throw new AppError('INVALID_TRANSITION', 'Un artisan est déjà confirmé ou la demande est close', { status: r.status });
      const wanted = [...new Set(artisanIds)];
      const ok = await sql<{ id: string }>`
        SELECT p.id FROM artisan.artisan_profiles p JOIN sales.customers pc ON pc.id = p.customer_id AND pc.company_id = ${r.company_id}::uuid
        WHERE p.id = ANY(${wanted}::uuid[]) AND p.status = 'VERIFIED' AND p.customer_id <> ${customerId}::uuid`.execute(db);
      if (ok.rows.length !== wanted.length) throw new AppError('BUSINESS_RULE_VIOLATED', 'Choisissez des artisans vérifiés');
      const existing = await sql<{ artisan_id: string; status: string }>`
        SELECT artisan_id, status FROM artisan.request_artisans WHERE request_id = ${id}::uuid`.execute(db);
      const known = new Map(existing.rows.map((e) => [e.artisan_id, e.status]));
      if (wanted.some((a) => known.has(a) && !ACTIVE_INVITATIONS.includes(known.get(a)!))) {
        throw new AppError('BUSINESS_RULE_VIOLATED', 'Un de ces artisans a déjà été contacté pour cette demande');
      }
      const fresh = wanted.filter((a) => !known.has(a));
      const active = existing.rows.filter((e) => ACTIVE_INVITATIONS.includes(e.status)).length;
      if (active + fresh.length > MAX_ACTIVE_ARTISANS) throw new AppError('BUSINESS_RULE_VIOLATED', `${MAX_ACTIVE_ARTISANS} artisans au plus en même temps`);
      for (const a of fresh) {
        await sql`INSERT INTO artisan.request_artisans (request_id, artisan_id) VALUES (${id}::uuid, ${a}::uuid)`.execute(db);
        await sql`INSERT INTO artisan.conversations (request_id, artisan_id) VALUES (${id}::uuid, ${a}::uuid) ON CONFLICT DO NOTHING`.execute(db);
      }
    });
  }

  /** Le client confirme un artisan qui a accepté : les autres sont écartés, l'artisan voit l'adresse. */
  confirmArtisan(ctx: RequestContext, id: string, artisanId: string): Promise<MobileServices.ClientRequestDetail> {
    return this.change(ctx, id, 'Artisan confirmé par le client', async (db, r) => {
      if (r.handled_by !== 'ARTISAN' || r.status !== 'OPEN') throw new AppError('INVALID_TRANSITION', 'Un artisan est déjà confirmé ou la demande est close', { status: r.status });
      const ra = (await sql<{ status: string }>`
        SELECT status FROM artisan.request_artisans WHERE request_id = ${id}::uuid AND artisan_id = ${artisanId}::uuid`.execute(db)).rows[0];
      if (!ra) throw notFound('request_artisan');
      if (ra.status !== 'ACCEPTED') throw new AppError('BUSINESS_RULE_VIOLATED', 'Cet artisan n’a pas encore accepté la demande');
      await sql`
        UPDATE artisan.request_artisans SET status = CASE WHEN artisan_id = ${artisanId}::uuid THEN 'SELECTED' ELSE 'NOT_SELECTED' END
        WHERE request_id = ${id}::uuid AND status = ANY(${ACTIVE_INVITATIONS}::text[])`.execute(db);
      await sql`UPDATE artisan.service_requests SET status = 'ACCEPTED', confirmed_at = now(), artisan_done_at = NULL WHERE id = ${id}::uuid`.execute(db);
    });
  }

  /** « Changer d'artisan » : le confirmé est libéré, les autres artisans reprennent la discussion. */
  changeArtisan(ctx: RequestContext, id: string): Promise<MobileServices.ClientRequestDetail> {
    return this.change(ctx, id, 'Le client change d’artisan', async (db, r) => {
      if (r.handled_by !== 'ARTISAN' || r.status !== 'ACCEPTED') throw new AppError('INVALID_TRANSITION', 'Aucun artisan confirmé à remplacer', { status: r.status });
      if (r.artisan_changes >= MAX_ARTISAN_CHANGES) throw new AppError('BUSINESS_RULE_VIOLATED', 'Vous avez déjà changé deux fois d’artisan : créez une nouvelle demande');
      await sql`UPDATE artisan.request_artisans SET status = 'RELEASED' WHERE request_id = ${id}::uuid AND status = 'SELECTED'`.execute(db);
      await sql`UPDATE artisan.request_artisans SET status = 'VIEWED' WHERE request_id = ${id}::uuid AND status = 'NOT_SELECTED'`.execute(db);
      await sql`
        UPDATE artisan.service_requests SET status = 'OPEN', confirmed_at = NULL, artisan_done_at = NULL, artisan_changes = artisan_changes + 1
        WHERE id = ${id}::uuid`.execute(db);
    });
  }

  /** « C'est fait » : le client clôture la demande avec son artisan. */
  confirmDone(ctx: RequestContext, id: string): Promise<MobileServices.ClientRequestDetail> {
    return this.change(ctx, id, 'Travail confirmé terminé par le client', async (db, r) => {
      if (r.handled_by !== 'ARTISAN' || r.status !== 'ACCEPTED') throw new AppError('INVALID_TRANSITION', 'Confirmez d’abord un artisan', { status: r.status });
      await sql`UPDATE artisan.service_requests SET status = 'DONE', closed_at = now(), closed_reason = 'CLIENT_CONFIRMED' WHERE id = ${id}::uuid`.execute(db);
    });
  }

  /** « Pas encore » : l'artisan a dit avoir terminé mais le travail n'est pas fini. */
  notDoneYet(ctx: RequestContext, id: string): Promise<MobileServices.ClientRequestDetail> {
    return this.change(ctx, id, 'Le client indique que le travail n’est pas terminé', async (db, r) => {
      if (r.status !== 'ACCEPTED' || !r.artisan_done) throw new AppError('INVALID_TRANSITION', 'L’artisan n’a pas déclaré le travail terminé');
      await sql`UPDATE artisan.service_requests SET artisan_done_at = NULL WHERE id = ${id}::uuid`.execute(db);
    });
  }

  /** Aucun artisan ne convient ou ne répond : la demande passe à l'équipe BigPod (ERP). */
  toBigpod(ctx: RequestContext, id: string): Promise<MobileServices.ClientRequestDetail> {
    return this.change(ctx, id, 'Demande confiée à l’équipe BigPod par le client', async (db, r) => {
      if (r.handled_by !== 'ARTISAN' || r.status !== 'OPEN') throw new AppError('INVALID_TRANSITION', 'Demande déjà confiée à un artisan ou close', { status: r.status });
      await sql`UPDATE artisan.request_artisans SET status = 'NOT_SELECTED' WHERE request_id = ${id}::uuid AND status = ANY(${ACTIVE_INVITATIONS}::text[])`.execute(db);
      await sql`UPDATE artisan.service_requests SET handled_by = 'BIGPOD' WHERE id = ${id}::uuid`.execute(db);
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

  /** Suivi d'une demande pour l'équipe : qui la traite, le client à appeler, les artisans contactés. */
  erpFollowUp(ctx: RequestContext, id: string): Promise<MobileServices.ErpRequestFollowUp> {
    return this.uow.read(ctx, async (db) => {
      await this.erpRequest(db, ctx, id);
      return this.followUp(db, id);
    });
  }

  /** Clôture par l'équipe BigPod : après l'appel au client, ou une demande artisan sans nouvelles. */
  erpClose(ctx: RequestContext, id: string): Promise<MobileServices.ErpRequestFollowUp> {
    return this.uow.run(ctx, { reason: 'Demande clôturée par l’équipe BigPod' }, async (tx) => {
      await this.erpRequest(tx.db, ctx, id);
      const r = (await sql<{ status: string }>`SELECT status FROM artisan.service_requests WHERE id = ${id}::uuid FOR UPDATE`.execute(tx.db)).rows[0]!;
      if (!['OPEN', 'QUOTED', 'ACCEPTED'].includes(r.status)) throw new AppError('INVALID_TRANSITION', 'Demande déjà terminée ou annulée', { status: r.status });
      await sql`UPDATE artisan.request_artisans SET status = 'NOT_SELECTED' WHERE request_id = ${id}::uuid AND status = ANY(${ACTIVE_INVITATIONS}::text[])`.execute(tx.db);
      await sql`UPDATE artisan.service_requests SET status = 'DONE', closed_at = now(), closed_reason = 'ERP_CLOSED' WHERE id = ${id}::uuid`.execute(tx.db);
      return this.followUp(tx.db, id);
    });
  }

  /** Demandes artisan confirmées depuis plus de 30 jours sans clôture : l'équipe appelle le client. */
  erpStale(ctx: RequestContext): Promise<MobileServices.ErpRequestFollowUp[]> {
    return this.uow.read(ctx, async (db) => {
      const ids = await sql<{ id: string }>`
        SELECT r.id FROM artisan.service_requests r JOIN sales.customers c ON c.id = r.customer_id AND c.company_id = ${ctx.companyId}::uuid
        WHERE r.handled_by = 'ARTISAN' AND r.status = 'ACCEPTED' AND r.confirmed_at < now() - make_interval(days => ${STALE_AFTER_DAYS})
        ORDER BY r.confirmed_at LIMIT 100`.execute(db);
      const out: MobileServices.ErpRequestFollowUp[] = [];
      for (const r of ids.rows) out.push(await this.followUp(db, r.id));
      return out;
    });
  }

  /** Demandes « Équipe BigPod » encore ouvertes : le client attend l'appel de l'équipe. */
  erpToCall(ctx: RequestContext): Promise<MobileServices.ErpRequestFollowUp[]> {
    return this.uow.read(ctx, async (db) => {
      const ids = await sql<{ id: string }>`
        SELECT r.id FROM artisan.service_requests r JOIN sales.customers c ON c.id = r.customer_id AND c.company_id = ${ctx.companyId}::uuid
        WHERE r.handled_by = 'BIGPOD' AND r.status IN ('OPEN', 'QUOTED', 'ACCEPTED')
        ORDER BY r.created_at LIMIT 100`.execute(db);
      const out: MobileServices.ErpRequestFollowUp[] = [];
      for (const r of ids.rows) out.push(await this.followUp(db, r.id));
      return out;
    });
  }

  // ---------------------------------------------------------------------- outils

  /** Une action du client sur sa demande (ligne verrouillée), puis la demande à jour. */
  private change(
    ctx: RequestContext,
    id: string,
    reason: string,
    apply: (db: Db, r: Owned, customerId: string) => Promise<void>,
  ): Promise<MobileServices.ClientRequestDetail> {
    return this.uow.run(ctx, { reason }, async (tx) => {
      const customer = await this.sales.customerOfUser(tx, requireUserId(tx.ctx));
      const r = await this.owned(tx.db, customer.id, id, true);
      await apply(tx.db, r, customer.id);
      return this.detail(tx.db, customer.id, id);
    });
  }

  private async owned(db: Db, customerId: string, id: string, lock = false): Promise<Owned> {
    const r = (
      await sql<Owned>`
        SELECT r.status, r.handled_by, r.artisan_changes, r.artisan_done_at IS NOT NULL AS artisan_done, c.company_id, r.specialty_id, ad.wilaya_code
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

  private async invitations(db: Db, id: string) {
    const rows = await sql<{ artisan_id: string; business_name: string; status: MobileServices.InvitationStatus; conversation_id: string | null; unread: number; created_at: Date }>`
      SELECT ra.artisan_id, p.business_name, ra.status, cv.id AS conversation_id, ra.created_at,
             (SELECT count(*)::int FROM artisan.messages m WHERE m.conversation_id = cv.id AND m.sender_user_id = p.user_id AND m.read_at IS NULL) AS unread
      FROM artisan.request_artisans ra JOIN artisan.artisan_profiles p ON p.id = ra.artisan_id
      LEFT JOIN artisan.conversations cv ON cv.request_id = ra.request_id AND cv.artisan_id = ra.artisan_id
      WHERE ra.request_id = ${id}::uuid ORDER BY ra.created_at, p.business_name`.execute(db);
    return rows.rows.map((a) => ({
      artisanId: a.artisan_id,
      businessName: a.business_name,
      status: a.status,
      conversationId: a.conversation_id,
      unread: a.unread,
      chosenAt: new Date(a.created_at).toISOString(),
    }));
  }

  private async detail(db: Db, customerId: string, id: string): Promise<MobileServices.ClientRequestDetail> {
    const r = (await sql<SummaryRow>`SELECT ${columns} ${from} WHERE r.id = ${id}::uuid AND r.customer_id = ${customerId}::uuid`.execute(db)).rows[0];
    if (!r) throw notFound('service_request');
    return { ...toSummary(r), attachments: await this.attachments(db, id), artisans: await this.invitations(db, id) };
  }

  private async followUp(db: Db, id: string): Promise<MobileServices.ErpRequestFollowUp> {
    const r = (
      await sql<SummaryRow & { customer_name: string; customer_phone: string | null; customer_email: string | null }>`
        SELECT ${columns}, c.display_name AS customer_name, coalesce(r.contact_phone, c.phone) AS customer_phone, c.email AS customer_email
        ${from} JOIN sales.customers c ON c.id = r.customer_id WHERE r.id = ${id}::uuid`.execute(db)
    ).rows[0]!;
    const artisans = await this.invitations(db, id);
    return {
      ...toSummary(r),
      customerName: r.customer_name,
      customerPhone: r.customer_phone,
      customerEmail: r.customer_email,
      artisans: artisans.map(({ artisanId, businessName, status, chosenAt }) => ({ artisanId, businessName, status, chosenAt })),
    };
  }
}

/** Au-delà, une demande artisan confirmée sans nouvelles apparaît dans l'ERP. */
export const STALE_AFTER_DAYS = 30;

interface Owned {
  status: string;
  handled_by: MobileServices.HandledBy;
  artisan_changes: number;
  artisan_done: boolean;
  company_id: string;
  specialty_id: string;
  wilaya_code: number | null;
}

const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Africa/Algiers' });

const from = sql`
  FROM artisan.service_requests r JOIN artisan.specialties s ON s.id = r.specialty_id
  LEFT JOIN sales.customer_addresses ad ON ad.id = r.address_id`;

const columns = sql`
  r.id, r.handled_by, s.code AS specialty_code, s.name_fr AS specialty, r.description, r.status, r.desired_date::text, r.created_at,
  CASE WHEN ad.id IS NULL THEN NULL ELSE ad.address_line || ', ' || ad.commune END AS address,
  (SELECT count(*)::int FROM core.attachments a WHERE a.owner_type = 'service_request' AND a.owner_id = r.id AND a.mime LIKE 'image/%') AS photos,
  (SELECT count(*)::int FROM core.attachments a WHERE a.owner_type = 'service_request' AND a.owner_id = r.id AND a.mime LIKE 'video/%') AS videos,
  (SELECT p.business_name FROM artisan.request_artisans ra JOIN artisan.artisan_profiles p ON p.id = ra.artisan_id
    WHERE ra.request_id = r.id AND ra.status = 'SELECTED' LIMIT 1) AS artisan_name,
  r.confirmed_at, r.artisan_done_at, r.closed_at, r.closed_reason, r.artisan_changes,
  (SELECT count(*)::int FROM artisan.conversations cv JOIN artisan.artisan_profiles p ON p.id = cv.artisan_id
    JOIN artisan.messages m ON m.conversation_id = cv.id AND m.sender_user_id = p.user_id AND m.read_at IS NULL
    WHERE cv.request_id = r.id) AS unread`;

interface SummaryRow {
  id: string; handled_by: MobileServices.HandledBy; specialty_code: string; specialty: string; description: string;
  status: MobileServices.ClientRequestSummary['status']; desired_date: string | null; created_at: Date; address: string | null;
  photos: number; videos: number; artisan_name: string | null; confirmed_at: Date | null; artisan_done_at: Date | null;
  closed_at: Date | null; closed_reason: MobileServices.ClosedReason | null; artisan_changes: number; unread: number;
}

const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);

const toSummary = (r: SummaryRow): MobileServices.ClientRequestSummary => ({
  id: r.id,
  number: numberOf(r.id),
  handledBy: r.handled_by,
  specialtyCode: r.specialty_code,
  specialty: r.specialty,
  description: r.description,
  status: r.status,
  desiredDate: r.desired_date,
  address: r.address,
  photos: r.photos,
  videos: r.videos,
  artisanName: r.artisan_name,
  confirmedAt: iso(r.confirmed_at),
  artisanDoneAt: iso(r.artisan_done_at),
  closedAt: iso(r.closed_at),
  closedReason: r.closed_reason,
  changesLeft: Math.max(0, MAX_ARTISAN_CHANGES - r.artisan_changes),
  unread: r.unread,
  createdAt: new Date(r.created_at).toISOString(),
});
