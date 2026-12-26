import { unlink } from 'node:fs/promises';
import { Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import type { Auth } from '@erp/contracts';
import { AppError, type RequestContext } from '@erp/kernel';
import { sql } from 'kysely';
import { ACCOUNT_PROVISIONER, ARTISAN_ACCOUNTS, type AccountProvisioner, type ArtisanAccounts, Cache, UnitOfWork } from '../../platform';
import { PasswordHasher } from '../infrastructure/passwords';
import { RevocationList } from './revocation-list';

const WRONG_PASSWORD_LIMIT = 5;
const WINDOW_SECONDS = 15 * 60;

/** Adresse de remplacement : unique, jamais délivrable (.invalid, RFC 2606). */
export function deletedEmail(userId: string): string {
  return `deleted-${userId}@deleted.invalid`;
}

/**
 * Raison de refus d'après les rôles du compte, ou null si le titulaire peut le
 * supprimer lui-même. Seuls les comptes clients pour l'instant : le personnel est
 * désactivé par l'administrateur, l'artisan attend l'inscription artisan.
 */
export function deletionBlockByRoles(roleCodes: readonly string[]): Auth.AccountDeletionBlockReason | null {
  const others = roleCodes.filter((r) => r !== 'CUSTOMER');
  if (others.length === 0) return null;
  // Artisan seul : son profil est effacé avec le compte (ArtisanAccounts.close).
  return others.every((r) => r === 'ARTISAN') ? null : 'STAFF_ACCOUNT';
}

/**
 * Suppression du compte par son titulaire, depuis l'application ou le site
 * (exigence App Store 5.1.1(v) et Google Play).
 *
 * Le compte n'est pas effacé physiquement : commandes, factures et journaux d'audit
 * y renvoient et doivent être conservés. Il est vidé de ses données personnelles
 * (e-mail, téléphone, mot de passe), désactivé, et ne peut plus jamais se connecter.
 * L'adresse e-mail redevient libre pour une nouvelle inscription.
 */
@Injectable()
export class AccountDeletion {
  private provisioner: AccountProvisioner | null = null;
  private artisanAccounts: ArtisanAccounts | null | undefined;

  constructor(
    private readonly uow: UnitOfWork,
    private readonly cache: Cache,
    private readonly hasher: PasswordHasher,
    private readonly revocations: RevocationList,
    private readonly moduleRef: ModuleRef,
  ) {}

  async execute(ctx: RequestContext, body: Auth.DeleteAccountBody): Promise<void> {
    if (ctx.actor.kind !== 'user') throw new AppError('UNAUTHENTICATED');
    const userId = ctx.actor.userId;

    const limitKey = `account:delete:${userId}`;
    const hits = await this.cache.slidingWindowHit(limitKey, WINDOW_SECONDS);
    if (hits !== null && hits > WRONG_PASSWORD_LIMIT) throw new AppError('RATE_LIMITED', undefined, { retryAfterSeconds: WINDOW_SECONDS });

    const user = await this.uow.read(ctx, (db) =>
      db.selectFrom('core.users').select(['password_hash', 'status']).where('id', '=', userId).executeTakeFirst(),
    );
    // Hors transaction : le hachage ne tient jamais une connexion ouverte.
    const passwordOk = await this.hasher.verify(user?.password_hash, body.password);
    if (!user || user.status !== 'ACTIVE' || !passwordOk) throw new AppError('INVALID_CREDENTIALS');

    const provisioner = this.accounts();
    let artisanFiles: string[] = [];
    const sessionIds = await this.uow.run(ctx, { reason: 'Suppression du compte à la demande de son titulaire' }, async (tx) => {
      const roles = await tx.db
        .selectFrom('core.user_role_assignments as ura')
        .innerJoin('core.roles as r', 'r.id', 'ura.role_id')
        .select('r.code')
        .where('ura.user_id', '=', userId)
        .where((eb) => eb.or([eb('ura.valid_until', 'is', null), eb('ura.valid_until', '>', sql<Date>`now()`)]))
        .execute();
      const blocked = deletionBlockByRoles(roles.map((r) => r.code));
      if (blocked) throw new AppError('ACCOUNT_DELETION_BLOCKED', undefined, { reason: blocked });
      // Profil artisan (même en attente) : effacé avec le compte ; refus si un travail est en cours.
      const artisans = this.artisans();
      if (await artisans?.hasProfile(tx, userId)) {
        if (!artisans?.close) throw new AppError('ACCOUNT_DELETION_BLOCKED', undefined, { reason: 'ARTISAN_ACCOUNT' });
        artisanFiles = await artisans.close(tx, userId);
      }

      // Refus possible (commande en cours, solde non nul) : avant toute modification.
      await provisioner.forget(tx, userId);

      await tx.db
        .updateTable('core.users')
        .set((eb) => ({
          email: deletedEmail(userId),
          phone: null,
          password_hash: '!deleted',
          status: 'DISABLED',
          mfa_enabled: false,
          mfa_secret_enc: null,
          pos_pin_hash: null,
          permissions_version: eb('permissions_version', '+', 1),
        }))
        .where('id', '=', userId)
        .execute();
      await tx.db
        .updateTable('core.user_role_assignments')
        .set({ valid_until: sql<Date>`greatest(now(), valid_from + interval '1 microsecond')` })
        .where('user_id', '=', userId)
        .where((eb) => eb.or([eb('valid_until', 'is', null), eb('valid_until', '>', sql<Date>`now()`)]))
        .execute();
      await tx.db
        .updateTable('core.devices')
        .set({ push_token: null, revoked_at: sql<Date>`coalesce(revoked_at, now())` })
        .where('user_id', '=', userId)
        .execute();
      await tx.db.deleteFrom('core.verification_codes').where('user_id', '=', userId).execute();
      const revoked = await tx.db
        .updateTable('core.sessions')
        .set({ revoked_at: sql<Date>`now()` })
        .where('user_id', '=', userId)
        .where('revoked_at', 'is', null)
        .returning('id')
        .execute();
      return revoked.map((r) => r.id);
    });

    // Les jetons d'accès encore valides sont refusés tout de suite.
    await this.revocations.revoke(sessionIds);
    await this.cache.del(limitKey);
    // Justificatifs de l'artisan (pièce d'identité…) : effacés du disque.
    await Promise.all(artisanFiles.map((path) => unlink(path).catch(() => undefined)));
  }

  /** Port fourni par le module de la boutique (identity ne dépend pas d'ecommerce). */
  private accounts(): AccountProvisioner {
    this.provisioner ??= this.moduleRef.get<AccountProvisioner>(ACCOUNT_PROVISIONER, { strict: false });
    return this.provisioner;
  }

  /** Port du module artisan ; absent (tests, application sans ce module) : aucun profil artisan. */
  private artisans(): ArtisanAccounts | null {
    if (this.artisanAccounts === undefined) {
      try {
        this.artisanAccounts = this.moduleRef.get<ArtisanAccounts>(ARTISAN_ACCOUNTS, { strict: false });
      } catch {
        this.artisanAccounts = null;
      }
    }
    return this.artisanAccounts;
  }
}
