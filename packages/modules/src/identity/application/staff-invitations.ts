import { Injectable } from '@nestjs/common';
import type { Auth } from '@erp/contracts';
import { AppError, type Locale, newId, type RequestContext, type ScopeTarget } from '@erp/kernel';
import { sql } from 'kysely';
import { Cache, type TraceInfo, type TxContext, UnitOfWork } from '../../platform';
import { PasswordHasher } from '../infrastructure/passwords';
import { VerificationMailer } from '../infrastructure/verification-mailer';
import { anonymousContext } from './contexts';
import { consumeCode, issueCode } from './verification-store';

const PURPOSE = 'INVITATION';
/** Un employé n'ouvre pas forcément ses e-mails dans les 10 minutes : 72 h. */
export const INVITATION_TTL_SECONDS = 72 * 3600;
/** Rôles qui ne s'obtiennent pas par invitation : le client et l'artisan s'inscrivent eux-mêmes. */
const NOT_INVITABLE = ['CUSTOMER', 'ARTISAN'];
const ACCEPT_LIMIT = 10;
const WINDOW_SECONDS = 15 * 60;

export interface AcceptInvitationCommand extends Auth.AcceptInvitationBody {
  readonly ip: string;
}

interface InvitationPayload {
  readonly displayName: string;
  readonly invitedBy: string;
}

type AcceptOutcome = { readonly kind: 'OK' } | { readonly kind: 'INVALID' } | { readonly kind: 'EXPIRED' };

/**
 * Invitation des employés (distributeur, admin entreprise, caissier…).
 *
 * 1. invite : l'admin (permission users.manage) crée le compte depuis l'ERP. Le
 *    compte est PENDING, le rôle est déjà attribué, un code part par e-mail.
 *    Compte déjà actif (ex. un client qui devient distributeur) : le rôle est
 *    ajouté, pas d'e-mail.
 * 2. accept : l'invité saisit le code et choisit son mot de passe (application ou
 *    ERP), le compte devient ACTIVE ; il se connecte ensuite avec /auth/login.
 *
 * Anti-escalade : voir missingPermissions (pouvoir d'administration et super admin).
 */
