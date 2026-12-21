import { Injectable } from '@nestjs/common';
import type { MobileServices } from '@erp/contracts';
import { AppError, type RequestContext, requireUserId } from '@erp/kernel';
import { sql } from 'kysely';
import { notFound, type TxContext, UnitOfWork } from '../../platform';
import { SalesApi } from '../../sales';
import { chatColumns, chatFrom, type ChatRow, toChat } from './artisan-jobs';

/** Nouveaux artisans qu'un client peut contacter par jour (protection contre le démarchage). */
export const MAX_NEW_ARTISANS_PER_DAY = 10;

/**
 * « Choisir un artisan » dans l'application : le client voit tous les artisans
 * vérifiés de son enseigne (tous métiers), ouvre un profil et clique
 * « Discuter » : la discussion s'ouvre tout de suite. Il confie ensuite un
 * travail depuis la discussion (DirectJobs).
 */
@Injectable()
export class ArtisanDirectory {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly sales: SalesApi,
  ) {}

  list(ctx: RequestContext, query: MobileServices.ArtisanDirectoryQuery): Promise<MobileServices.ArtisanCard[]> {
    return this.uow.run(ctx, {}, async (tx) => {
      const me = await this.me(tx);
      const rows = await sql<CardRow>`
        SELECT ${cardColumns} ${cardFrom(me)}
          ${query.specialtyCode ? sql`AND EXISTS (SELECT 1 FROM artisan.artisan_specialties x JOIN artisan.specialties s ON s.id = x.specialty_id WHERE x.artisan_id = p.id AND s.code = ${query.specialtyCode})` : sql``}
          ${query.q ? sql`AND p.business_name ILIKE ${`%${query.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`}` : sql``}
        ORDER BY (p.tier = 'PREMIUM') DESC, p.rating_avg DESC, p.rating_count DESC, p.business_name LIMIT 200`.execute(tx.db);
      return rows.rows.map(toCard);
    });
  }

  profile(ctx: RequestContext, artisanId: string): Promise<MobileServices.ArtisanPublicProfile> {
    return this.uow.run(ctx, {}, async (tx) => {
      const me = await this.me(tx);
      const r = (await sql<CardRow & { verified_at: Date | null }>`
        SELECT ${cardColumns}, p.verified_at ${cardFrom(me)} AND p.id = ${artisanId}::uuid`.execute(tx.db)).rows[0];
      if (!r) throw notFound('artisan');
      const areas = await sql<{ wilaya_code: number; commune: string | null }>`
        SELECT wilaya_code, commune FROM artisan.service_areas WHERE artisan_id = ${artisanId}::uuid ORDER BY wilaya_code, commune NULLS FIRST`.execute(tx.db);
      return {
        ...toCard(r),
        memberSince: r.verified_at ? new Date(r.verified_at).toISOString() : null,
        areas: areas.rows.map((a) => ({ wilayaCode: a.wilaya_code, commune: a.commune })),
      };
    });
  }

  /** « Discuter » : ouvre (ou retrouve) la discussion directe avec cet artisan. */
  openConversation(ctx: RequestContext, artisanId: string): Promise<MobileServices.ConversationSummary> {
    return this.uow.run(ctx, { reason: 'Discussion ouverte avec un artisan' }, async (tx) => {
      const me = await this.me(tx);
      const ok = (await sql<{ id: string }>`SELECT p.id ${cardFrom(me)} AND p.id = ${artisanId}::uuid`.execute(tx.db)).rows[0];
      if (!ok) throw notFound('artisan');
      const exists = (await sql`SELECT 1 FROM artisan.conversations WHERE request_id IS NULL AND customer_id = ${me.id}::uuid AND artisan_id = ${artisanId}::uuid`.execute(tx.db)).rows[0];
      if (!exists) {
        const today = (await sql<{ n: number }>`
          SELECT count(*)::int AS n FROM artisan.conversations
          WHERE request_id IS NULL AND customer_id = ${me.id}::uuid AND created_at >= date_trunc('day', now())`.execute(tx.db)).rows[0]!.n;
        if (today >= MAX_NEW_ARTISANS_PER_DAY) {
          throw new AppError('BUSINESS_RULE_VIOLATED', `${MAX_NEW_ARTISANS_PER_DAY} nouveaux artisans par jour au plus : réessayez demain`);
        }
        await sql`
          INSERT INTO artisan.conversations (customer_id, artisan_id) VALUES (${me.id}::uuid, ${artisanId}::uuid)
          ON CONFLICT (customer_id, artisan_id) WHERE request_id IS NULL DO NOTHING`.execute(tx.db);
      }
      const userId = requireUserId(tx.ctx);
      const c = (await sql<ChatRow>`
        SELECT ${chatColumns(userId)} ${chatFrom(userId)}
          AND cv.request_id IS NULL AND cv.customer_id = ${me.id}::uuid AND cv.artisan_id = ${artisanId}::uuid`.execute(tx.db)).rows[0];
      if (!c) throw notFound('conversation');
      return toChat(c);
    });
  }

  private async me(tx: TxContext): Promise<{ id: string; companyId: string }> {
    const customer = await this.sales.customerOfUser(tx, requireUserId(tx.ctx));
    if (customer.status !== 'ACTIVE') throw new AppError('CUSTOMER_BLOCKED');
    const c = (await sql<{ company_id: string }>`SELECT company_id FROM sales.customers WHERE id = ${customer.id}::uuid`.execute(tx.db)).rows[0]!;
    return { id: customer.id, companyId: c.company_id };
  }
}

/** Artisans vérifiés de l'enseigne, sauf le client lui-même s'il est artisan. */
const cardFrom = (me: { id: string; companyId: string }) => sql`
  FROM artisan.artisan_profiles p JOIN sales.customers pc ON pc.id = p.customer_id AND pc.company_id = ${me.companyId}::uuid
  WHERE p.status = 'VERIFIED' AND p.customer_id <> ${me.id}::uuid`;

const cardColumns = sql`
  p.id, p.business_name, p.bio, p.tier, p.rating_avg::text AS rating_avg, p.rating_count,
  coalesce((SELECT array_agg(s.name_fr ORDER BY s.name_fr) FROM artisan.artisan_specialties x JOIN artisan.specialties s ON s.id = x.specialty_id WHERE x.artisan_id = p.id), '{}') AS trades,
  coalesce((SELECT array_agg(s.code ORDER BY s.name_fr) FROM artisan.artisan_specialties x JOIN artisan.specialties s ON s.id = x.specialty_id WHERE x.artisan_id = p.id), '{}') AS trade_codes,
  coalesce((SELECT array_agg(DISTINCT a.wilaya_code ORDER BY a.wilaya_code) FROM artisan.service_areas a WHERE a.artisan_id = p.id), '{}') AS wilayas`;

interface CardRow {
  id: string; business_name: string; bio: string | null; tier: 'STANDARD' | 'PREMIUM'; rating_avg: string; rating_count: number;
  trades: string[]; trade_codes: string[]; wilayas: number[];
}

const toCard = (r: CardRow): MobileServices.ArtisanCard => ({
  artisanId: r.id,
  businessName: r.business_name,
  bio: r.bio,
  tier: r.tier,
  ratingAvg: Number(r.rating_avg).toFixed(1),
  ratingCount: r.rating_count,
  trades: r.trades,
  tradeCodes: r.trade_codes,
  wilayas: r.wilayas.map(Number),
});
