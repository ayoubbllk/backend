import { Injectable } from '@nestjs/common';
import type { Artisan } from '@erp/contracts';
import { actorUserId, AppError, Money, type RequestContext, requireUserId } from '@erp/kernel';
import { type RawBuilder, sql } from 'kysely';
import { RoleGrants } from '../../identity';
import { decodeCursor, encodeCursor, likePattern, notFound, type TxContext, UnitOfWork } from '../../platform';
import { SalesApi } from '../../sales';

type Db = Pick<TxContext, 'db'>['db'];
type Status = Artisan.ArtisanSummary['status'];
type Tier = Artisan.ArtisanSummary['tier'];

/** Les tables artisan n'ont pas de société : le périmètre passe toujours par la fiche client. */
const scoped = (ctx: RequestContext) => sql`JOIN sales.customers c ON c.id = p.customer_id AND c.company_id = ${ctx.companyId}::uuid`;

/** Transitions du profil (machine « artisan » de la base) et permission de chacune. */
const ACTIONS: Record<'verify' | 'reject' | 'resubmit' | 'suspend' | 'reinstate', { from: Status; to: Status; permission: string; label: string }> = {
  verify: { from: 'PENDING', to: 'VERIFIED', permission: 'artisans.verify', label: 'Artisan vérifié : tarif artisan actif' },
  reject: { from: 'PENDING', to: 'REJECTED', permission: 'artisans.verify', label: 'Inscription refusée' },
  resubmit: { from: 'REJECTED', to: 'PENDING', permission: 'artisans.manage', label: 'Inscription soumise à nouveau' },
  suspend: { from: 'VERIFIED', to: 'SUSPENDED', permission: 'artisans.verify', label: 'Artisan suspendu : tarif artisan retiré' },
  reinstate: { from: 'SUSPENDED', to: 'VERIFIED', permission: 'artisans.verify', label: 'Artisan rétabli' },
};

/**
 * Profils artisans : inscription depuis une fiche client et un compte de connexion,
 * vérification par une autre personne (accès au tarif artisan, appliqué par le moteur de
 * prix seulement si VERIFIED), spécialités, zones, règles d'avantages et palier PREMIUM
 * calculé sur les achats facturés des 12 derniers mois. Aucun seuil n'est codé.
 */
