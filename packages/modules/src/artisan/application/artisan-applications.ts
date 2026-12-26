import { join, resolve } from 'node:path';
import { Injectable } from '@nestjs/common';
import type { Artisan } from '@erp/contracts';
import { AppError, newId, type RequestContext, requireUserId } from '@erp/kernel';
import type { DB } from '@erp/db';
import { sql, type Transaction } from 'kysely';
import { type ArtisanAccounts, notFound, type TxContext, UnitOfWork } from '../../platform';
import { ShopCustomers } from '../../sales';

type Db = Transaction<DB>;

interface ProfileRow {
  id: string;
  user_id: string;
  customer_id: string;
  business_name: string;
  bio: string | null;
  status: string;
  review_note: string | null;
  submitted_at: Date;
  verified_at: Date | null;
  other_trade: string | null;
}

const PROFILE_COLUMNS = [
  'p.id',
  'p.user_id',
  'p.customer_id',
  'p.business_name',
  'p.bio',
  'p.status',
  'p.review_note',
  'p.submitted_at',
  'p.verified_at',
  sql<string | null>`p.other_trade`.as('other_trade'),
] as const;

/**
 * Demandes « Devenir artisan ».
 *
 * Côté application : un client connecté (déjà inscrit avec son code e-mail)
 * envoie sa demande ; il peut la modifier tant qu'elle est en attente, et la
 * corriger puis la renvoyer si elle est refusée. En attendant, il achète comme
 * un client.
 *
 * Côté ERP : validation par Artisans.action (erp/v1/artisans/:id/verify|reject) ;
 * valider attribue le rôle ARTISAN, le motif d'un refus est affiché ici à l'artisan.
 */
