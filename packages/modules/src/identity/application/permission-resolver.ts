import { Injectable } from '@nestjs/common';
import { type Audience, Grants, type PermissionGrant, type Surface } from '@erp/kernel';
import { sql } from 'kysely';
import { Cache, Database } from '../../platform';
import { ROLE_AUDIENCE } from '../identity.options';

export interface UserAccessState {
  readonly status: string;
  readonly permissionsVersion: number;
  readonly locale: 'fr' | 'ar' | 'en';
}

const PERMISSIONS_TTL_SECONDS = 30 * 60;

/**
 * Résout les droits effectifs à chaque requête. Les permissions ne sont jamais
 * dans le jeton : cache `perm:{user}:{company}:{audience}:{pv}`, sinon requête
 * sur core.user_grants. La version courante `pv` et le statut du compte sont
 * relus à chaque requête (lecture par clé primaire) : un changement de rôle ou
 * un blocage s'applique dès la requête suivante.
 */
@Injectable()
export class PermissionResolver {
  constructor(
    private readonly database: Database,
    private readonly cache: Cache,
  ) {}

  async accessState(userId: string, surface: Surface): Promise<UserAccessState | null> {
    const row = await this.database
      .forSurface(surface)
      .selectFrom('core.users')
      .select(['status', 'permissions_version', 'locale'])
      .where('id', '=', userId)
      .executeTakeFirst();
    if (!row) return null;
    return { status: row.status, permissionsVersion: row.permissions_version, locale: row.locale as UserAccessState['locale'] };
  }

  async grants(userId: string, companyId: string, audience: Audience, permissionsVersion: number, surface: Surface): Promise<Grants> {
    const key = `perm:${userId}:${companyId}:${audience}:${permissionsVersion}`;
    const cached = await this.cache.get(key);
    if (cached) {
      return Grants.of(JSON.parse(cached) as PermissionGrant[]);
    }
    const result = await sql<{ permission: string; branch_id: string | null; store_id: string | null; warehouse_id: string | null }>`
      SELECT permission, branch_id, store_id, warehouse_id
      FROM core.user_grants(${userId}::uuid, ${companyId}::uuid, ${ROLE_AUDIENCE[audience]})`.execute(this.database.forSurface(surface));
    const list: PermissionGrant[] = result.rows.map((r) => ({
      permission: r.permission,
      branchId: r.branch_id,
      storeId: r.store_id,
      warehouseId: r.warehouse_id,
    }));
    await this.cache.set(key, JSON.stringify(list), PERMISSIONS_TTL_SECONDS);
    return Grants.of(list);
  }
}