@Injectable()
export class Artisans {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly sales: SalesApi,
    private readonly roles: RoleGrants,
  ) {}

  specialties(ctx: RequestContext): Promise<Artisan.Specialty[]> {
    return this.uow.read(ctx, async (db) =>
      (await sql<{ id: string; code: string; name_fr: string; name_ar: string }>`SELECT id, code, name_fr, name_ar FROM artisan.specialties ORDER BY name_fr`.execute(db)).rows.map((s) => ({
        id: s.id,
        code: s.code,
        nameFr: s.name_fr,
        nameAr: s.name_ar,
      })),
    );
  }

  kpis(ctx: RequestContext): Promise<{ pending: number; verified: number; premium: number; openRequests: number; pendingReviews: number }> {
    return this.uow.read(ctx, async (db) => {
      const r = await sql<{ pending: number; verified: number; premium: number; open: number; reviews: number }>`
        SELECT count(*) FILTER (WHERE p.status = 'PENDING')::int AS pending,
               count(*) FILTER (WHERE p.status = 'VERIFIED')::int AS verified,
               count(*) FILTER (WHERE p.status = 'VERIFIED' AND p.tier = 'PREMIUM')::int AS premium,
               (SELECT count(*)::int FROM artisan.service_requests r JOIN sales.customers rc ON rc.id = r.customer_id AND rc.company_id = ${ctx.companyId}::uuid
                 WHERE r.status IN ('OPEN', 'QUOTED', 'ACCEPTED', 'SCHEDULED')) AS open,
               (SELECT count(*)::int FROM artisan.reviews rv JOIN artisan.appointments ap ON ap.id = rv.appointment_id JOIN artisan.quotes q ON q.id = ap.quote_id
                 JOIN artisan.service_requests r ON r.id = q.request_id JOIN sales.customers rc ON rc.id = r.customer_id AND rc.company_id = ${ctx.companyId}::uuid
                 WHERE rv.status = 'PENDING') AS reviews
        FROM artisan.artisan_profiles p ${scoped(ctx)}`.execute(db);
      const k = r.rows[0]!;
      return { pending: k.pending, verified: k.verified, premium: k.premium, openRequests: k.open, pendingReviews: k.reviews };
    });
  }

  list(ctx: RequestContext, query: { q?: string; status?: Status; tier?: Tier; specialtyId?: string; wilaya?: number; cursor?: string; limit: number }): Promise<{ items: Artisan.ArtisanSummary[]; nextCursor: string | null }> {
    return this.uow.read(ctx, async (db) => {
      const after = decodeCursor(query.cursor, 2);
      const q = query.q ? likePattern(query.q) : null;
      const rows = await sql<SummaryRow & { k: string }>`
        SELECT ${summaryColumns}, p.created_at::text AS k
        FROM artisan.artisan_profiles p ${scoped(ctx)}
        WHERE true
          ${q ? sql`AND (p.business_name ILIKE ${q} OR c.display_name ILIKE ${q} OR c.code ILIKE ${q} OR coalesce(c.phone, '') ILIKE ${q})` : sql``}
          ${query.status ? sql`AND p.status = ${query.status}` : sql``}
          ${query.tier ? sql`AND p.tier = ${query.tier}` : sql``}
          ${query.specialtyId ? sql`AND EXISTS (SELECT 1 FROM artisan.artisan_specialties x WHERE x.artisan_id = p.id AND x.specialty_id = ${query.specialtyId}::uuid)` : sql``}
          ${query.wilaya ? sql`AND EXISTS (SELECT 1 FROM artisan.service_areas a WHERE a.artisan_id = p.id AND a.wilaya_code = ${query.wilaya})` : sql``}
          ${after ? sql`AND (p.created_at, p.id) < (${after[0]}::timestamptz, ${after[1]}::uuid)` : sql``}
        ORDER BY p.created_at DESC, p.id DESC LIMIT ${query.limit + 1}`.execute(db);
      const page = rows.rows.slice(0, query.limit);
      const last = page[page.length - 1];
      return { items: page.map(toSummary), nextCursor: rows.rows.length > query.limit && last ? encodeCursor([last.k, last.id]) : null };
    });
  }

  get(ctx: RequestContext, id: string): Promise<Artisan.ArtisanDetail> {
    return this.uow.read(ctx, (db) => this.detail(db, ctx, id));
  }

  /** Inscription : la fiche client devient ARTISAN, le compte de connexion en est propriétaire, profil PENDING. */
  register(ctx: RequestContext, body: { customerId: string; login: string; businessName: string; bio?: string; specialtyIds: string[]; otherTrade?: string; areas: AreaInput[] }): Promise<Artisan.ArtisanDetail> {
    return this.uow.run(ctx, { reason: `Inscription de l’artisan ${body.businessName}` }, async (tx) => {
      const login = body.login.trim();
      const user = (
        await sql<{ id: string; status: string }>`
          SELECT id, status FROM core.users WHERE email = lower(${login}) OR phone = ${login} LIMIT 1`.execute(tx.db)
      ).rows[0];
      if (!user) throw new AppError('BUSINESS_RULE_VIOLATED', 'Aucun compte de connexion avec cet identifiant : l’artisan crée son compte depuis l’application, ou l’administrateur depuis Utilisateurs');
      if (user.status !== 'ACTIVE') throw new AppError('BUSINESS_RULE_VIOLATED', 'Compte de connexion inactif');
      const taken = await sql<{ customer_id: string; user_id: string }>`
        SELECT customer_id, user_id FROM artisan.artisan_profiles WHERE user_id = ${user.id}::uuid OR customer_id = ${body.customerId}::uuid`.execute(tx.db);
      if (taken.rows.some((t) => t.customer_id === body.customerId)) throw new AppError('CONFLICT', 'Ce client a déjà un profil artisan');
      if (taken.rows.length) throw new AppError('CONFLICT', 'Ce compte de connexion a déjà un profil artisan');
      await this.assertSpecialties(tx.db, body.specialtyIds);
      await this.sales.linkArtisanCustomer(tx, body.customerId, user.id);
      const r = await sql<{ id: string }>`
        INSERT INTO artisan.artisan_profiles (user_id, customer_id, business_name, bio)
        VALUES (${user.id}::uuid, ${body.customerId}::uuid, ${body.businessName}, ${body.bio ?? null}) RETURNING id`.execute(tx.db);
      const id = r.rows[0]!.id;
      await this.setSpecialties(tx.db, id, body.specialtyIds);
      if (body.otherTrade) await sql`UPDATE artisan.artisan_profiles SET other_trade = ${body.otherTrade} WHERE id = ${id}::uuid`.execute(tx.db);
      for (const a of body.areas) await insertArea(tx.db, id, a);
      return this.detail(tx.db, ctx, id);
    });
  }

  update(ctx: RequestContext, id: string, body: { businessName?: string; bio?: string | null; specialtyIds?: string[] }): Promise<Artisan.ArtisanDetail> {
    return this.uow.run(ctx, { reason: 'Mise à jour du profil artisan' }, async (tx) => {
      await this.lock(tx.db, ctx, id);
      if (body.businessName !== undefined || body.bio !== undefined) {
        await sql`
          UPDATE artisan.artisan_profiles SET business_name = coalesce(${body.businessName ?? null}, business_name)
            ${body.bio !== undefined ? sql`, bio = ${body.bio}` : sql``}
          WHERE id = ${id}::uuid`.execute(tx.db);
      }
      if (body.specialtyIds) {
        await this.assertSpecialties(tx.db, body.specialtyIds);
        await sql`DELETE FROM artisan.artisan_specialties WHERE artisan_id = ${id}::uuid`.execute(tx.db);
        await this.setSpecialties(tx.db, id, body.specialtyIds);
      }
      return this.detail(tx.db, ctx, id);
    });
  }

  addArea(ctx: RequestContext, id: string, body: AreaInput): Promise<Artisan.ArtisanDetail> {
    return this.uow.run(ctx, { reason: 'Zone d’intervention ajoutée' }, async (tx) => {
      await this.lock(tx.db, ctx, id);
      const dup = await sql`
        SELECT 1 FROM artisan.service_areas WHERE artisan_id = ${id}::uuid AND wilaya_code = ${body.wilayaCode} AND coalesce(lower(commune), '') = coalesce(lower(${body.commune ?? null}::text), '')`.execute(tx.db);
      if (dup.rows.length) throw new AppError('CONFLICT', 'Zone déjà déclarée');
      await insertArea(tx.db, id, body);
      return this.detail(tx.db, ctx, id);
    });
  }

  removeArea(ctx: RequestContext, id: string, areaId: string): Promise<Artisan.ArtisanDetail> {
    return this.uow.run(ctx, { reason: 'Zone d’intervention retirée' }, async (tx) => {
      await this.lock(tx.db, ctx, id);
      const left = await sql<{ n: number }>`SELECT count(*)::int AS n FROM artisan.service_areas WHERE artisan_id = ${id}::uuid`.execute(tx.db);
      if (left.rows[0]!.n <= 1) throw new AppError('BUSINESS_RULE_VIOLATED', 'Un artisan garde au moins une zone d’intervention');
      const r = await sql`DELETE FROM artisan.service_areas WHERE id = ${areaId}::uuid AND artisan_id = ${id}::uuid`.execute(tx.db);
      if (!r.numAffectedRows) throw notFound('service_area');
      return this.detail(tx.db, ctx, id);
    });
  }

  /** Vérifier, refuser, soumettre à nouveau, suspendre, rétablir (motif obligatoire, tracé). */
  action(ctx: RequestContext, id: string, action: keyof typeof ACTIONS, reason: string): Promise<Artisan.ArtisanDetail> {
    const userId = requireUserId(ctx);
    const spec = ACTIONS[action];
    const owned = ctx.grants.branchesFor(spec.permission);
    if (owned !== '*' && !owned.length) throw new AppError('FORBIDDEN');
    return this.uow.run(ctx, { reason: `${spec.label} — ${reason}` }, async (tx) => {
      const p = await this.lock(tx.db, ctx, id);
      if (p.status !== spec.from) throw new AppError('INVALID_TRANSITION', undefined, { status: p.status });
      if (action === 'verify' || action === 'reinstate') {
        // Séparation des tâches : l'accès au tarif artisan est accordé par une autre personne que l'inscripteur.
        // Exception : le super admin a tous les droits, il peut vérifier un artisan qu'il a inscrit
        // (jamais son propre profil artisan).
        if (p.user_id === userId || (p.created_by === userId && !(await isSuperAdmin(tx.db, userId)))) throw new AppError('SEGREGATION_OF_DUTIES');
        // Justificatifs : une pièce d'identité acceptée est exigée avant la première vérification.
        if (action === 'verify') {
          const idOk = await sql<{ n: number }>`SELECT count(*)::int AS n FROM artisan.artisan_documents WHERE artisan_id = ${id}::uuid AND type = 'ID_CARD' AND status = 'ACCEPTED'`.execute(tx.db);
          if (!idOk.rows[0]!.n) throw new AppError('BUSINESS_RULE_VIOLATED', 'Acceptez d’abord la pièce d’identité de l’artisan');
        }
        await sql`UPDATE artisan.artisan_profiles SET status = 'VERIFIED', verified_by = ${userId}::uuid, verified_at = now(), review_note = NULL WHERE id = ${id}::uuid`.execute(tx.db);
        // Le compte de l'artisan reçoit le rôle ARTISAN : l'application mobile s'ouvre côté artisan.
        await this.roles.grant(tx, { userId: p.user_id, roleCode: 'ARTISAN', assignedBy: userId, via: `artisan-${action}` });
        tx.outbox.publish('artisan.profile.verified', { artisanId: id, customerId: p.customer_id }, { aggregateId: id });
        tx.outbox.publish('identity.permissions.changed', { userId: p.user_id }, { aggregateId: p.user_id });
        await this.applyTier(tx, ctx, id);
      } else if (action === 'resubmit') {
        // Renvoi de la demande : retour en file d'attente, motif du refus effacé (V027).
        await sql`UPDATE artisan.artisan_profiles SET status = 'PENDING', review_note = NULL, submitted_at = now() WHERE id = ${id}::uuid`.execute(tx.db);
      } else {
        // Refus ou suspension : motif affiché à l'artisan dans l'application (V027).
        await sql`UPDATE artisan.artisan_profiles SET status = ${spec.to}, review_note = ${reason} WHERE id = ${id}::uuid`.execute(tx.db);
      }
      return this.detail(tx.db, ctx, id);
    });
  }

  // ------------------------------------------------------------ règles d'avantages et palier

  /** Listes de prix des paliers (types ARTISAN_STANDARD et ARTISAN_PREMIUM). */
  priceLists(ctx: RequestContext): Promise<Array<{ id: string; code: string; name: string; type: 'ARTISAN_STANDARD' | 'ARTISAN_PREMIUM'; status: string }>> {
    return this.uow.read(ctx, async (db) =>
      (
        await sql<{ id: string; code: string; name: string; type: 'ARTISAN_STANDARD' | 'ARTISAN_PREMIUM'; status: string }>`
          SELECT id, code, name, type, status FROM catalog.price_lists
          WHERE company_id = ${ctx.companyId}::uuid AND type IN ('ARTISAN_STANDARD', 'ARTISAN_PREMIUM') ORDER BY priority, name`.execute(db)
      ).rows,
    );
  }

  benefitRules(ctx: RequestContext): Promise<Artisan.BenefitRule[]> {
    return this.uow.read(ctx, async (db) => (await sql<RuleRow>`SELECT ${ruleColumns} FROM artisan.benefit_rules b JOIN catalog.price_lists pl ON pl.id = b.price_list_id ORDER BY b.tier, lower(b.validity) DESC`.execute(db)).rows.map(toRule));
  }

  /** Nouvelle règle d'un palier : la règle ouverte du même palier s'arrête la veille. */
  createBenefitRule(ctx: RequestContext, body: { tier: Tier; purchases12mMin: string; orders12mMin: number; priceListId: string; from: string }): Promise<Artisan.BenefitRule[]> {
    return this.uow.run(ctx, { reason: `Règle d’avantages ${body.tier}` }, async (tx) => {
      const list = (await sql<{ type: string; status: string }>`SELECT type, status FROM catalog.price_lists WHERE id = ${body.priceListId}::uuid AND company_id = ${ctx.companyId}::uuid`.execute(tx.db)).rows[0];
      if (!list) throw new AppError('INVALID_REFERENCE', undefined, { field: 'priceListId' });
      const expected = body.tier === 'PREMIUM' ? 'ARTISAN_PREMIUM' : 'ARTISAN_STANDARD';
      if (list.type !== expected) throw new AppError('BUSINESS_RULE_VIOLATED', `Le palier ${body.tier} exige une liste de prix de type ${expected}`);
      await sql`SELECT pg_advisory_xact_lock(hashtext('artisan.benefit:' || ${ctx.companyId} || ${body.tier}))`.execute(tx.db);
      const later = await sql`
        SELECT 1 FROM artisan.benefit_rules WHERE company_id = ${ctx.companyId}::uuid AND tier = ${body.tier} AND lower(validity) >= ${body.from}::date`.execute(tx.db);
      if (later.rows.length) throw new AppError('BUSINESS_RULE_VIOLATED', 'Une règle de ce palier commence à cette date ou après : choisir une date postérieure');
      await sql`
        UPDATE artisan.benefit_rules SET validity = daterange(lower(validity), ${body.from}::date, '[)')
        WHERE company_id = ${ctx.companyId}::uuid AND tier = ${body.tier} AND validity @> ${body.from}::date`.execute(tx.db);
      const conditions = { purchases_12m_min: Money.of(body.purchases12mMin).toString(), orders_12m_min: body.orders12mMin };
      await sql`
        INSERT INTO artisan.benefit_rules (company_id, tier, conditions, price_list_id, validity)
        VALUES (${ctx.companyId}::uuid, ${body.tier}, ${JSON.stringify(conditions)}::jsonb, ${body.priceListId}::uuid, daterange(${body.from}::date, NULL, '[)'))`.execute(tx.db);
      return (await sql<RuleRow>`SELECT ${ruleColumns} FROM artisan.benefit_rules b JOIN catalog.price_lists pl ON pl.id = b.price_list_id ORDER BY b.tier, lower(b.validity) DESC`.execute(tx.db)).rows.map(toRule);
    });
  }

  /** Recalcul des paliers de tous les artisans vérifiés (le worker le fera chaque mois). */
  recomputeTiers(ctx: RequestContext): Promise<{ evaluated: number; promoted: string[]; demoted: string[] }> {
    return this.uow.run(ctx, { reason: 'Recalcul des paliers artisans' }, async (tx) => {
      const ids = (await sql<{ id: string }>`SELECT p.id FROM artisan.artisan_profiles p ${scoped(ctx)} WHERE p.status = 'VERIFIED' ORDER BY p.business_name`.execute(tx.db)).rows;
      const promoted: string[] = [];
      const demoted: string[] = [];
      for (const { id } of ids) {
        const change = await this.applyTier(tx, ctx, id);
        if (change?.to === 'PREMIUM') promoted.push(change.name);
        if (change?.to === 'STANDARD') demoted.push(change.name);
      }
      return { evaluated: ids.length, promoted, demoted };
    });
  }

  /**
   * Palier d'un artisan vérifié : statistiques mensuelles (achats facturés), PREMIUM si la
   * règle en vigueur est satisfaite, liste de prix du palier posée sur la fiche client
   * (sauf si le commercial y a mis une autre liste que les listes artisans).
   */
  private async applyTier(tx: TxContext, ctx: RequestContext, id: string): Promise<{ name: string; to: Tier } | null> {
    const p = (
      await sql<{ customer_id: string; tier: Tier; status: Status; business_name: string; default_list: string | null; default_type: string | null }>`
        SELECT p.customer_id, p.tier, p.status, p.business_name, c.default_price_list_id AS default_list, pl.type AS default_type
        FROM artisan.artisan_profiles p ${scoped(ctx)} LEFT JOIN catalog.price_lists pl ON pl.id = c.default_price_list_id
        WHERE p.id = ${id}::uuid`.execute(tx.db)
    ).rows[0]!;
    if (p.status !== 'VERIFIED') return null;
    const stats = await this.refreshStats(tx, id, p.customer_id);
    const rules = await activeRules(tx.db, ctx);
    const premium = rules.PREMIUM;
    const eligible = !!premium && stats.total.gte(Money.of(premium.purchases)) && stats.count >= premium.orders;
    const tier: Tier = eligible ? 'PREMIUM' : 'STANDARD';
    const listId = tier === 'PREMIUM' ? premium!.priceListId : (rules.STANDARD?.priceListId ?? (await standardList(tx.db, ctx)));
    if (listId && (p.default_list === null || p.default_type === 'ARTISAN_STANDARD' || p.default_type === 'ARTISAN_PREMIUM') && p.default_list !== listId) {
      await this.sales.setDefaultPriceList(tx, p.customer_id, listId);
    }
    if (tier === p.tier) return null;
    await sql`UPDATE artisan.artisan_profiles SET tier = ${tier} WHERE id = ${id}::uuid`.execute(tx.db);
    tx.outbox.publish('artisan.tier.changed', { artisanId: id, customerId: p.customer_id, tier }, { aggregateId: id });
    return { name: p.business_name, to: tier };
  }

  /** Agrégats mensuels des 12 derniers mois (table artisan_purchase_stats). */
  private async refreshStats(tx: TxContext, id: string, customerId: string): Promise<{ total: Money; count: number }> {
    const from = firstOfMonthsAgo(11);
    const months = await this.sales.invoicedByMonth(tx, customerId, from);
    await sql`DELETE FROM artisan.artisan_purchase_stats WHERE artisan_id = ${id}::uuid AND period >= ${from.slice(0, 7)}`.execute(tx.db);
    for (const m of months) {
      const total = m.total.isNegative() ? Money.zero() : m.total;
      await sql`
        INSERT INTO artisan.artisan_purchase_stats (artisan_id, period, purchases_total, orders_count)
        VALUES (${id}::uuid, ${m.period}, ${total.toString()}::numeric, ${m.count})`.execute(tx.db);
    }
    return { total: Money.sum(months.map((m) => m.total)), count: months.reduce((n, m) => n + m.count, 0) };
  }

  // ------------------------------------------------------------ lecture

  private async lock(db: Db, ctx: RequestContext, id: string) {
    const p = (
      await sql<{ status: Status; created_by: string | null; user_id: string; customer_id: string }>`
        SELECT p.status, p.created_by, p.user_id, p.customer_id FROM artisan.artisan_profiles p ${scoped(ctx)} WHERE p.id = ${id}::uuid FOR UPDATE OF p`.execute(db)
    ).rows[0];
    if (!p) throw notFound('artisan');
    return p;
  }

  private async assertSpecialties(db: Db, ids: string[]) {
    const found = await sql<{ n: number }>`SELECT count(*)::int AS n FROM artisan.specialties WHERE id = ANY(${ids}::uuid[])`.execute(db);
    if (found.rows[0]!.n !== new Set(ids).size) throw new AppError('INVALID_REFERENCE', undefined, { field: 'specialtyIds' });
  }

  private async setSpecialties(db: Db, id: string, ids: string[]) {
    for (const s of new Set(ids)) await sql`INSERT INTO artisan.artisan_specialties (artisan_id, specialty_id) VALUES (${id}::uuid, ${s}::uuid)`.execute(db);
  }

  private async detail(db: Db, ctx: RequestContext, id: string): Promise<Artisan.ArtisanDetail> {
    const r = (
      await sql<SummaryRow & { bio: string | null; user_label: string | null; created_by: string | null; created_name: string | null; verified_name: string | null; pl_id: string | null; pl_code: string | null; pl_name: string | null }>`
        SELECT ${summaryColumns}, p.bio, p.created_by,
               (SELECT coalesce(u.email::text, u.phone) FROM core.users u WHERE u.id = p.user_id) AS user_label,
               (SELECT coalesce(u.email::text, u.phone) FROM core.users u WHERE u.id = p.created_by) AS created_name,
               (SELECT coalesce(u.email::text, u.phone) FROM core.users u WHERE u.id = p.verified_by) AS verified_name,
               pl.id AS pl_id, pl.code AS pl_code, pl.name AS pl_name
        FROM artisan.artisan_profiles p ${scoped(ctx)} LEFT JOIN catalog.price_lists pl ON pl.id = c.default_price_list_id
        WHERE p.id = ${id}::uuid`.execute(db)
    ).rows[0];
    if (!r) throw notFound('artisan');
    const specialties = await sql<{ id: string; code: string; name_fr: string; name_ar: string }>`
      SELECT s.id, s.code, s.name_fr, s.name_ar FROM artisan.artisan_specialties x JOIN artisan.specialties s ON s.id = x.specialty_id WHERE x.artisan_id = ${id}::uuid ORDER BY s.name_fr`.execute(db);
    const viewer = actorUserId(ctx);
    const viewerIsSuperAdmin = viewer ? await isSuperAdmin(db, viewer) : false;
    const otherTrade = (await sql<{ other_trade: string | null }>`SELECT other_trade FROM artisan.artisan_profiles WHERE id = ${id}::uuid`.execute(db)).rows[0]?.other_trade ?? null;
    const areas = await sql<{ id: string; wilaya_code: number; commune: string | null; radius_km: number | null }>`
      SELECT id, wilaya_code, commune, radius_km FROM artisan.service_areas WHERE artisan_id = ${id}::uuid ORDER BY wilaya_code, commune NULLS FIRST`.execute(db);
    const documents = await sql<{ id: string; type: string; status: string; created_at: Date }>`
      SELECT id, type, status, created_at FROM artisan.artisan_documents WHERE artisan_id = ${id}::uuid ORDER BY created_at DESC`.execute(db);
    const months = await sql<{ period: string; total: string; count: number }>`
      SELECT period, purchases_total::text AS total, orders_count AS count FROM artisan.artisan_purchase_stats
      WHERE artisan_id = ${id}::uuid AND period >= ${firstOfMonthsAgo(11).slice(0, 7)} ORDER BY period`.execute(db);
    const reviews = await sql<{ id: string; rating: number; comment: string | null; status: string; created_at: Date; customer_name: string }>`
      SELECT rv.id, rv.rating, rv.comment, rv.status, rv.created_at, rc.display_name AS customer_name
      FROM artisan.reviews rv JOIN artisan.appointments ap ON ap.id = rv.appointment_id JOIN artisan.quotes q ON q.id = ap.quote_id
      JOIN artisan.service_requests sr ON sr.id = q.request_id JOIN sales.customers rc ON rc.id = sr.customer_id
      WHERE q.artisan_id = ${id}::uuid ORDER BY rv.created_at DESC LIMIT 20`.execute(db);
    const history = await sql<{ at: Date; user: string | null; status: string | null; tier: string | null; reason: string | null }>`
      SELECT l.occurred_at AS at, (SELECT coalesce(u.email::text, u.phone) FROM core.users u WHERE u.id = l.user_id) AS user,
             l.new_values->>'status' AS status, l.new_values->>'tier' AS tier, l.reason
      FROM audit.audit_logs l
      WHERE l.entity_type = 'artisan.artisan_profiles' AND l.entity_id = ${id}::uuid AND (l.action = 'INSERT' OR l.new_values ? 'status' OR l.new_values ? 'tier')
      ORDER BY l.occurred_at, l.id`.execute(db);
    const rules = await activeRules(db, ctx);
    const total = Money.sum(months.rows.map((m) => Money.of(m.total)));
    const count = months.rows.reduce((n, m) => n + m.count, 0);
    const premium = rules.PREMIUM;
    return {
      ...toSummary(r),
      bio: r.bio,
      userLabel: r.user_label,
      createdBy: r.created_by,
      createdByName: r.created_name,
      verifiedByName: r.verified_name,
      specialtyList: specialties.rows.map((s) => ({ id: s.id, code: s.code, nameFr: s.name_fr, nameAr: s.name_ar })),
      otherTrade,
      viewerIsSuperAdmin,
      areas: areas.rows.map((a) => ({ id: a.id, wilayaCode: a.wilaya_code, commune: a.commune, radiusKm: a.radius_km })),
      documents: documents.rows.map((d) => ({ id: d.id, type: d.type, status: d.status, createdAt: new Date(d.created_at).toISOString() })),
      priceList: r.pl_id ? { id: r.pl_id, code: r.pl_code!, name: r.pl_name! } : null,
      purchases: { total12m: total.toString(), orders12m: count, months: months.rows.map((m) => ({ period: m.period, total: Money.of(m.total).toString(), count: m.count })) },
      premiumRule: premium ? { purchases12mMin: Money.of(premium.purchases).toString(), orders12mMin: premium.orders, eligible: total.gte(Money.of(premium.purchases)) && count >= premium.orders } : null,
      reviews: reviews.rows.map((v) => ({ id: v.id, rating: v.rating, comment: v.comment, status: v.status, createdAt: new Date(v.created_at).toISOString(), customerName: v.customer_name })),
      history: history.rows.map((h) => ({ at: new Date(h.at).toISOString(), user: h.user, status: h.status, tier: h.tier, reason: h.reason })),
    };
  }
}