@Injectable()
export class StaffInvitations {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly cache: Cache,
    private readonly hasher: PasswordHasher,
    private readonly mailer: VerificationMailer,
  ) {}

  async invite(ctx: RequestContext, body: Auth.InviteStaffBody): Promise<Auth.InvitationResponse> {
    if (ctx.actor.kind !== 'user' || !ctx.companyId) throw new AppError('FORBIDDEN');
    const inviterId = ctx.actor.userId;
    if (NOT_INVITABLE.includes(body.roleCode)) {
      throw new AppError('BUSINESS_RULE_VIOLATED', 'Les clients et artisans créent eux-mêmes leur compte');
    }
    if ((body.storeId || body.warehouseId) && !body.branchId) {
      throw new AppError('VALIDATION_FAILED', 'Agence requise pour un magasin ou un entrepôt', {
        errors: [{ path: 'body.branchId', message: 'Obligatoire avec storeId ou warehouseId', code: 'required' }],
      });
    }
    if (body.storeId && body.warehouseId) {
      throw new AppError('VALIDATION_FAILED', 'Un seul site : magasin ou entrepôt', {
        errors: [{ path: 'body.warehouseId', message: 'Pas en même temps que storeId', code: 'invalid' }],
      });
    }

    await this.assertNoEscalation(ctx, body);

    const result = await this.uow.run(ctx, { reason: `Invitation ${body.roleCode}` }, async (tx) => {
      const role = await this.loadRole(tx, body.roleCode);
      await this.assertSites(tx, body);

      const existing = await tx.db
        .selectFrom('core.users')
        .select(['id', 'status', 'locale'])
        .where('email', '=', body.email)
        .forUpdate()
        .executeTakeFirst();
      if (existing && existing.id === inviterId) throw new AppError('BUSINESS_RULE_VIOLATED', 'Impossible de s’inviter soi-même');
      if (existing && (existing.status === 'LOCKED' || existing.status === 'DISABLED')) {
        throw new AppError('CONFLICT', 'Compte bloqué : le débloquer avant de lui donner un rôle');
      }

      let userId: string;
      if (existing) {
        userId = existing.id;
      } else {
        userId = newId();
        await tx.db
          .insertInto('core.users')
          .values({
            id: userId,
            email: body.email,
            phone: body.phone ?? null,
            // Empreinte invalide : aucune connexion possible avant l'acceptation.
            password_hash: '!invited',
            status: 'PENDING',
            locale: body.locale,
          })
          .execute();
      }

      await this.grantRole(tx, userId, role, body, inviterId);

      if (existing?.status === 'ACTIVE') return { userId, code: null, locale: existing.locale as Locale };
      const payload: InvitationPayload = { displayName: body.displayName, invitedBy: inviterId };
      const code = await issueCode(tx, userId, PURPOSE, payload, null, INVITATION_TTL_SECONDS);
      return { userId, code, locale: body.locale };
    });

    // Après le COMMIT : jamais de code envoyé pour une transaction annulée.
    if (!result.code) return { userId: result.userId, status: 'ROLE_ADDED', expiresIn: null };
    await this.mailer.send({
      to: body.email,
      locale: result.locale,
      kind: 'CODE',
      purpose: PURPOSE,
      code: result.code,
      displayName: body.displayName,
      expiresInMinutes: INVITATION_TTL_SECONDS / 60,
    });
    return { userId: result.userId, status: 'INVITED', expiresIn: INVITATION_TTL_SECONDS };
  }

  async accept(cmd: AcceptInvitationCommand, trace: TraceInfo): Promise<void> {
    const hits = await this.cache.slidingWindowHit(`invite:accept:${cmd.email}`, WINDOW_SECONDS);
    if (hits !== null && hits > ACCEPT_LIMIT) throw new AppError('RATE_LIMITED', undefined, { retryAfterSeconds: WINDOW_SECONDS });
    // Hors transaction : le hachage ne tient jamais une connexion ouverte.
    const passwordHash = await this.hasher.hash(cmd.password);
    // core.users et core.verification_codes ne sont pas cloisonnés par société.
    const ctx: RequestContext = { ...anonymousContext(trace, 'MOBILE'), actor: { kind: 'system', job: 'staff-invitation' } };

    // Un code faux doit consommer un essai : l'échec est rendu APRÈS le COMMIT.
    const outcome = await this.uow.run(ctx, {}, async (tx): Promise<AcceptOutcome> => {
      const user = await tx.db
        .selectFrom('core.users')
        .select(['id', 'status'])
        .where('email', '=', cmd.email)
        .forUpdate()
        .executeTakeFirst();
      if (!user || user.status !== 'PENDING') return { kind: 'INVALID' };

      const result = await consumeCode(tx, user.id, PURPOSE, cmd.code);
      if (result.check !== 'OK') return { kind: result.check };

      await tx.db.updateTable('core.users').set({ password_hash: passwordHash, status: 'ACTIVE' }).where('id', '=', user.id).execute();
      // Une inscription boutique commencée avec la même adresse n'a plus d'objet.
      await tx.db
        .updateTable('core.verification_codes')
        .set({ consumed_at: sql<Date>`now()` })
        .where('user_id', '=', user.id)
        .where('consumed_at', 'is', null)
        .execute();
      return { kind: 'OK' };
    });

    if (outcome.kind === 'INVALID') throw new AppError('VERIFICATION_CODE_INVALID');
    if (outcome.kind === 'EXPIRED') throw new AppError('VERIFICATION_CODE_EXPIRED');
    await this.cache.del(`invite:accept:${cmd.email}`);
  }

  /** Rôle système (company_id NULL) ou propre à la société ; la RLS cache ceux des autres sociétés. */
  private async loadRole(tx: TxContext, code: string): Promise<{ id: string; code: string }> {
    const role = await tx.db
      .selectFrom('core.roles')
      .select(['id', 'code'])
      .where('code', '=', code)
      .where((eb) => eb.or([eb('company_id', 'is', null), eb('company_id', '=', tx.ctx.companyId!)]))
      // Le rôle propre à la société passe avant le rôle système de même code.
      .orderBy(sql`company_id is null`)
      .executeTakeFirst();
    if (!role) throw new AppError('INVALID_REFERENCE', 'Rôle inconnu', { field: 'roleCode' });
    return role;
  }

  /** Le magasin ou l'entrepôt doit appartenir à l'agence indiquée (la RLS garantit la société). */
  private async assertSites(tx: TxContext, body: Auth.InviteStaffBody): Promise<void> {
    if (body.branchId) {
      const branch = await tx.db.selectFrom('core.branches').select('id').where('id', '=', body.branchId).executeTakeFirst();
      if (!branch) throw new AppError('INVALID_REFERENCE', 'Agence inconnue', { field: 'branchId' });
    }
    if (body.storeId) {
      const store = await tx.db.selectFrom('core.stores').select('branch_id').where('id', '=', body.storeId).executeTakeFirst();
      if (store?.branch_id !== body.branchId) throw new AppError('INVALID_REFERENCE', 'Magasin hors de cette agence', { field: 'storeId' });
    }
    if (body.warehouseId) {
      const wh = await tx.db.selectFrom('core.warehouses').select('branch_id').where('id', '=', body.warehouseId).executeTakeFirst();
      if (wh?.branch_id !== body.branchId) throw new AppError('INVALID_REFERENCE', 'Entrepôt hors de cette agence', { field: 'warehouseId' });
    }
  }

  /**
   * Vérifié AVANT la transaction d'invitation : en cas de refus, l'alerte d'audit
   * est écrite dans sa propre transaction et survit à l'échec.
   */
  private async assertNoEscalation(ctx: RequestContext, body: Auth.InviteStaffBody): Promise<void> {
    const target: ScopeTarget = { branchId: body.branchId, storeId: body.storeId, warehouseId: body.warehouseId };
    const rolePermissions = await this.uow.run(ctx, {}, async (tx) => {
      const role = await this.loadRole(tx, body.roleCode);
      const rows = await tx.db
        .selectFrom('core.role_permissions as rp')
        .innerJoin('core.permissions as p', 'p.id', 'rp.permission_id')
        .select('p.code')
        .where('rp.role_id', '=', role.id)
        .execute();
      return rows.map((r) => r.code);
    });
    const missing = missingPermissions(body.roleCode, rolePermissions, (permission) => ctx.grants.allows(permission, target));
    if (missing.length === 0) return;

    await this.uow.run(ctx, {}, async (tx) => {
      await tx.db
        .insertInto('audit.security_events')
        .values({
          user_id: ctx.actor.kind === 'user' ? ctx.actor.userId : null,
          type: 'PRIVILEGE_ESCALATION_ATTEMPT',
          severity: 'HIGH',
          details: JSON.stringify({ via: 'staff-invitation', role: body.roleCode, missing, requestId: ctx.requestId }),
        })
        .execute();
    });
    throw new AppError('FORBIDDEN', 'Vous ne pouvez pas donner un rôle plus large que vos propres droits', { missing });
  }

  private async grantRole(
    tx: TxContext,
    userId: string,
    role: { id: string; code: string },
    body: Auth.InviteStaffBody,
    inviterId: string,
  ): Promise<void> {
    const scope = { branch_id: body.branchId ?? null, store_id: body.storeId ?? null, warehouse_id: body.warehouseId ?? null };
    const already = await tx.db
      .selectFrom('core.user_role_assignments')
      .select('id')
      .where('user_id', '=', userId)
      .where('role_id', '=', role.id)
      .where('company_id', '=', tx.ctx.companyId!)
      .where((eb) =>
        eb.and([
          scope.branch_id ? eb('branch_id', '=', scope.branch_id) : eb('branch_id', 'is', null),
          scope.store_id ? eb('store_id', '=', scope.store_id) : eb('store_id', 'is', null),
          scope.warehouse_id ? eb('warehouse_id', '=', scope.warehouse_id) : eb('warehouse_id', 'is', null),
        ]),
      )
      .executeTakeFirst();
    if (already) return;
    await tx.db
      .insertInto('core.user_role_assignments')
      .values({ user_id: userId, role_id: role.id, company_id: tx.ctx.companyId!, assigned_by: inviterId, ...scope })
      .execute();
    // Les jetons déjà émis rechargent leurs droits à la requête suivante.
    await tx.db
      .updateTable('core.users')
      .set((eb) => ({ permissions_version: eb('permissions_version', '+', 1) }))
      .where('id', '=', userId)
      .execute();
    await tx.db
      .insertInto('audit.security_events')
      .values({
        user_id: userId,
        type: 'ROLE_GRANTED',
        severity: 'MEDIUM',
        details: JSON.stringify({ role: role.code, via: 'staff-invitation', by: inviterId, ...scope, requestId: tx.ctx.requestId }),
      })
      .execute();
  }
}

/**
 * Permissions d'administration : celles qui permettent de donner ou d'élargir des
 * droits. L'auteur d'une invitation doit détenir chacune de celles du rôle.
 */
export const ADMIN_PERMISSIONS: ReadonlySet<string> = new Set(['users.manage', 'roles.manage', 'settings.manage', 'org.manage']);
/** Rôles qui donnent tout : l'auteur doit détenir CHAQUE permission du rôle. */
const FULL_CHECK_ROLES = new Set(['SUPER_ADMIN']);

/**
 * Permissions du rôle que l'auteur ne détient pas sur le périmètre visé et qui
 * bloquent l'invitation. Un admin qui gère les comptes donne les rôles métier
 * (distributeur, caissier…) sans en avoir les permissions ; il ne peut pas
 * donner plus de pouvoir d'administration que le sien, ni créer un super admin.
 */
export function missingPermissions(roleCode: string, rolePermissions: readonly string[], holds: (permission: string) => boolean): string[] {
  const checked = FULL_CHECK_ROLES.has(roleCode) ? rolePermissions : rolePermissions.filter((p) => ADMIN_PERMISSIONS.has(p));
  return checked.filter((p) => !holds(p)).sort();
}
