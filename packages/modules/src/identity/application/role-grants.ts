import { Injectable } from '@nestjs/common';
import { AppError } from '@erp/kernel';
import type { TxContext } from '../../platform';

export interface RoleGrant {
  readonly userId: string;
  /** Rôle système (company_id NULL) ou propre à la société de la transaction. */
  readonly roleCode: string;
  /** Auteur : jamais le titulaire lui-même (ck_ura_no_self_assign). */
  readonly assignedBy: string;
  /** Origine, pour le journal de sécurité (ex. 'artisan-verification'). */
  readonly via: string;
}

/**
 * Attribution d'un rôle à l'échelle de la société, dans la transaction de
 * l'appelant (ex. validation d'un artisan). Les jetons déjà émis rechargent leurs
 * droits à la requête suivante. Sans effet si le rôle est déjà attribué.
 */
@Injectable()
export class RoleGrants {
  async grant(tx: TxContext, grant: RoleGrant): Promise<void> {
    const companyId = tx.ctx.companyId;
    if (!companyId) throw new AppError('COMPANY_REQUIRED');
    const role = await tx.db
      .selectFrom('core.roles')
      .select(['id', 'code'])
      .where('code', '=', grant.roleCode)
      .where((eb) => eb.or([eb('company_id', 'is', null), eb('company_id', '=', companyId)]))
      .executeTakeFirst();
    if (!role) throw new AppError('CONFIG_MISSING', `Rôle ${grant.roleCode} absent`, { setting: 'core.roles' });

    const already = await tx.db
      .selectFrom('core.user_role_assignments')
      .select('id')
      .where('user_id', '=', grant.userId)
      .where('role_id', '=', role.id)
      .where('company_id', '=', companyId)
      .where('branch_id', 'is', null)
      .executeTakeFirst();
    if (already) return;

    await tx.db
      .insertInto('core.user_role_assignments')
      .values({ user_id: grant.userId, role_id: role.id, company_id: companyId, assigned_by: grant.assignedBy })
      .execute();
    await tx.db
      .updateTable('core.users')
      .set((eb) => ({ permissions_version: eb('permissions_version', '+', 1) }))
      .where('id', '=', grant.userId)
      .execute();
    await tx.db
      .insertInto('audit.security_events')
      .values({
        user_id: grant.userId,
        type: 'ROLE_GRANTED',
        severity: 'MEDIUM',
        details: JSON.stringify({ role: role.code, via: grant.via, by: grant.assignedBy, requestId: tx.ctx.requestId }),
      })
      .execute();
  }
}