interface AreaInput {
  wilayaCode: number;
  commune?: string;
  radiusKm?: number;
}

async function insertArea(db: Db, id: string, a: AreaInput) {
  await sql`INSERT INTO artisan.service_areas (artisan_id, wilaya_code, commune, radius_km) VALUES (${id}::uuid, ${a.wilayaCode}, ${a.commune ?? null}, ${a.radiusKm ?? null})`.execute(db);
}

/** Règles d'avantages en vigueur aujourd'hui, par palier. */
async function activeRules(db: Db, ctx: RequestContext): Promise<Partial<Record<Tier, { purchases: string; orders: number; priceListId: string }>>> {
  const rows = await sql<{ tier: Tier; conditions: { purchases_12m_min?: string | number; orders_12m_min?: number }; price_list_id: string }>`
    SELECT tier, conditions, price_list_id FROM artisan.benefit_rules WHERE company_id = ${ctx.companyId}::uuid AND validity @> current_date`.execute(db);
  return Object.fromEntries(
    rows.rows.map((r) => [r.tier, { purchases: String(r.conditions.purchases_12m_min ?? '0'), orders: Number(r.conditions.orders_12m_min ?? 0), priceListId: r.price_list_id }]),
  );
}

async function standardList(db: Db, ctx: RequestContext): Promise<string | null> {
  return (await sql<{ id: string }>`SELECT id FROM catalog.price_lists WHERE company_id = ${ctx.companyId}::uuid AND type = 'ARTISAN_STANDARD' AND status = 'ACTIVE' ORDER BY priority LIMIT 1`.execute(db)).rows[0]?.id ?? null;
}

