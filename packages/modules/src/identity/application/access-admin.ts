import { Injectable } from '@nestjs/common';
import type { Access, Page } from '@erp/contracts';
import { AppError, requireUserId, type RequestContext } from '@erp/kernel';
import { sql } from 'kysely';
import { assertAllowed, decodeCursor, encodeCursor, likePattern, notFound, type TxContext, UnitOfWork } from '../../platform';
import { PasswordHasher } from '../infrastructure/passwords';
import { RevocationList } from './revocation-list';

function companyOf(ctx: RequestContext): string {
  if (!ctx.companyId) throw new AppError('COMPANY_REQUIRED');
  return ctx.companyId;
}

interface ScopeInput {
  branchId?: string | undefined;
  storeId?: string | undefined;
  warehouseId?: string | undefined;
}

/**
 * Administration des accès : comptes, rôles, affectations à périmètre, sessions.
 * Garde-fous du cadrage (§3) :
 *  - personne ne s'octroie ni n'octroie un droit qu'il n'a pas lui-même ;
 *  - personne ne modifie ses propres rôles ni son propre compte ;
 *  - les rôles système sont en lecture seule (on les duplique pour les adapter).
 * Chaque changement de droit incrémente permissions_version (trigger) et passe au journal d'audit.
 */
@Injectable()
export class AccessAdmin {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly hasher: PasswordHasher,
    private readonly revocations: RevocationList,
  ) {}

  // ------------------------------------------------------------------ utilisateurs

  listUsers(ctx: RequestContext, query: Access.UserListQuery): Promise<Page<Access.UserSummary>> {
    const companyId = companyOf(ctx);
    const after = decodeCursor(query.cursor, 2);
    return this.uow.read(ctx, async (db) => {
      const pattern = query.search ? likePattern(query.search) : null;
      const rows = await sql<UserRow>`
        SELECT u.id, u.email::text AS email, u.phone, u.status, u.locale, u.mfa_enabled, u.pos_pin_hash IS NOT NULL AS has_pin,
               u.last_login_at, u.created_at,
               coalesce(array_agg(DISTINCT r.name) FILTER (WHERE r.id IS NOT NULL AND (a.valid_until IS NULL OR a.valid_until > now())), '{}') AS roles
        FROM core.users u
        JOIN core.user_role_assignments a ON a.user_id = u.id AND a.company_id = ${companyId}::uuid
        LEFT JOIN core.roles r ON r.id = a.role_id
        WHERE true
          ${query.status ? sql`AND u.status = ${query.status}` : sql``}
          ${query.roleId ? sql`AND EXISTS (SELECT 1 FROM core.user_role_assignments x WHERE x.user_id = u.id AND x.role_id = ${query.roleId}::uuid)` : sql``}
          ${pattern ? sql`AND (u.email::text ILIKE ${pattern} OR u.phone ILIKE ${pattern})` : sql``}
          ${after ? sql`AND (u.created_at, u.id) < (${after[0]}::timestamptz, ${after[1]}::uuid)` : sql``}
        GROUP BY u.id
        ORDER BY u.created_at DESC, u.id DESC
        LIMIT ${query.limit + 1}`.execute(db);
      const page = rows.rows.slice(0, query.limit);
      const last = page[page.length - 1];
      return {
        items: page.map(toUserSummary),
        nextCursor: rows.rows.length > query.limit && last ? encodeCursor([last.created_at.toISOString(), last.id]) : null,
      };
    });
  }

  getUser(ctx: RequestContext, id: string): Promise<Access.UserDetail> {
    const companyId = companyOf(ctx);
    return this.uow.read(ctx, async (db) => {
      const rows = await sql<UserRow>`
        SELECT u.id, u.email::text AS email, u.phone, u.status, u.locale, u.mfa_enabled, u.pos_pin_hash IS NOT NULL AS has_pin,
               u.last_login_at, u.created_at,
               coalesce(array_agg(DISTINCT r.name) FILTER (WHERE r.id IS NOT NULL AND (a.valid_until IS NULL OR a.valid_until > now())), '{}') AS roles
        FROM core.users u
        JOIN core.user_role_assignments a ON a.user_id = u.id AND a.company_id = ${companyId}::uuid
        LEFT JOIN core.roles r ON r.id = a.role_id
        WHERE u.id = ${id}::uuid
        GROUP BY u.id`.execute(db);
      const user = rows.rows[0];
      if (!user) throw notFound('user');

      const assignments = await this.assignmentsOf(db, id);
      const sessions = await db
        .selectFrom('core.sessions as s')
        .leftJoin('core.devices as d', 'd.id', 's.device_id')
        .select(['s.id', 's.audience', sql<string | null>`host(s.ip)`.as('ip'), 's.user_agent', 'd.device_uid', 'd.platform', 's.created_at', 's.expires_at'])
        .where('s.user_id', '=', id)
        .where('s.revoked_at', 'is', null)
        .where('s.expires_at', '>', sql<Date>`now()`)
        .where('s.rotated_at', 'is', null)
        .orderBy('s.created_at', 'desc')
        .limit(50)
        .execute();
      const devices = await db
        .selectFrom('core.devices')
        .select(['id', 'device_uid', 'platform', 'app_version', 'last_seen_at', 'revoked_at'])
        .where('user_id', '=', id)
        .orderBy('created_at', 'desc')
        .execute();
      return {
        ...toUserSummary(user),
        assignments,
        sessions: sessions.map((s) => ({
          id: s.id,
          audience: s.audience,
          ip: s.ip,
          userAgent: s.user_agent,
          deviceUid: s.device_uid,
          devicePlatform: s.platform,
          createdAt: s.created_at.toISOString(),
          expiresAt: s.expires_at.toISOString(),
        })),
        devices: devices.map((d) => ({
          id: d.id,
          deviceUid: d.device_uid,
          platform: d.platform,
          appVersion: d.app_version,
          lastSeenAt: d.last_seen_at?.toISOString() ?? null,
          revokedAt: d.revoked_at?.toISOString() ?? null,
        })),
      };
    });
  }

  async createUser(ctx: RequestContext, body: Access.CreateUserBody): Promise<{ id: string }> {
    const companyId = companyOf(ctx);
    const actorId = requireUserId(ctx);
    const passwordHash = await this.hasher.hash(body.password);
    return this.uow.run(ctx, { reason: 'Création d’un compte utilisateur' }, async (tx) => {
      await this.assertCanGrantRole(tx, body.roleId);
      const scope = await this.resolveScope(tx, body);
      assertAllowed(ctx, 'users.manage', scope.branchId ? { branchId: scope.branchId } : {});
      const user = await tx.db
        .insertInto('core.users')
        .values({ email: body.email?.toLowerCase() ?? null, phone: body.phone ?? null, password_hash: passwordHash, status: 'ACTIVE', locale: body.locale })
        .returning('id')
        .executeTakeFirstOrThrow();
      await tx.db
        .insertInto('core.user_role_assignments')
        .values({ user_id: user.id, role_id: body.roleId, company_id: companyId, branch_id: scope.branchId, store_id: scope.storeId, warehouse_id: scope.warehouseId, assigned_by: actorId })
        .execute();
      return { id: user.id };
    });
  }

  async updateUser(ctx: RequestContext, id: string, body: Access.UpdateUserBody): Promise<void> {
    const actorId = requireUserId(ctx);
    if (id === actorId) throw new AppError('SEGREGATION_OF_DUTIES', 'Vous ne pouvez pas modifier votre propre compte');
    const revoked = await this.uow.run(ctx, { reason: body.status ? `Statut du compte : ${body.status}` : 'Modification du compte' }, async (tx) => {
      await this.assertMember(tx, id);
      await tx.db
        .updateTable('core.users')
        .set({ ...(body.status !== undefined && { status: body.status }), ...(body.locale !== undefined && { locale: body.locale }) })
        .where('id', '=', id)
        .execute();
      return body.status && body.status !== 'ACTIVE' ? this.revokeAll(tx, id) : [];
    });
    await this.revocations.revoke(revoked);
  }

  async resetPassword(ctx: RequestContext, id: string, password: string): Promise<void> {
    const actorId = requireUserId(ctx);
    if (id === actorId) throw new AppError('SEGREGATION_OF_DUTIES', 'Changez votre propre mot de passe depuis votre profil');
    const hash = await this.hasher.hash(password);
    const revoked = await this.uow.run(ctx, { reason: 'Réinitialisation du mot de passe par un administrateur' }, async (tx) => {
      await this.assertMember(tx, id);
      await tx.db.updateTable('core.users').set({ password_hash: hash }).where('id', '=', id).execute();
      const ids = await this.revokeAll(tx, id);
      await tx.db
        .insertInto('audit.security_events')
        .values({ user_id: id, type: 'PASSWORD_RESET', severity: 'MEDIUM', details: JSON.stringify({ by: actorId, requestId: ctx.requestId }) })
        .execute();
      return ids;
    });
    await this.revocations.revoke(revoked);
  }

  async setPin(ctx: RequestContext, id: string, pin: string): Promise<void> {
    const hash = await this.hasher.hash(pin);
    await this.uow.run(ctx, { reason: 'Définition du PIN caissier' }, async (tx) => {
      await this.assertMember(tx, id);
      await tx.db.updateTable('core.users').set({ pos_pin_hash: hash }).where('id', '=', id).execute();
    });
  }

  // ------------------------------------------------------------------ affectations

  addAssignment(ctx: RequestContext, userId: string, body: Access.CreateAssignmentBody): Promise<Access.Assignment[]> {
    const companyId = companyOf(ctx);
    const actorId = requireUserId(ctx);
    if (userId === actorId) throw new AppError('SEGREGATION_OF_DUTIES', 'Vous ne pouvez pas modifier vos propres rôles');
    return this.uow.run(ctx, { reason: 'Attribution d’un rôle' }, async (tx) => {
      await this.assertMember(tx, userId);
      await this.assertCanGrantRole(tx, body.roleId);
      const scope = await this.resolveScope(tx, body);
      assertAllowed(ctx, 'users.manage', scope.branchId ? { branchId: scope.branchId } : {});
      await tx.db
        .insertInto('core.user_role_assignments')
        .values({
          user_id: userId,
          role_id: body.roleId,
          company_id: companyId,
          branch_id: scope.branchId,
          store_id: scope.storeId,
          warehouse_id: scope.warehouseId,
          valid_until: body.validUntil ? new Date(body.validUntil) : null,
          assigned_by: actorId,
        })
        .execute();
      return this.assignmentsOf(tx.db, userId);
    });
  }

  /** Retrait d'un rôle : l'affectation est close (valid_until = maintenant), jamais supprimée. */
  endAssignment(ctx: RequestContext, userId: string, assignmentId: string): Promise<Access.Assignment[]> {
    const actorId = requireUserId(ctx);
    if (userId === actorId) throw new AppError('SEGREGATION_OF_DUTIES', 'Vous ne pouvez pas modifier vos propres rôles');
    return this.uow.run(ctx, { reason: 'Retrait d’un rôle' }, async (tx) => {
      const r = await tx.db
        .updateTable('core.user_role_assignments')
        .set({ valid_until: sql<Date>`now()` })
        .where('id', '=', assignmentId)
        .where('user_id', '=', userId)
        .where((eb) => eb.or([eb('valid_until', 'is', null), eb('valid_until', '>', sql<Date>`now()`)]))
        .executeTakeFirst();
      if (!r.numUpdatedRows) throw notFound('assignment');
      return this.assignmentsOf(tx.db, userId);
    });
  }

  // ------------------------------------------------------------------ sessions et appareils

  async revokeSession(ctx: RequestContext, userId: string, sessionId: string): Promise<void> {
    const ids = await this.uow.run(ctx, { reason: 'Révocation d’une session' }, async (tx) => {
      await this.assertMember(tx, userId);
      const s = await tx.db.selectFrom('core.sessions').select('family_id').where('id', '=', sessionId).where('user_id', '=', userId).executeTakeFirst();
      if (!s) throw notFound('session');
      await tx.db.updateTable('core.sessions').set({ revoked_at: sql<Date>`now()` }).where('family_id', '=', s.family_id).where('revoked_at', 'is', null).execute();
      const family = await tx.db.selectFrom('core.sessions').select('id').where('family_id', '=', s.family_id).execute();
      return family.map((f) => f.id);
    });
    await this.revocations.revoke(ids);
  }

  /** Révocation d'un appareil : ses sessions tombent, ses données locales sont effacées à la prochaine connexion. */
  async revokeDevice(ctx: RequestContext, userId: string, deviceId: string): Promise<void> {
    const ids = await this.uow.run(ctx, { reason: 'Révocation d’un appareil' }, async (tx) => {
      await this.assertMember(tx, userId);
      const r = await tx.db
        .updateTable('core.devices')
        .set({ revoked_at: sql<Date>`now()` })
        .where('id', '=', deviceId)
        .where('user_id', '=', userId)
        .where('revoked_at', 'is', null)
        .executeTakeFirst();
      if (!r.numUpdatedRows) throw notFound('device');
      const sessions = await tx.db
        .updateTable('core.sessions')
        .set({ revoked_at: sql<Date>`now()` })
        .where('device_id', '=', deviceId)
        .where('revoked_at', 'is', null)
        .returning('id')
        .execute();
      return sessions.map((s) => s.id);
    });
    await this.revocations.revoke(ids);
  }

  // ------------------------------------------------------------------ rôles et permissions

  permissions(ctx: RequestContext): Promise<Access.Permission[]> {
    return this.uow.read(ctx, async (db) => {
      const rows = await db.selectFrom('core.permissions').select(['id', 'code', 'module', 'action', 'is_sensitive', 'description']).orderBy('module').orderBy('code').execute();
      return rows.map((p) => ({ id: p.id, code: p.code, module: p.module, action: p.action, isSensitive: p.is_sensitive, description: p.description }));
    });
  }

  roles(ctx: RequestContext): Promise<Access.Role[]> {
    const companyId = companyOf(ctx);
    return this.uow.read(ctx, async (db) => {
      const rows = await sql<{ id: string; code: string; name: string; audience: string; is_system: boolean; company_id: string | null; user_count: string; codes: string[] }>`
        SELECT r.id, r.code, r.name, r.audience, r.is_system, r.company_id,
               (SELECT count(DISTINCT a.user_id) FROM core.user_role_assignments a
                 WHERE a.role_id = r.id AND a.company_id = ${companyId}::uuid AND (a.valid_until IS NULL OR a.valid_until > now())) AS user_count,
               coalesce((SELECT array_agg(p.code ORDER BY p.code) FROM core.role_permissions rp JOIN core.permissions p ON p.id = rp.permission_id
                          WHERE rp.role_id = r.id), '{}') AS codes
        FROM core.roles r
        ORDER BY r.company_id NULLS FIRST, r.name`.execute(db);
      return rows.rows.map((r) => ({
        id: r.id,
        code: r.code,
        name: r.name,
        audience: r.audience,
        isSystem: r.is_system || r.company_id === null,
        userCount: Number(r.user_count),
        permissionCodes: r.codes,
      }));
    });
  }

  createRole(ctx: RequestContext, body: Access.CreateRoleBody): Promise<{ id: string }> {
    const companyId = companyOf(ctx);
    return this.uow.run(ctx, { reason: `Création du rôle ${body.code}` }, async (tx) => {
      const role = await tx.db
        .insertInto('core.roles')
        .values({ company_id: companyId, code: body.code, name: body.name, audience: 'ERP', is_system: false })
        .returning('id')
        .executeTakeFirstOrThrow();
      if (body.copyFromRoleId) {
        await this.assertCanGrantRole(tx, body.copyFromRoleId);
        await sql`INSERT INTO core.role_permissions (role_id, permission_id)
                  SELECT ${role.id}::uuid, permission_id FROM core.role_permissions WHERE role_id = ${body.copyFromRoleId}::uuid`.execute(tx.db);
      }
      return { id: role.id };
    });
  }

  setRolePermissions(ctx: RequestContext, roleId: string, body: Access.SetRolePermissionsBody): Promise<Access.Role> {
    return this.uow.run(ctx, { reason: body.reason }, async (tx) => {
      const role = await tx.db.selectFrom('core.roles').select(['id', 'company_id', 'is_system']).where('id', '=', roleId).executeTakeFirst();
      if (!role) throw notFound('role');
      if (role.is_system || role.company_id === null) {
        throw new AppError('BUSINESS_RULE_VIOLATED', 'Rôle système en lecture seule : dupliquez-le pour l’adapter');
      }
      const own = new Set(tx.ctx.grants.permissions());
      const wanted = [...new Set(body.permissionCodes)];
      const beyond = wanted.filter((c) => !own.has(c));
      if (beyond.length) throw new AppError('FORBIDDEN', 'Vous ne pouvez pas accorder un droit que vous n’avez pas', { permissions: beyond });
      const known = await tx.db.selectFrom('core.permissions').select(['id', 'code']).where('code', 'in', wanted.length ? wanted : ['-']).execute();
      if (known.length !== wanted.length) throw new AppError('INVALID_REFERENCE', 'Permission inconnue');
      await tx.db.deleteFrom('core.role_permissions').where('role_id', '=', roleId).execute();
      if (known.length) await tx.db.insertInto('core.role_permissions').values(known.map((p) => ({ role_id: roleId, permission_id: p.id }))).execute();
      const roles = await this.rolesIn(tx, [roleId]);
      return roles[0]!;
    });
  }

  // ------------------------------------------------------------------ outils

  private async rolesIn(tx: TxContext, ids: string[]): Promise<Access.Role[]> {
    const rows = await sql<{ id: string; code: string; name: string; audience: string; is_system: boolean; company_id: string | null; codes: string[] }>`
      SELECT r.id, r.code, r.name, r.audience, r.is_system, r.company_id,
             coalesce((SELECT array_agg(p.code ORDER BY p.code) FROM core.role_permissions rp JOIN core.permissions p ON p.id = rp.permission_id WHERE rp.role_id = r.id), '{}') AS codes
      FROM core.roles r WHERE r.id = ANY (${ids}::uuid[])`.execute(tx.db);
    return rows.rows.map((r) => ({ id: r.id, code: r.code, name: r.name, audience: r.audience, isSystem: r.is_system || r.company_id === null, userCount: 0, permissionCodes: r.codes }));
  }

  /** Un rôle n'est attribuable que si toutes ses permissions sont détenues par l'auteur. */
  private async assertCanGrantRole(tx: TxContext, roleId: string): Promise<void> {
    const role = await this.rolesIn(tx, [roleId]);
    if (!role[0]) throw new AppError('INVALID_REFERENCE', 'Rôle inconnu', { roleId });
    const own = new Set(tx.ctx.grants.permissions());
    const beyond = role[0].permissionCodes.filter((c) => !own.has(c));
    if (beyond.length) throw new AppError('FORBIDDEN', 'Ce rôle contient des droits que vous n’avez pas', { permissions: beyond });
  }

  /** Le périmètre le plus fin l'emporte ; un magasin ou un entrepôt porte aussi son agence. */
  private async resolveScope(tx: TxContext, input: ScopeInput): Promise<{ branchId: string | null; storeId: string | null; warehouseId: string | null }> {
    if (input.storeId) {
      const s = await tx.db.selectFrom('core.stores').select(['id', 'branch_id']).where('id', '=', input.storeId).executeTakeFirst();
      if (!s) throw new AppError('INVALID_REFERENCE', 'Magasin inconnu');
      return { branchId: s.branch_id, storeId: s.id, warehouseId: null };
    }
    if (input.warehouseId) {
      const w = await tx.db.selectFrom('core.warehouses').select(['id', 'branch_id']).where('id', '=', input.warehouseId).executeTakeFirst();
      if (!w) throw new AppError('INVALID_REFERENCE', 'Entrepôt inconnu');
      return { branchId: w.branch_id, storeId: null, warehouseId: w.id };
    }
    if (input.branchId) {
      const b = await tx.db.selectFrom('core.branches').select('id').where('id', '=', input.branchId).executeTakeFirst();
      if (!b) throw new AppError('INVALID_REFERENCE', 'Agence inconnue');
      return { branchId: b.id, storeId: null, warehouseId: null };
    }
    return { branchId: null, storeId: null, warehouseId: null };
  }

  private async assertMember(tx: TxContext, userId: string): Promise<void> {
    const member = await tx.db
      .selectFrom('core.user_role_assignments')
      .select('id')
      .where('user_id', '=', userId)
      .where('company_id', '=', companyOf(tx.ctx))
      .limit(1)
      .executeTakeFirst();
    if (!member) throw notFound('user');
  }

  private async revokeAll(tx: TxContext, userId: string): Promise<string[]> {
    const revoked = await tx.db
      .updateTable('core.sessions')
      .set({ revoked_at: sql<Date>`now()` })
      .where('user_id', '=', userId)
      .where('revoked_at', 'is', null)
      .returning('id')
      .execute();
    return revoked.map((r) => r.id);
  }

  private async assignmentsOf(db: TxContext['db'], userId: string): Promise<Access.Assignment[]> {
    const rows = await db
      .selectFrom('core.user_role_assignments as a')
      .innerJoin('core.roles as r', 'r.id', 'a.role_id')
      .leftJoin('core.branches as b', 'b.id', 'a.branch_id')
      .leftJoin('core.stores as s', 's.id', 'a.store_id')
      .leftJoin('core.warehouses as w', 'w.id', 'a.warehouse_id')
      .select([
        'a.id', 'a.role_id', 'r.code as role_code', 'r.name as role_name', 'a.branch_id', 'b.name as branch_name', 'a.store_id', 's.name as store_name',
        'a.warehouse_id', 'w.name as warehouse_name', 'a.valid_from', 'a.valid_until',
      ])
      .where('a.user_id', '=', userId)
      .orderBy('a.valid_from', 'desc')
      .execute();
    const now = Date.now();
    return rows.map((a) => ({
      id: a.id,
      roleId: a.role_id,
      roleCode: a.role_code,
      roleName: a.role_name,
      branchId: a.branch_id,
      branchName: a.branch_name,
      storeId: a.store_id,
      storeName: a.store_name,
      warehouseId: a.warehouse_id,
      warehouseName: a.warehouse_name,
      validFrom: a.valid_from.toISOString(),
      validUntil: a.valid_until?.toISOString() ?? null,
      active: a.valid_from.getTime() <= now && (!a.valid_until || a.valid_until.getTime() > now),
    }));
  }
}

interface UserRow {
  id: string;
  email: string | null;
  phone: string | null;
  status: string;
  locale: string;
  mfa_enabled: boolean;
  has_pin: boolean;
  last_login_at: Date | null;
  created_at: Date;
  roles: string[];
}

function toUserSummary(u: UserRow): Access.UserSummary {
  return {
    id: u.id,
    email: u.email,
    phone: u.phone,
    displayName: u.email ?? u.phone ?? u.id,
    status: u.status as Access.UserSummary['status'],
    locale: u.locale,
    mfaEnabled: u.mfa_enabled,
    hasPin: u.has_pin,
    lastLoginAt: u.last_login_at?.toISOString() ?? null,
    roles: u.roles,
    createdAt: u.created_at.toISOString(),
  };
}
