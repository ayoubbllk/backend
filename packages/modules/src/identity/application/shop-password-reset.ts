import { Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import type { Auth } from '@erp/contracts';
import { AppError, type Locale } from '@erp/kernel';
import { sql } from 'kysely';
import { ACCOUNT_PROVISIONER, type AccountProvisioner, Cache, type TraceInfo, UnitOfWork } from '../../platform';
import { PasswordHasher } from '../infrastructure/passwords';
import { VerificationMailer } from '../infrastructure/verification-mailer';
import { shopContext } from './contexts';
import { RevocationList } from './revocation-list';
import { CODE_TTL_SECONDS } from './verification-code';
import { consumeCode, issueCode } from './verification-store';

const PURPOSE = 'PASSWORD_RESET';
const SEND_LIMIT = 5;
const RESET_LIMIT = 10;
const WINDOW_SECONDS = 15 * 60;

/** Rôles « client » : au moindre autre rôle, le compte suit la règle du personnel (12 caractères). */
const CUSTOMER_ROLES = ['CUSTOMER', 'ARTISAN'];
const CUSTOMER_MIN_LENGTH = 8;
const STAFF_MIN_LENGTH = 12;

export interface ForgotPasswordCommand extends Auth.ForgotPasswordBody {
  readonly ip: string;
}

export interface ResetPasswordCommand extends Auth.ResetPasswordBody {
  readonly ip: string;
}

type ResetOutcome =
  | { readonly kind: 'OK'; readonly sessionIds: string[] }
  | { readonly kind: 'INVALID' }
  | { readonly kind: 'EXPIRED' }
  | { readonly kind: 'TOO_SHORT' };

/**
 * Mot de passe oublié, depuis la boutique (site et application mobile).
 *
 * 1. forgot : si l'adresse a un compte ACTIF, un code à 6 chiffres part par e-mail.
 *             La réponse est la même dans tous les cas (rien ne révèle un compte).
 * 2. reset  : code juste → nouveau mot de passe, toutes les sessions révoquées
 *             (l'application doit se reconnecter avec /auth/login).
 */
@Injectable()
export class ShopPasswordReset {
  private provisioner: AccountProvisioner | null = null;

  constructor(
    private readonly uow: UnitOfWork,
    private readonly cache: Cache,
    private readonly hasher: PasswordHasher,
    private readonly mailer: VerificationMailer,
    private readonly revocations: RevocationList,
    private readonly moduleRef: ModuleRef,
  ) {}

  async forgot(cmd: ForgotPasswordCommand, trace: TraceInfo): Promise<Auth.CodeSentResponse> {
    await this.limit(`reset:send:${cmd.email}`, SEND_LIMIT);
    const ctx = shopContext(trace, this.companyId(), 'fr', 'shop-password-reset');

    const sent = await this.uow.run(ctx, {}, async (tx): Promise<{ code: string; locale: Locale } | null> => {
      const user = await tx.db
        .selectFrom('core.users')
        .select(['id', 'status', 'locale'])
        .where('email', '=', cmd.email)
        .forUpdate()
        .executeTakeFirst();
      // Compte en attente : c'est le code d'inscription (resend-code) qu'il lui faut.
      if (!user || user.status !== 'ACTIVE') return null;
      const code = await issueCode(tx, user.id, PURPOSE, {}, cmd.ip);
      return { code, locale: user.locale as Locale };
    });

    // Après le COMMIT : jamais de code envoyé pour une transaction annulée.
    if (sent) {
      await this.mailer.send({
        to: cmd.email,
        locale: sent.locale,
        kind: 'CODE',
        purpose: PURPOSE,
        code: sent.code,
        expiresInMinutes: CODE_TTL_SECONDS / 60,
      });
    }
    return { status: 'CODE_SENT', expiresIn: CODE_TTL_SECONDS };
  }

  async reset(cmd: ResetPasswordCommand, trace: TraceInfo): Promise<void> {
    await this.limit(`reset:verify:${cmd.email}`, RESET_LIMIT);
    const ctx = shopContext(trace, this.companyId(), 'fr', 'shop-password-reset');
    // Hors transaction : le hachage ne tient jamais une connexion ouverte.
    const passwordHash = await this.hasher.hash(cmd.newPassword);

    // Un code faux doit consommer un essai : l'échec est rendu APRÈS le COMMIT.
    const outcome = await this.uow.run(ctx, {}, async (tx): Promise<ResetOutcome> => {
      const user = await tx.db
        .selectFrom('core.users')
        .select(['id', 'status'])
        .where('email', '=', cmd.email)
        .forUpdate()
        .executeTakeFirst();
      if (!user || user.status !== 'ACTIVE') return { kind: 'INVALID' };

      // Longueur vérifiée avant le code : un mot de passe refusé ne gaspille pas d'essai.
      const staff = await tx.db
        .selectFrom('core.user_role_assignments as ura')
        .innerJoin('core.roles as r', 'r.id', 'ura.role_id')
        .select('r.code')
        .where('ura.user_id', '=', user.id)
        .where('r.code', 'not in', CUSTOMER_ROLES)
        .executeTakeFirst();
      if (cmd.newPassword.length < minPasswordLength(staff !== undefined)) return { kind: 'TOO_SHORT' };

      const result = await consumeCode(tx, user.id, PURPOSE, cmd.code);
      if (result.check !== 'OK') return { kind: result.check };

      await tx.db.updateTable('core.users').set({ password_hash: passwordHash }).where('id', '=', user.id).execute();
      const revoked = await tx.db
        .updateTable('core.sessions')
        .set({ revoked_at: sql<Date>`now()` })
        .where('user_id', '=', user.id)
        .where('revoked_at', 'is', null)
        .returning('id')
        .execute();
      await tx.db
        .insertInto('audit.security_events')
        .values({
          user_id: user.id,
          type: 'PASSWORD_RESET',
          severity: 'MEDIUM',
          details: JSON.stringify({ via: 'shop-password-reset', requestId: tx.ctx.requestId, ip: cmd.ip }),
        })
        .execute();
      return { kind: 'OK', sessionIds: revoked.map((r) => r.id) };
    });

    if (outcome.kind !== 'OK') {
      if (outcome.kind === 'TOO_SHORT') {
        throw new AppError('VALIDATION_FAILED', `Mot de passe : ${STAFF_MIN_LENGTH} caractères minimum`, {
          errors: [{ path: 'body.newPassword', message: `${STAFF_MIN_LENGTH} caractères minimum pour ce compte`, code: 'too_small' }],
        });
      }
      throw new AppError(outcome.kind === 'INVALID' ? 'VERIFICATION_CODE_INVALID' : 'VERIFICATION_CODE_EXPIRED');
    }
    // Les jetons d'accès encore valides des sessions révoquées sont refusés tout de suite.
    await this.revocations.revoke(outcome.sessionIds);
    await this.cache.del(`reset:verify:${cmd.email}`);
  }

  private async limit(key: string, max: number): Promise<void> {
    const hits = await this.cache.slidingWindowHit(key, WINDOW_SECONDS);
    if (hits !== null && hits > max) throw new AppError('RATE_LIMITED', undefined, { retryAfterSeconds: WINDOW_SECONDS });
  }

  /** Société de la boutique, fournie par le module ecommerce (identity n'en dépend pas). */
  private companyId(): string {
    this.provisioner ??= this.moduleRef.get<AccountProvisioner>(ACCOUNT_PROVISIONER, { strict: false });
    return this.provisioner.companyId();
  }
}

/** Longueur minimale selon le type de compte. */
export function minPasswordLength(isStaff: boolean): number {
  return isStaff ? STAFF_MIN_LENGTH : CUSTOMER_MIN_LENGTH;
}