function firstOfMonthsAgo(n: number): string {
  const d = new Date();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - n, 1)).toISOString().slice(0, 10);
}

const summaryColumns: RawBuilder<unknown> = sql`
  p.id, p.business_name, p.customer_id, c.code AS customer_code, c.display_name AS customer_name, c.phone, p.status, p.tier,
  p.rating_avg::text AS rating_avg, p.rating_count, p.created_at, p.submitted_at, p.verified_at, p.review_note,
  coalesce((SELECT array_agg(s.name_fr ORDER BY s.name_fr) FROM artisan.artisan_specialties x JOIN artisan.specialties s ON s.id = x.specialty_id WHERE x.artisan_id = p.id), '{}') AS specialties,
  coalesce((SELECT array_agg(DISTINCT a.wilaya_code::int) FROM artisan.service_areas a WHERE a.artisan_id = p.id), '{}') AS wilayas`;

interface SummaryRow {
  id: string; business_name: string; customer_id: string; customer_code: string; customer_name: string; phone: string | null; status: Status; tier: Tier;
  rating_avg: string; rating_count: number; created_at: Date; submitted_at: Date; verified_at: Date | null; review_note: string | null; specialties: string[]; wilayas: number[];
}

const toSummary = (r: SummaryRow): Artisan.ArtisanSummary => ({
  id: r.id,
  businessName: r.business_name,
  customerId: r.customer_id,
  customerCode: r.customer_code,
  customerName: r.customer_name,
  phone: r.phone,
  status: r.status,
  tier: r.tier,
  ratingAvg: Number(r.rating_avg).toFixed(2),
  ratingCount: r.rating_count,
  specialties: r.specialties,
  wilayas: r.wilayas.map(Number),
  createdAt: new Date(r.created_at).toISOString(),
  submittedAt: new Date(r.submitted_at).toISOString(),
  verifiedAt: r.verified_at ? new Date(r.verified_at).toISOString() : null,
  reviewNote: r.review_note,
});

