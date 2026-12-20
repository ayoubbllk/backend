import { Injectable } from '@nestjs/common';
import type { Artisan } from '@erp/contracts';
import { AppError, Money, type RequestContext, requireUserId } from '@erp/kernel';
import { sql } from 'kysely';
import { decodeCursor, encodeCursor, likePattern, notFound, type TxContext, UnitOfWork } from '../../platform';
import { SalesApi } from '../../sales';

type Db = Pick<TxContext, 'db'>['db'];
type RequestStatus = Artisan.RequestSummary['status'];

/** Demandes rattachées à la société par la fiche client du demandeur. */
const scoped = (ctx: RequestContext) => sql`JOIN sales.customers c ON c.id = r.customer_id AND c.company_id = ${ctx.companyId}::uuid`;

/**
 * Demandes de service traitées depuis le back-office (centre d'appels) : demande au nom
 * d'un client, artisans vérifiés sollicités, devis reçus, acceptation (un seul devis par
 * demande), rendez-vous, intervention réalisée, avis du client puis modération par une autre
 * personne. Circuit OPEN → QUOTED → ACCEPTED → SCHEDULED → DONE contrôlé par la base.
 */
@Injectable()
export class ServiceRequests {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly sales: SalesApi,
  ) {}

  list(ctx: RequestContext, query: { status?: RequestStatus; specialtyId?: string; q?: string; cursor?: string; limit: number }): Promise<{ items: Artisan.RequestSummary[]; nextCursor: string | null }> {
    return this.uow.read(ctx, async (db) => {
      const after = decodeCursor(query.cursor, 2);
      const rows = await sql<SummaryRow & { k: string }>`
        SELECT ${summaryColumns}, r.created_at::text AS k
        FROM artisan.service_requests r ${scoped(ctx)} JOIN artisan.specialties s ON s.id = r.specialty_id LEFT JOIN sales.customer_addresses ad ON ad.id = r.address_id
        WHERE true
          ${query.status ? sql`AND r.status = ${query.status}` : sql``}
          ${query.specialtyId ? sql`AND r.specialty_id = ${query.specialtyId}::uuid` : sql``}
          ${query.q ? sql`AND (c.display_name ILIKE ${likePattern(query.q)} OR r.description ILIKE ${likePattern(query.q)})` : sql``}
          ${after ? sql`AND (r.created_at, r.id) < (${after[0]}::timestamptz, ${after[1]}::uuid)` : sql``}
        ORDER BY r.created_at DESC, r.id DESC LIMIT ${query.limit + 1}`.execute(db);
      const page = rows.rows.slice(0, query.limit);
      const last = page[page.length - 1];
      return { items: page.map(toSummary), nextCursor: rows.rows.length > query.limit && last ? encodeCursor([last.k, last.id]) : null };
    });
  }

  get(ctx: RequestContext, id: string): Promise<Artisan.RequestDetail> {
    return this.uow.read(ctx, (db) => this.detail(db, ctx, id));
  }

  create(ctx: RequestContext, body: { customerId: string; specialtyId: string; addressId?: string; description: string; desiredDate?: string }): Promise<Artisan.RequestDetail> {
    return this.uow.run(ctx, { reason: 'Demande de service saisie par le back-office' }, async (tx) => {
      const customer = await this.sales.customerForSale(tx, body.customerId);
      if (customer.status !== 'ACTIVE') throw new AppError('BUSINESS_RULE_VIOLATED', 'Client bloqué ou archivé');
      if (body.addressId) await this.sales.deliveryAddress(tx, body.customerId, body.addressId);
      if (body.desiredDate && body.desiredDate < new Date().toISOString().slice(0, 10)) throw new AppError('BUSINESS_RULE_VIOLATED', 'Date souhaitée passée');
      const specialty = await sql`SELECT 1 FROM artisan.specialties WHERE id = ${body.specialtyId}::uuid`.execute(tx.db);
      if (!specialty.rows.length) throw new AppError('INVALID_REFERENCE', undefined, { field: 'specialtyId' });
      const r = await sql<{ id: string }>`
        INSERT INTO artisan.service_requests (customer_id, specialty_id, address_id, description, desired_date)
        VALUES (${body.customerId}::uuid, ${body.specialtyId}::uuid, ${body.addressId ?? null}::uuid, ${body.description}, ${body.desiredDate ?? null}::date) RETURNING id`.execute(tx.db);
      return this.detail(tx.db, ctx, r.rows[0]!.id);
    });
  }

  /** Artisans vérifiés de la spécialité ; ceux qui couvrent la wilaya de l'adresse d'abord. */
  candidates(ctx: RequestContext, id: string) {
    return this.uow.read(ctx, async (db) => {
      const r = await this.load(db, ctx, id);
      const rows = await sql<{ id: string; business_name: string; tier: 'STANDARD' | 'PREMIUM'; rating_avg: string; rating_count: number; covers: boolean; invited: boolean }>`
        SELECT p.id, p.business_name, p.tier, p.rating_avg::text AS rating_avg, p.rating_count,
               EXISTS (SELECT 1 FROM artisan.service_areas a WHERE a.artisan_id = p.id AND a.wilaya_code = ${r.wilaya_code}) AS covers,
               EXISTS (SELECT 1 FROM artisan.request_artisans ra WHERE ra.request_id = ${id}::uuid AND ra.artisan_id = p.id) AS invited
        FROM artisan.artisan_profiles p JOIN sales.customers pc ON pc.id = p.customer_id AND pc.company_id = ${ctx.companyId}::uuid
        WHERE p.status = 'VERIFIED' AND EXISTS (SELECT 1 FROM artisan.artisan_specialties x WHERE x.artisan_id = p.id AND x.specialty_id = ${r.specialty_id}::uuid)
        ORDER BY covers DESC, (p.tier = 'PREMIUM') DESC, p.rating_avg DESC, p.business_name LIMIT 50`.execute(db);
      return rows.rows.map((a) => ({ artisanId: a.id, businessName: a.business_name, tier: a.tier, ratingAvg: Number(a.rating_avg).toFixed(2), ratingCount: a.rating_count, coversArea: a.covers, invited: a.invited }));
    });
  }

  invite(ctx: RequestContext, id: string, artisanIds: string[]): Promise<Artisan.RequestDetail> {
    return this.uow.run(ctx, { reason: 'Artisans sollicités' }, async (tx) => {
      const r = await this.load(tx.db, ctx, id, true);
      if (r.status !== 'OPEN' && r.status !== 'QUOTED') throw new AppError('INVALID_TRANSITION', 'Demande déjà attribuée ou close', { status: r.status });
      const ok = await sql<{ id: string }>`
        SELECT p.id FROM artisan.artisan_profiles p JOIN sales.customers pc ON pc.id = p.customer_id AND pc.company_id = ${ctx.companyId}::uuid
        WHERE p.id = ANY(${artisanIds}::uuid[]) AND p.status = 'VERIFIED'
          AND EXISTS (SELECT 1 FROM artisan.artisan_specialties x WHERE x.artisan_id = p.id AND x.specialty_id = ${r.specialty_id}::uuid)`.execute(tx.db);
      if (ok.rows.length !== new Set(artisanIds).size) throw new AppError('BUSINESS_RULE_VIOLATED', 'Seuls les artisans vérifiés de la spécialité demandée peuvent être sollicités');
      for (const a of new Set(artisanIds)) {
        await sql`INSERT INTO artisan.request_artisans (request_id, artisan_id) VALUES (${id}::uuid, ${a}::uuid) ON CONFLICT DO NOTHING`.execute(tx.db);
      }
      return this.detail(tx.db, ctx, id);
    });
  }

  /** Devis reçu d'un artisan sollicité (saisi par le back-office, au téléphone). */
  recordQuote(ctx: RequestContext, id: string, body: { artisanId: string; amount: string; description: string; validUntil?: string }): Promise<Artisan.RequestDetail> {
    return this.uow.run(ctx, { reason: 'Devis reçu' }, async (tx) => {
      const r = await this.load(tx.db, ctx, id, true);
      if (r.status !== 'OPEN' && r.status !== 'QUOTED') throw new AppError('INVALID_TRANSITION', 'Demande déjà attribuée ou close', { status: r.status });
      const invited = (await sql<{ status: string }>`SELECT status FROM artisan.request_artisans WHERE request_id = ${id}::uuid AND artisan_id = ${body.artisanId}::uuid`.execute(tx.db)).rows[0];
      if (!invited) throw new AppError('BUSINESS_RULE_VIOLATED', 'Artisan non sollicité pour cette demande');
      const existing = await sql`SELECT 1 FROM artisan.quotes WHERE request_id = ${id}::uuid AND artisan_id = ${body.artisanId}::uuid`.execute(tx.db);
      if (existing.rows.length) throw new AppError('CONFLICT', 'Cet artisan a déjà remis un devis pour cette demande');
      if (body.validUntil && body.validUntil < new Date().toISOString().slice(0, 10)) throw new AppError('BUSINESS_RULE_VIOLATED', 'Devis déjà expiré');
      await sql`
        INSERT INTO artisan.quotes (request_id, artisan_id, amount, details, valid_until, status)
        VALUES (${id}::uuid, ${body.artisanId}::uuid, ${Money.of(body.amount).toString()}::numeric, ${JSON.stringify({ description: body.description })}::jsonb, ${body.validUntil ?? null}::date, 'SENT')`.execute(tx.db);
      await sql`UPDATE artisan.request_artisans SET status = 'QUOTED' WHERE request_id = ${id}::uuid AND artisan_id = ${body.artisanId}::uuid`.execute(tx.db);
      if (r.status === 'OPEN') await sql`UPDATE artisan.service_requests SET status = 'QUOTED' WHERE id = ${id}::uuid`.execute(tx.db);
      return this.detail(tx.db, ctx, id);
    });
  }

  /** Acceptation d'un devis au nom du client : les autres devis sont refusés. */
  acceptQuote(ctx: RequestContext, id: string, quoteId: string): Promise<Artisan.RequestDetail> {
    return this.uow.run(ctx, { reason: 'Devis accepté par le client' }, async (tx) => {
      const r = await this.load(tx.db, ctx, id, true);
      if (r.status !== 'QUOTED') throw new AppError('INVALID_TRANSITION', undefined, { status: r.status });
      const q = (await sql<{ artisan_id: string; status: string; expired: boolean }>`
        SELECT artisan_id, status, coalesce(valid_until < current_date, false) AS expired FROM artisan.quotes WHERE id = ${quoteId}::uuid AND request_id = ${id}::uuid FOR UPDATE`.execute(tx.db)).rows[0];
      if (!q) throw notFound('quote');
      if (q.status !== 'SENT') throw new AppError('INVALID_TRANSITION', undefined, { status: q.status });
      if (q.expired) {
        await sql`UPDATE artisan.quotes SET status = 'EXPIRED' WHERE id = ${quoteId}::uuid`.execute(tx.db);
        throw new AppError('BUSINESS_RULE_VIOLATED', 'Devis expiré');
      }
      await sql`UPDATE artisan.quotes SET status = 'ACCEPTED' WHERE id = ${quoteId}::uuid`.execute(tx.db);
      await sql`UPDATE artisan.quotes SET status = 'REJECTED' WHERE request_id = ${id}::uuid AND id <> ${quoteId}::uuid AND status = 'SENT'`.execute(tx.db);
      await sql`
        UPDATE artisan.request_artisans SET status = CASE WHEN artisan_id = ${q.artisan_id}::uuid THEN 'SELECTED' ELSE 'NOT_SELECTED' END
        WHERE request_id = ${id}::uuid`.execute(tx.db);
      await sql`UPDATE artisan.service_requests SET status = 'ACCEPTED' WHERE id = ${id}::uuid`.execute(tx.db);
      return this.detail(tx.db, ctx, id);
    });
  }

  /** Rendez-vous : création après acceptation, ou report (y compris après une absence). */
  schedule(ctx: RequestContext, id: string, scheduledAt: string): Promise<Artisan.RequestDetail> {
    return this.uow.run(ctx, { reason: 'Rendez-vous fixé' }, async (tx) => {
      const r = await this.load(tx.db, ctx, id, true);
      if (Date.parse(scheduledAt) <= Date.now()) throw new AppError('BUSINESS_RULE_VIOLATED', 'Rendez-vous dans le passé');
      if (r.status === 'ACCEPTED') {
        const quote = (await sql<{ id: string }>`SELECT id FROM artisan.quotes WHERE request_id = ${id}::uuid AND status = 'ACCEPTED'`.execute(tx.db)).rows[0]!;
        await sql`INSERT INTO artisan.appointments (quote_id, scheduled_at) VALUES (${quote.id}::uuid, ${scheduledAt}::timestamptz)`.execute(tx.db);
        await sql`UPDATE artisan.service_requests SET status = 'SCHEDULED' WHERE id = ${id}::uuid`.execute(tx.db);
      } else if (r.status === 'SCHEDULED') {
        const moved = await sql`
          UPDATE artisan.appointments ap SET scheduled_at = ${scheduledAt}::timestamptz, status = 'RESCHEDULED'
          FROM artisan.quotes q WHERE q.id = ap.quote_id AND q.request_id = ${id}::uuid AND ap.status IN ('SCHEDULED', 'RESCHEDULED', 'NO_SHOW')`.execute(tx.db);
        if (!moved.numAffectedRows) throw new AppError('INVALID_TRANSITION', 'Rendez-vous déjà clos');
      } else {
        throw new AppError('INVALID_TRANSITION', 'Accepter un devis avant de fixer le rendez-vous', { status: r.status });
      }
      return this.detail(tx.db, ctx, id);
    });
  }

  /** Intervention réalisée (le jour venu) ou artisan absent. */
  outcome(ctx: RequestContext, id: string, outcome: 'done' | 'no-show'): Promise<Artisan.RequestDetail> {
    return this.uow.run(ctx, { reason: outcome === 'done' ? 'Intervention réalisée' : 'Artisan absent au rendez-vous' }, async (tx) => {
      const r = await this.load(tx.db, ctx, id, true);
      if (r.status !== 'SCHEDULED') throw new AppError('INVALID_TRANSITION', undefined, { status: r.status });
      const ap = (
        await sql<{ id: string; status: string; due: boolean }>`
          SELECT ap.id, ap.status, (ap.scheduled_at AT TIME ZONE 'Africa/Algiers')::date <= (now() AT TIME ZONE 'Africa/Algiers')::date AS due
          FROM artisan.appointments ap JOIN artisan.quotes q ON q.id = ap.quote_id WHERE q.request_id = ${id}::uuid FOR UPDATE OF ap`.execute(tx.db)
      ).rows[0]!;
      if (ap.status !== 'SCHEDULED' && ap.status !== 'RESCHEDULED') throw new AppError('INVALID_TRANSITION', 'Rendez-vous à reporter d’abord', { status: ap.status });
      if (!ap.due) throw new AppError('BUSINESS_RULE_VIOLATED', 'Le rendez-vous n’a pas encore eu lieu');
      await sql`UPDATE artisan.appointments SET status = ${outcome === 'done' ? 'DONE' : 'NO_SHOW'} WHERE id = ${ap.id}::uuid`.execute(tx.db);
      if (outcome === 'done') await sql`UPDATE artisan.service_requests SET status = 'DONE' WHERE id = ${id}::uuid`.execute(tx.db);
      return this.detail(tx.db, ctx, id);
    });
  }

  cancel(ctx: RequestContext, id: string, reason: string): Promise<Artisan.RequestDetail> {
    return this.uow.run(ctx, { reason }, async (tx) => {
      const r = await this.load(tx.db, ctx, id, true);
      if (r.status === 'DONE' || r.status === 'CANCELLED') throw new AppError('INVALID_TRANSITION', undefined, { status: r.status });
      await sql`
        UPDATE artisan.appointments ap SET status = 'CANCELLED' FROM artisan.quotes q
        WHERE q.id = ap.quote_id AND q.request_id = ${id}::uuid AND ap.status IN ('SCHEDULED', 'RESCHEDULED', 'NO_SHOW')`.execute(tx.db);
      await sql`UPDATE artisan.quotes SET status = CASE WHEN status = 'ACCEPTED' THEN 'WITHDRAWN' ELSE 'REJECTED' END WHERE request_id = ${id}::uuid AND status IN ('SENT', 'ACCEPTED')`.execute(tx.db);
      await sql`UPDATE artisan.service_requests SET status = 'CANCELLED' WHERE id = ${id}::uuid`.execute(tx.db);
      return this.detail(tx.db, ctx, id);
    });
  }

  /** Avis du client sur une intervention réalisée (recueilli par le back-office), à modérer. */
  review(ctx: RequestContext, id: string, body: { rating: number; comment?: string }): Promise<Artisan.RequestDetail> {
    return this.uow.run(ctx, { reason: 'Avis du client recueilli' }, async (tx) => {
      const r = await this.load(tx.db, ctx, id, true);
      if (r.status !== 'DONE') throw new AppError('BUSINESS_RULE_VIOLATED', 'Avis possible une fois l’intervention réalisée');
      const ap = (await sql<{ id: string }>`SELECT ap.id FROM artisan.appointments ap JOIN artisan.quotes q ON q.id = ap.quote_id WHERE q.request_id = ${id}::uuid AND ap.status = 'DONE'`.execute(tx.db)).rows[0];
      if (!ap) throw new AppError('BUSINESS_RULE_VIOLATED', 'Aucune intervention réalisée');
      const dup = await sql`SELECT 1 FROM artisan.reviews WHERE appointment_id = ${ap.id}::uuid`.execute(tx.db);
      if (dup.rows.length) throw new AppError('CONFLICT', 'Un avis existe déjà pour cette intervention');
      await sql`INSERT INTO artisan.reviews (appointment_id, rating, comment) VALUES (${ap.id}::uuid, ${body.rating}, ${body.comment ?? null})`.execute(tx.db);
      return this.detail(tx.db, ctx, id);
    });
  }

  reviews(ctx: RequestContext, query: { status?: 'PENDING' | 'PUBLISHED' | 'REJECTED'; cursor?: string; limit: number }): Promise<{ items: Artisan.ReviewRow[]; nextCursor: string | null }> {
    return this.uow.read(ctx, async (db) => {
      const after = decodeCursor(query.cursor, 2);
      const rows = await sql<ReviewDbRow & { k: string }>`
        SELECT ${reviewColumns}, rv.created_at::text AS k ${reviewFrom(ctx)}
        WHERE true ${query.status ? sql`AND rv.status = ${query.status}` : sql``}
          ${after ? sql`AND (rv.created_at, rv.id) < (${after[0]}::timestamptz, ${after[1]}::uuid)` : sql``}
        ORDER BY rv.created_at DESC, rv.id DESC LIMIT ${query.limit + 1}`.execute(db);
      const page = rows.rows.slice(0, query.limit);
      const last = page[page.length - 1];
      return { items: page.map(toReview), nextCursor: rows.rows.length > query.limit && last ? encodeCursor([last.k, last.id]) : null };
    });
  }

  /** Modération : publication (la note de l'artisan est recalculée par la base) ou refus. */
  moderate(ctx: RequestContext, id: string, action: 'publish' | 'reject', reason: string): Promise<Artisan.ReviewRow> {
    const userId = requireUserId(ctx);
    return this.uow.run(ctx, { reason }, async (tx) => {
      const rv = (await sql<ReviewDbRow>`SELECT ${reviewColumns} ${reviewFrom(ctx)} WHERE rv.id = ${id}::uuid FOR UPDATE OF rv`.execute(tx.db)).rows[0];
      if (!rv) throw notFound('review');
      if (rv.status !== 'PENDING') throw new AppError('INVALID_TRANSITION', undefined, { status: rv.status });
      if (rv.created_by === userId) throw new AppError('SEGREGATION_OF_DUTIES');
      await sql`UPDATE artisan.reviews SET status = ${action === 'publish' ? 'PUBLISHED' : 'REJECTED'} WHERE id = ${id}::uuid`.execute(tx.db);
      return toReview((await sql<ReviewDbRow>`SELECT ${reviewColumns} ${reviewFrom(ctx)} WHERE rv.id = ${id}::uuid`.execute(tx.db)).rows[0]!);
    });
  }

  // ------------------------------------------------------------ lecture

  private async load(db: Db, ctx: RequestContext, id: string, lock = false) {
    const r = (
      await sql<{ status: RequestStatus; specialty_id: string; wilaya_code: number | null }>`
        SELECT r.status, r.specialty_id, ad.wilaya_code FROM artisan.service_requests r ${scoped(ctx)} LEFT JOIN sales.customer_addresses ad ON ad.id = r.address_id
        WHERE r.id = ${id}::uuid ${lock ? sql`FOR UPDATE OF r` : sql``}`.execute(db)
    ).rows[0];
    if (!r) throw notFound('service_request');
    return r;
  }

  private async detail(db: Db, ctx: RequestContext, id: string): Promise<Artisan.RequestDetail> {
    const r = (
      await sql<SummaryRow & { specialty_id: string; address: string | null }>`
        SELECT ${summaryColumns}, r.specialty_id, CASE WHEN ad.id IS NULL THEN NULL ELSE ad.address_line || ', ' || ad.commune END AS address
        FROM artisan.service_requests r ${scoped(ctx)} JOIN artisan.specialties s ON s.id = r.specialty_id LEFT JOIN sales.customer_addresses ad ON ad.id = r.address_id
        WHERE r.id = ${id}::uuid`.execute(db)
    ).rows[0];
    if (!r) throw notFound('service_request');
    const invited = await sql<{ artisan_id: string; business_name: string; status: string; rating_avg: string; tier: 'STANDARD' | 'PREMIUM' }>`
      SELECT ra.artisan_id, p.business_name, ra.status, p.rating_avg::text AS rating_avg, p.tier
      FROM artisan.request_artisans ra JOIN artisan.artisan_profiles p ON p.id = ra.artisan_id WHERE ra.request_id = ${id}::uuid ORDER BY p.business_name`.execute(db);
    const quotes = await sql<{ id: string; artisan_id: string; business_name: string; amount: string; details: { description?: string }; valid_until: string | null; status: Artisan.RequestDetail['quoteList'][number]['status']; created_at: Date }>`
      SELECT q.id, q.artisan_id, p.business_name, q.amount::text, q.details, q.valid_until::text, q.status, q.created_at
      FROM artisan.quotes q JOIN artisan.artisan_profiles p ON p.id = q.artisan_id WHERE q.request_id = ${id}::uuid ORDER BY q.amount`.execute(db);
    const ap = (
      await sql<{ id: string; quote_id: string; scheduled_at: Date; status: NonNullable<Artisan.RequestDetail['appointment']>['status']; review_id: string | null; rating: number | null; comment: string | null; review_status: 'PENDING' | 'PUBLISHED' | 'REJECTED' | null }>`
        SELECT ap.id, ap.quote_id, ap.scheduled_at, ap.status, rv.id AS review_id, rv.rating, rv.comment, rv.status AS review_status
        FROM artisan.appointments ap JOIN artisan.quotes q ON q.id = ap.quote_id LEFT JOIN artisan.reviews rv ON rv.appointment_id = ap.id
        WHERE q.request_id = ${id}::uuid`.execute(db)
    ).rows[0];
    return {
      ...toSummary(r),
      specialtyId: r.specialty_id,
      address: r.address,
      invitedArtisans: invited.rows.map((i) => ({ artisanId: i.artisan_id, businessName: i.business_name, status: i.status, ratingAvg: Number(i.rating_avg).toFixed(2), tier: i.tier })),
      quoteList: quotes.rows.map((q) => ({
        id: q.id,
        artisanId: q.artisan_id,
        businessName: q.business_name,
        amount: Money.of(q.amount).toString(),
        description: q.details.description ?? null,
        validUntil: q.valid_until,
        status: q.status,
        createdAt: new Date(q.created_at).toISOString(),
      })),
      appointment: ap ? { id: ap.id, quoteId: ap.quote_id, scheduledAt: new Date(ap.scheduled_at).toISOString(), status: ap.status } : null,
      review: ap?.review_id ? { id: ap.review_id, rating: ap.rating!, comment: ap.comment, status: ap.review_status! } : null,
    };
  }
}

