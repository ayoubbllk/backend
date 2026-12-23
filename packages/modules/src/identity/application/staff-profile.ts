import { Injectable } from '@nestjs/common';
import type { Auth } from '@erp/contracts';
import { type RequestContext, requireUserId } from '@erp/kernel';
import { sql } from 'kysely';
import { notFound, UnitOfWork } from '../../platform';

/**
 * Profil du personnel connecté à l'application mobile : nom, contact et rôles
 * MOBILE de la société (l'application ouvre l'espace distributeur ou entreprise).
 */
@Injectable()
export class StaffProfiles {
  constructor(private readonly uow: UnitOfWork) {}

  profile(ctx: RequestContext): Promise<Auth.StaffProfile> {
    const userId = requireUserId(ctx);
    return this.uow.read(ctx, async (db) => {
      const user = (
        await sql<{ email: string | null; phone: string | null; invited_name: string | null; distributor_name: string | null }>`
          SELECT u.email::text AS email, u.phone,
                 -- Nom du salarié (fiche RH) d'un distributeur : celui de son portefeuille.
                 (SELECT regexp_replace(a.name, '^Portefeuille[[:space:]]+', '')
                  FROM distribution.distributors d JOIN finance.cash_accounts a ON a.id = d.wallet_account_id
                  WHERE d.id = distribution.distributor_of_user(u.id)) AS distributor_name,
                 (SELECT v.payload->>'displayName' FROM core.verification_codes v
                  WHERE v.user_id = u.id AND v.purpose = 'INVITATION'
                  ORDER BY v.created_at DESC LIMIT 1) AS invited_name
          FROM core.users u WHERE u.id = ${userId}::uuid`.execute(db)
      ).rows[0];
      if (!user) throw notFound('user');
      const roles = await sql<{ code: string }>`
        SELECT DISTINCT r.code FROM core.user_role_assignments a JOIN core.roles r ON r.id = a.role_id
        WHERE a.user_id = ${userId}::uuid AND a.company_id = ${ctx.companyId}::uuid AND r.audience = 'MOBILE'
        ORDER BY r.code`.execute(db);
      return {
        userId,
        displayName: user.distributor_name ?? user.invited_name ?? user.email?.split('@')[0] ?? '',
        email: user.email,
        phone: user.phone,
        roles: roles.rows.map((r) => r.code),
      };
    });
  }
}