@Injectable()
export class ArtisanApplications implements ArtisanAccounts {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly customers: ShopCustomers,
  ) {}

  specialties(ctx: RequestContext): Promise<Artisan.ApplicationSpecialty[]> {
    return this.uow.read(ctx, async (db) => {
      const rows = await db
        .selectFrom('artisan.specialties')
        .select(['code', 'name_fr', 'name_ar', 'color', 'icon_code'])
        .where('is_active', '=', true)
        .orderBy('sort')
        .orderBy('name_fr')
        .execute();
      return rows.map((r) => ({ code: r.code, nameFr: r.name_fr, nameAr: r.name_ar, color: r.color, iconCode: r.icon_code }));
    });
  }

  async submit(ctx: RequestContext, body: Artisan.ApplicationBody): Promise<Artisan.Application> {
    const userId = requireUserId(ctx);
    const id = await this.uow.run(ctx, { reason: 'Demande « Devenir artisan »' }, async (tx) => {
      const customerId = await this.customers.ownedCustomerId(tx, userId);
      if (!customerId) throw new AppError('BUSINESS_RULE_VIOLATED', 'Aucune fiche client pour ce compte');

      // « Autre » seul : aucun métier de la liste.
      const specialties = body.specialtyCodes.length === 0
        ? []
        : await tx.db
        .selectFrom('artisan.specialties')
        .select(['id', 'code'])
        .where('code', 'in', body.specialtyCodes)
        .where('is_active', '=', true)
        .execute();
      const unknown = body.specialtyCodes.filter((c) => !specialties.some((s) => s.code === c));
      if (unknown.length > 0) throw new AppError('INVALID_REFERENCE', 'Métier inconnu', { field: 'specialtyCodes', unknown });

      const existing = await tx.db
        .selectFrom('artisan.artisan_profiles')
        .select(['id', 'status'])
        .where('user_id', '=', userId)
        .forUpdate()
        .executeTakeFirst();
      if (existing && (existing.status === 'VERIFIED' || existing.status === 'SUSPENDED')) {
        throw new AppError('CONFLICT', 'Ce compte est déjà artisan');
      }

      let profileId: string;
      if (existing) {
        profileId = existing.id;
        // En attente : modification ; refusée : nouvel envoi (REJECTED → PENDING), motif effacé.
        await tx.db
          .updateTable('artisan.artisan_profiles')
          .set({
            business_name: body.businessName,
            bio: body.bio ?? null,
            status: 'PENDING',
            review_note: null,
            submitted_at: sql<Date>`now()`,
          })
          .where('id', '=', profileId)
          .execute();
        await tx.db.deleteFrom('artisan.artisan_specialties').where('artisan_id', '=', profileId).execute();
        await tx.db.deleteFrom('artisan.service_areas').where('artisan_id', '=', profileId).execute();
      } else {
        profileId = newId();
        await tx.db
          .insertInto('artisan.artisan_profiles')
          .values({
            id: profileId,
            user_id: userId,
            customer_id: customerId,
            business_name: body.businessName,
            bio: body.bio ?? null,
            status: 'PENDING',
          })
          .execute();
      }

      if (specialties.length > 0) {
      await tx.db
        .insertInto('artisan.artisan_specialties')
        .values(specialties.map((s) => ({ artisan_id: profileId, specialty_id: s.id })))
        .execute();
      }
      await sql`UPDATE artisan.artisan_profiles SET other_trade = ${body.otherTrade ?? null} WHERE id = ${profileId}::uuid`.execute(tx.db);
      await tx.db
        .insertInto('artisan.service_areas')
        .values(body.areas.map((a) => ({ artisan_id: profileId, wilaya_code: a.wilayaCode, commune: a.commune ?? null })))
        .execute();
      return profileId;
    });
    return this.uow.read(ctx, async (db) => (await this.views(db, [await this.profileById(db, id)]))[0]!);
  }

  mine(ctx: RequestContext): Promise<Artisan.Application> {
    const userId = requireUserId(ctx);
    return this.uow.read(ctx, async (db) => {
      const profile = await db
        .selectFrom('artisan.artisan_profiles as p')
        .select(PROFILE_COLUMNS)
        .where('p.user_id', '=', userId)
        .executeTakeFirst();
      if (!profile) throw notFound('artisan_application');
      return (await this.views(db, [profile]))[0]!;
    });
  }

  /** Port ARTISAN_ACCOUNTS : la suppression de compte refuse tant qu'un profil existe. */
  async hasProfile(tx: TxContext, userId: string): Promise<boolean> {
    const row = await tx.db.selectFrom('artisan.artisan_profiles').select('id').where('user_id', '=', userId).executeTakeFirst();
    return row !== undefined;
  }

  /**
   * Suppression du compte par l'artisan : refusée tant qu'un travail est en
   * cours ; sinon les invitations en attente sont refusées, le profil sort de
   * l'annuaire (validé → SUSPENDED, en attente → REJECTED, transitions
   * permises par la base) sans nom ni présentation, et les justificatifs et
   * réalisations sont effacés. Les avis et l'historique des travaux restent,
   * sans désigner personne.
   */
  async close(tx: TxContext, userId: string): Promise<string[]> {
    const db = tx.db;
    const p = (await sql<{ id: string }>`SELECT id FROM artisan.artisan_profiles WHERE user_id = ${userId}::uuid FOR UPDATE`.execute(db)).rows[0];
    if (!p) return [];
    const busy = (
      await sql<{ n: number }>`
        SELECT (SELECT count(*) FROM artisan.jobs WHERE artisan_id = ${p.id}::uuid AND status IN ('WAITING', 'IN_PROGRESS', 'TO_VALIDATE'))
             + (SELECT count(*) FROM artisan.request_artisans ra JOIN artisan.service_requests r ON r.id = ra.request_id
                 WHERE ra.artisan_id = ${p.id}::uuid AND ra.status = 'SELECTED' AND r.status = 'ACCEPTED') AS n`.execute(db)
    ).rows[0];
    if (Number(busy?.n ?? 0) > 0) throw new AppError('ACCOUNT_DELETION_BLOCKED', undefined, { reason: 'ARTISAN_ACTIVE_JOBS' });
    await sql`
      UPDATE artisan.request_artisans ra SET status = 'DECLINED'
      FROM artisan.service_requests r
      WHERE r.id = ra.request_id AND r.status = 'OPEN' AND ra.artisan_id = ${p.id}::uuid
        AND ra.status IN ('INVITED', 'VIEWED', 'ACCEPTED', 'QUOTED')`.execute(db);
    const docs = (
      await sql<{ attachment_id: string; s3_key: string }>`
        SELECT d.attachment_id, a.s3_key FROM artisan.artisan_documents d
        JOIN core.attachments a ON a.id = d.attachment_id
        WHERE d.artisan_id = ${p.id}::uuid`.execute(db)
    ).rows;
    await sql`DELETE FROM artisan.artisan_documents WHERE artisan_id = ${p.id}::uuid`.execute(db);
    for (const d of docs) await sql`DELETE FROM core.attachments WHERE id = ${d.attachment_id}::uuid`.execute(db);
    await sql`DELETE FROM artisan.portfolio_items WHERE artisan_id = ${p.id}::uuid`.execute(db);
    await sql`
      UPDATE artisan.artisan_profiles
      SET status = CASE status WHEN 'VERIFIED' THEN 'SUSPENDED' WHEN 'PENDING' THEN 'REJECTED' ELSE status END,
          business_name = 'Artisan supprimé', bio = NULL, other_trade = NULL,
          review_note = 'Compte supprimé à la demande de l’artisan'
      WHERE id = ${p.id}::uuid`.execute(db);
    const root = resolve(process.env.FILE_STORAGE_DIR ?? join(process.cwd(), 'storage'));
    return docs.map((d) => join(root, d.s3_key));
  }

  private async profileById(db: Db, id: string): Promise<ProfileRow> {
    return db.selectFrom('artisan.artisan_profiles as p').select(PROFILE_COLUMNS).where('p.id', '=', id).executeTakeFirstOrThrow();
  }

  /** Métiers et zones de plusieurs profils, en deux requêtes. */
  private async views(db: Db, profiles: readonly ProfileRow[]): Promise<Artisan.Application[]> {
    if (profiles.length === 0) return [];
    const ids = profiles.map((p) => p.id);
    const [specialties, areas] = await Promise.all([
      db
        .selectFrom('artisan.artisan_specialties as a')
        .innerJoin('artisan.specialties as s', 's.id', 'a.specialty_id')
        .select(['a.artisan_id', 's.code'])
        .where('a.artisan_id', 'in', ids)
        .orderBy('s.sort')
        .execute(),
      db
        .selectFrom('artisan.service_areas')
        .select(['artisan_id', 'wilaya_code', 'commune'])
        .where('artisan_id', 'in', ids)
        .orderBy('wilaya_code')
        .orderBy('commune')
        .execute(),
    ]);
    return profiles.map((p) => ({
      id: p.id,
      status: p.status as Artisan.ApplicationStatus,
      businessName: p.business_name,
      bio: p.bio,
      specialtyCodes: specialties.filter((s) => s.artisan_id === p.id).map((s) => s.code),
      otherTrade: p.other_trade,
      areas: areas
        .filter((a) => a.artisan_id === p.id)
        .map((a) => (a.commune ? { wilayaCode: a.wilaya_code, commune: a.commune } : { wilayaCode: a.wilaya_code })),
      reviewNote: p.review_note,
      submittedAt: p.submitted_at.toISOString(),
      verifiedAt: p.verified_at?.toISOString() ?? null,
    }));
  }
}
