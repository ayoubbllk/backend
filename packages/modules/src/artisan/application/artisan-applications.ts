import { Injectable } from '@nestjs/common';
import type { Artisan, Page } from '@erp/contracts';
import { AppError, newId, type RequestContext, requireUserId } from '@erp/kernel';
import type { DB } from '@erp/db';
import { sql, type Transaction } from 'kysely';
import { RoleGrants } from '../../identity';
import { type ArtisanAccounts, decodeCursor, encodeCursor, notFound, type TxContext, UnitOfWork } from '../../platform';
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
] as const;

/**
 * Demandes « Devenir artisan ».
 *
 * Côté application : un client connecté (déjà inscrit avec son code e-mail)
 * envoie sa demande ; il peut la modifier tant qu'elle est en attente, et la
 * corriger puis la renvoyer si elle est refusée. En attendant, il achète comme
 * un client.
 *
 * Côté ERP : la file des demandes ; valider attribue le rôle ARTISAN, refuser
 * exige un motif que l'artisan voit dans l'application.
 */
@Injectable()
export class ArtisanApplications implements ArtisanAccounts {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly customers: ShopCustomers,
    private readonly roles: RoleGrants,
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

      const specialties = await tx.db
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

      await tx.db
        .insertInto('artisan.artisan_specialties')
        .values(specialties.map((s) => ({ artisan_id: profileId, specialty_id: s.id })))
        .execute();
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

  list(ctx: RequestContext, query: Artisan.ErpApplicationListQuery): Promise<Page<Artisan.ErpApplication>> {
    const after = decodeCursor(query.cursor, 2);
    return this.uow.read(ctx, async (db) => {
      // Fiches client de la société (RLS) : une demande d'une autre société n'apparaît pas.
      let q = db
        .selectFrom('artisan.artisan_profiles as p')
        .innerJoin('sales.customers as c', 'c.id', 'p.customer_id')
        .select([...PROFILE_COLUMNS, 'c.email', 'c.phone'])
        .where('p.status', '=', query.status)
        .orderBy('p.submitted_at')
        .orderBy('p.id')
        .limit(query.limit + 1);
      if (after) {
        const [at, id] = after as [string, string];
        q = q.where((eb) => eb.or([eb('p.submitted_at', '>', new Date(at)), eb.and([eb('p.submitted_at', '=', new Date(at)), eb('p.id', '>', id)])]));
      }
      const rows = await q.execute();
      const page = rows.slice(0, query.limit);
      const views = await this.views(db, page);
      const last = page[page.length - 1];
      return {
        items: views.map((v, i) => ({ ...v, userId: page[i]!.user_id, customerId: page[i]!.customer_id, email: page[i]!.email, phone: page[i]!.phone })),
        nextCursor: rows.length > query.limit && last ? encodeCursor([last.submitted_at.toISOString(), last.id]) : null,
      };
    });
  }

  async verify(ctx: RequestContext, id: string): Promise<void> {
    const reviewerId = requireUserId(ctx);
    await this.uow.run(ctx, { reason: 'Validation d’un artisan' }, async (tx) => {
      const profile = await this.lockPending(tx, id);
      if (profile.user_id === reviewerId) throw new AppError('SEGREGATION_OF_DUTIES');
      await tx.db
        .updateTable('artisan.artisan_profiles')
        .set({ status: 'VERIFIED', verified_by: reviewerId, verified_at: sql<Date>`now()`, review_note: null })
        .where('id', '=', id)
        .execute();
      await this.roles.grant(tx, { userId: profile.user_id, roleCode: 'ARTISAN', assignedBy: reviewerId, via: 'artisan-verification' });
    });
  }

  async reject(ctx: RequestContext, id: string, body: Artisan.RejectBody): Promise<void> {
    const reviewerId = requireUserId(ctx);
    await this.uow.run(ctx, { reason: 'Refus d’une demande artisan' }, async (tx) => {
      const profile = await this.lockPending(tx, id);
      if (profile.user_id === reviewerId) throw new AppError('SEGREGATION_OF_DUTIES');
      await tx.db.updateTable('artisan.artisan_profiles').set({ status: 'REJECTED', review_note: body.reason }).where('id', '=', id).execute();
    });
  }

  /** Port ARTISAN_ACCOUNTS : la suppression de compte refuse tant qu'un profil existe. */
  async hasProfile(tx: TxContext, userId: string): Promise<boolean> {
    const row = await tx.db.selectFrom('artisan.artisan_profiles').select('id').where('user_id', '=', userId).executeTakeFirst();
    return row !== undefined;
  }

  /** Demande en attente, verrouillée ; la fiche client doit être de la société (RLS) : sinon 404. */
  private async lockPending(tx: TxContext, id: string): Promise<{ user_id: string }> {
    const profile = await tx.db
      .selectFrom('artisan.artisan_profiles as p')
      .innerJoin('sales.customers as c', 'c.id', 'p.customer_id')
      .select(['p.user_id', 'p.status'])
      .where('p.id', '=', id)
      .forUpdate('p')
      .executeTakeFirst();
    if (!profile) throw notFound('artisan_application');
    if (profile.status !== 'PENDING') {
      throw new AppError('INVALID_TRANSITION', 'Seule une demande en attente peut être validée ou refusée', { status: profile.status });
    }
    return profile;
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
      areas: areas
        .filter((a) => a.artisan_id === p.id)
        .map((a) => (a.commune ? { wilayaCode: a.wilaya_code, commune: a.commune } : { wilayaCode: a.wilaya_code })),
      reviewNote: p.review_note,
      submittedAt: p.submitted_at.toISOString(),
      verifiedAt: p.verified_at?.toISOString() ?? null,
    }));
  }
}
