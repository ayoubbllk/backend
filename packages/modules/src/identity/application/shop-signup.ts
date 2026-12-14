import { Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import type { Auth } from '@erp/contracts';
import { AppError, type Locale, newId, type RequestContext } from '@erp/kernel';
import { sql } from 'kysely';
import { ACCOUNT_PROVISIONER, type AccountProvisioner, Cache, type TraceInfo, type TxContext, UnitOfWork } from '../../platform';
import { PasswordHasher } from '../infrastructure/passwords';
import { VerificationMailer } from '../infrastructure/verification-mailer';
import { CODE_MAX_ATTEMPTS, CODE_TTL_SECONDS, checkCode, codeHash, generateCode } from './verification-code';
import { anonymousContext } from './contexts';

/** Compte technique qui attribue le rôle CUSTOMER (V025) : ck_ura_no_self_assign interdit l'auto-attribution. */
export const SYSTEM_USER_ID = '00000000-0000-7000-8000-000000000001';

const PURPOSE = 'EMAIL_VERIFICATION';
/** Inscriptions ou renvois par adresse, et vérifications par adresse, sur 15 minutes. */
const SEND_LIMIT = 5;
const VERIFY_LIMIT = 10;
const WINDOW_SECONDS = 15 * 60;

export interface RegisterCommand extends Auth.RegisterBody {
  readonly ip: string;
}

export interface VerifyCommand extends Auth.VerifyEmailBody {
  readonly ip: string;
}

interface SignupPayload {
  readonly displayName: string;
  readonly phone: string;
}

type Delivery =
  | { readonly kind: 'CODE'; readonly code: string; readonly locale: Locale }
  | { readonly kind: 'ACCOUNT_EXISTS'; readonly locale: Locale }
  | { readonly kind: 'NONE' };

/**
 * Inscription d'un client depuis la boutique (site et application mobile).
 *
 * 1. register : compte PENDING + code à 6 chiffres envoyé par e-mail.
 * 2. verify   : code juste → compte ACTIVE, fiche client (reprise d'une commande
 *               sans compte si même téléphone), rôle CUSTOMER. L'application se
 *               connecte ensuite avec /auth/login.
 *
 * Les réponses de register et resend ne disent jamais si l'adresse a déjà un
 * compte : un compte actif reçoit un e-mail « vous avez déjà un compte ».
 */
@Injectable()
export class ShopSignup {
  private provisioner: AccountProvisioner | null = null;

  constructor(
    private readonly uow: UnitOfWork,
    private readonly cache: Cache,
    private readonly hasher: PasswordHasher,
    private readonly mailer: VerificationMailer,
    private readonly moduleRef: ModuleRef,
  ) {}

  async register(cmd: RegisterCommand, trace: TraceInfo): Promise<Auth.CodeSentResponse> {
    await this.limit(`signup:send:${cmd.email}`, SEND_LIMIT);
    const provisioner = this.accounts();
    // Hors transaction : le hachage ne tient jamais une connexion ouverte.
    const passwordHash = await this.hasher.hash(cmd.password);
    const ctx = this.shopContext(trace, provisioner.companyId(), cmd.locale);

    const delivery = await this.uow.run(ctx, {}, async (tx): Promise<Delivery> => {
      const existing = await tx.db
        .selectFrom('core.users')
        .select(['id', 'status', 'locale'])
        .where('email', '=', cmd.email)
        .forUpdate()
        .executeTakeFirst();
      if (existing && existing.status !== 'PENDING') {
        return existing.status === 'ACTIVE' ? { kind: 'ACCOUNT_EXISTS', locale: existing.locale as Locale } : { kind: 'NONE' };
      }

      await provisioner.assertPhoneAvailable(tx, cmd.phone, existing?.id ?? null);

      // Compte en attente : une nouvelle inscription remplace le mot de passe (seul le
      // détenteur de l'adresse pourra l'activer avec le code).
      let userId: string;
      if (existing) {
        userId = existing.id;
        await tx.db.updateTable('core.users').set({ password_hash: passwordHash, locale: cmd.locale }).where('id', '=', userId).execute();
      } else {
        userId = newId();
        await tx.db
          .insertInto('core.users')
          .values({ id: userId, email: cmd.email, password_hash: passwordHash, status: 'PENDING', locale: cmd.locale })
          .execute();
      }

      const code = await this.issueCode(tx, userId, { displayName: cmd.displayName, phone: cmd.phone }, cmd.ip);
      return { kind: 'CODE', code, locale: cmd.locale };
    });

    await this.deliver(cmd.email, delivery);
    return { status: 'CODE_SENT', expiresIn: CODE_TTL_SECONDS };
  }

  async resend(email: string, ip: string, trace: TraceInfo): Promise<Auth.CodeSentResponse> {
    await this.limit(`signup:send:${email}`, SEND_LIMIT);
    const ctx = this.shopContext(trace, this.accounts().companyId(), 'fr');

    const delivery = await this.uow.run(ctx, {}, async (tx): Promise<Delivery> => {
      const user = await tx.db
        .selectFrom('core.users')
        .select(['id', 'status', 'locale'])
        .where('email', '=', email)
        .forUpdate()
        .executeTakeFirst();
      if (!user) return { kind: 'NONE' };
      if (user.status !== 'PENDING') {
        return user.status === 'ACTIVE' ? { kind: 'ACCOUNT_EXISTS', locale: user.locale as Locale } : { kind: 'NONE' };
      }
      const last = await tx.db
        .selectFrom('core.verification_codes')
        .select('payload')
        .where('user_id', '=', user.id)
        .where('purpose', '=', PURPOSE)
        .orderBy('created_at', 'desc')
        .executeTakeFirst();
      if (!last) return { kind: 'NONE' };
      const code = await this.issueCode(tx, user.id, last.payload as unknown as SignupPayload, ip);
      return { kind: 'CODE', code, locale: user.locale as Locale };
    });

    await this.deliver(email, delivery);
    return { status: 'CODE_SENT', expiresIn: CODE_TTL_SECONDS };
  }

  async verify(cmd: VerifyCommand, trace: TraceInfo): Promise<void> {
    await this.limit(`signup:verify:${cmd.email}`, VERIFY_LIMIT);
    const provisioner = this.accounts();
    const ctx = this.shopContext(trace, provisioner.companyId(), 'fr');

    // Un code faux doit consommer un essai : l'échec est rendu APRÈS le COMMIT.
    const outcome = await this.uow.run(ctx, {}, async (tx): Promise<'OK' | 'INVALID' | 'EXPIRED'> => {
      const user = await tx.db
        .selectFrom('core.users')
        .select(['id', 'status', 'email'])
        .where('email', '=', cmd.email)
        .forUpdate()
        .executeTakeFirst();
      if (!user || user.status !== 'PENDING') return 'INVALID';

      const stored = await tx.db
        .selectFrom('core.verification_codes')
        .select(['id', 'code_hash', 'expires_at', 'attempts', 'max_attempts', 'payload'])
        .where('user_id', '=', user.id)
        .where('purpose', '=', PURPOSE)
        .where('consumed_at', 'is', null)
        .forUpdate()
        .executeTakeFirst();
      if (!stored) return 'EXPIRED';

      const check = checkCode(
        { id: stored.id, codeHash: stored.code_hash, expiresAt: stored.expires_at, attempts: stored.attempts, maxAttempts: stored.max_attempts },
        cmd.code,
        new Date(),
      );
      if (check === 'INVALID') {
        await tx.db
          .updateTable('core.verification_codes')
          .set((eb) => ({ attempts: eb('attempts', '+', 1) }))
          .where('id', '=', stored.id)
          .execute();
        return 'INVALID';
      }
      if (check === 'EXPIRED') return 'EXPIRED';

      const payload = stored.payload as unknown as SignupPayload;
      await tx.db.updateTable('core.verification_codes').set({ consumed_at: sql<Date>`now()` }).where('id', '=', stored.id).execute();
      await tx.db.updateTable('core.users').set({ status: 'ACTIVE' }).where('id', '=', user.id).execute();
      await provisioner.provision(tx, { userId: user.id, email: cmd.email, displayName: payload.displayName, phone: payload.phone });
      await this.grantCustomerRole(tx, user.id);
      return 'OK';
    });

    if (outcome === 'INVALID') throw new AppError('VERIFICATION_CODE_INVALID');
    if (outcome === 'EXPIRED') throw new AppError('VERIFICATION_CODE_EXPIRED');
    await this.cache.del(`signup:verify:${cmd.email}`);
  }

  /** Un seul code actif par compte : le précédent est consommé avant d'émettre le nouveau. */
  private async issueCode(tx: TxContext, userId: string, payload: SignupPayload, ip: string): Promise<string> {
    await tx.db
      .updateTable('core.verification_codes')
      .set({ consumed_at: sql<Date>`now()` })
      .where('user_id', '=', userId)
      .where('purpose', '=', PURPOSE)
      .where('consumed_at', 'is', null)
      .execute();
    const id = newId();
    const code = generateCode();
    await tx.db
      .insertInto('core.verification_codes')
      .values({
        id,
        user_id: userId,
        purpose: PURPOSE,
        code_hash: codeHash(id, code),
        payload: JSON.stringify(payload),
        expires_at: sql<Date>`now() + make_interval(secs => ${CODE_TTL_SECONDS})`,
        max_attempts: CODE_MAX_ATTEMPTS,
        ip,
      })
      .execute();
    return code;
  }

  private async grantCustomerRole(tx: TxContext, userId: string): Promise<void> {
    const role = await tx.db
      .selectFrom('core.roles')
      .select('id')
      .where('code', '=', 'CUSTOMER')
      .where('company_id', 'is', null)
      .executeTakeFirst();
    if (!role) throw new AppError('CONFIG_MISSING', 'Rôle CUSTOMER absent', { setting: 'core.roles' });
    const already = await tx.db
      .selectFrom('core.user_role_assignments')
      .select('id')
      .where('user_id', '=', userId)
      .where('role_id', '=', role.id)
      .where('company_id', '=', tx.ctx.companyId!)
      .executeTakeFirst();
    if (already) return;
    await tx.db
      .insertInto('core.user_role_assignments')
      .values({ user_id: userId, role_id: role.id, company_id: tx.ctx.companyId!, assigned_by: SYSTEM_USER_ID })
      .execute();
    await tx.db
      .insertInto('audit.security_events')
      .values({
        user_id: userId,
        type: 'ROLE_GRANTED',
        severity: 'INFO',
        details: JSON.stringify({ role: 'CUSTOMER', via: 'shop-signup', requestId: tx.ctx.requestId }),
      })
      .execute();
  }

  /** L'e-mail part après le COMMIT : jamais de code envoyé pour une transaction annulée. */
  private async deliver(email: string, delivery: Delivery): Promise<void> {
    if (delivery.kind === 'CODE') {
      await this.mailer.send({
        to: email,
        locale: delivery.locale,
        kind: 'CODE',
        purpose: PURPOSE,
        code: delivery.code,
        expiresInMinutes: CODE_TTL_SECONDS / 60,
      });
    } else if (delivery.kind === 'ACCOUNT_EXISTS') {
      await this.mailer.send({ to: email, locale: delivery.locale, kind: 'ACCOUNT_EXISTS', purpose: PURPOSE });
    }
  }

  private async limit(key: string, max: number): Promise<void> {
    const hits = await this.cache.slidingWindowHit(key, WINDOW_SECONDS);
    if (hits !== null && hits > max) throw new AppError('RATE_LIMITED', undefined, { retryAfterSeconds: WINDOW_SECONDS });
  }

  /** Transaction dans la société de la boutique : la RLS s'applique aux rôles et aux fiches client. */
  private shopContext(trace: TraceInfo, companyId: string, locale: Locale): RequestContext {
    return { ...anonymousContext(trace, 'WEB', locale), actor: { kind: 'system', job: 'shop-signup' }, companyId, branchIds: '*' };
  }

  /** Port fourni par le module de la boutique (identity ne dépend pas d'ecommerce). */
  private accounts(): AccountProvisioner {
    this.provisioner ??= this.moduleRef.get<AccountProvisioner>(ACCOUNT_PROVISIONER, { strict: false });
    return this.provisioner;
  }
}