const ruleColumns = sql`
  b.id, b.tier, b.conditions, b.price_list_id, pl.name AS price_list_name, lower(b.validity)::text AS from, (upper(b.validity) - 1)::text AS to,
  (SELECT coalesce(u.email::text, u.phone) FROM core.users u WHERE u.id = b.created_by) AS created_name`;

interface RuleRow {
  id: string; tier: Tier; conditions: { purchases_12m_min?: string | number; orders_12m_min?: number }; price_list_id: string; price_list_name: string; from: string; to: string | null; created_name: string | null;
}

const toRule = (r: RuleRow): Artisan.BenefitRule => ({
  id: r.id,
  tier: r.tier,
  purchases12mMin: Money.of(String(r.conditions.purchases_12m_min ?? '0')).toString(),
  orders12mMin: Number(r.conditions.orders_12m_min ?? 0),
  priceListId: r.price_list_id,
  priceListName: r.price_list_name,
  from: r.from,
  to: r.to,
  createdByName: r.created_name,
});

/** Rôle SUPER_ADMIN en cours de validité : tous les droits, y compris vérifier un artisan qu'il a inscrit. */
async function isSuperAdmin(db: Db, userId: string): Promise<boolean> {
  const r = await sql<{ ok: number }>`
    SELECT 1 AS ok FROM core.user_role_assignments a JOIN core.roles r ON r.id = a.role_id
    WHERE a.user_id = ${userId}::uuid AND r.code = 'SUPER_ADMIN'
      AND a.valid_from <= now() AND (a.valid_until IS NULL OR a.valid_until > now()) LIMIT 1`.execute(db);
  return r.rows.length > 0;
}