const summaryColumns = sql`
  r.id, r.customer_id, c.display_name AS customer_name, s.name_fr AS specialty, r.description, r.desired_date::text, ad.wilaya_code, r.status, r.created_at,
  (SELECT count(*)::int FROM artisan.request_artisans ra WHERE ra.request_id = r.id) AS invited,
  (SELECT count(*)::int FROM artisan.quotes q WHERE q.request_id = r.id) AS quotes,
  coalesce(r.contact_phone, c.phone) AS customer_phone`;

interface SummaryRow {
  id: string; customer_id: string; customer_name: string; specialty: string; description: string; desired_date: string | null; wilaya_code: number | null; status: RequestStatus; created_at: Date; invited: number; quotes: number;
  customer_phone: string | null;
}

const toSummary = (r: SummaryRow): Artisan.RequestSummary => ({
  id: r.id,
  customerId: r.customer_id,
  customerName: r.customer_name,
  specialty: r.specialty,
  description: r.description,
  desiredDate: r.desired_date,
  wilayaCode: r.wilaya_code,
  status: r.status,
  invited: r.invited,
  quotes: r.quotes,
  createdAt: new Date(r.created_at).toISOString(),
  customerPhone: r.customer_phone,
});

const reviewFrom = (ctx: RequestContext) => sql`
  FROM artisan.reviews rv JOIN artisan.appointments ap ON ap.id = rv.appointment_id JOIN artisan.quotes q ON q.id = ap.quote_id
  JOIN artisan.service_requests r ON r.id = q.request_id ${scoped(ctx)} JOIN artisan.specialties s ON s.id = r.specialty_id
  JOIN artisan.artisan_profiles p ON p.id = q.artisan_id`;

const reviewColumns = sql`rv.id, rv.rating, rv.comment, rv.status, rv.created_at, rv.created_by, p.id AS artisan_id, p.business_name, c.display_name AS customer_name, r.id AS request_id, s.name_fr AS specialty`;

interface ReviewDbRow {
  id: string; rating: number; comment: string | null; status: Artisan.ReviewRow['status']; created_at: Date; created_by: string | null; artisan_id: string; business_name: string; customer_name: string; request_id: string; specialty: string;
}

const toReview = (r: ReviewDbRow): Artisan.ReviewRow => ({
  id: r.id,
  rating: r.rating,
  comment: r.comment,
  status: r.status,
  createdAt: new Date(r.created_at).toISOString(),
  createdBy: r.created_by,
  artisanId: r.artisan_id,
  businessName: r.business_name,
  customerName: r.customer_name,
  requestId: r.request_id,
  specialty: r.specialty,
});
