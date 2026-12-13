import { Inject, Injectable } from '@nestjs/common';
import type { Auth } from '@erp/contracts';
import { AppError, type Audience, type Locale, newId } from '@erp/kernel';
import { sql } from 'kysely';
import { Cache, FieldCipher, type TraceInfo, UnitOfWork } from '../../platform';
import { IDENTITY_OPTIONS, type IdentityOptions, requiresDevice, ROLE_AUDIENCE } from '../identity.options';
import { PasswordHasher } from '../infrastructure/passwords';
import { TokenService } from '../infrastructure/tokens';
import { verifyTotp } from '../infrastructure/totp';
import { anonymousContext, identifiedContext } from './contexts';

export interface LoginCommand extends Auth.LoginBody {
  readonly audience: Audience;
  readonly ip: string;
  readonly userAgent: string;
}

export interface IssuedSession {
  readonly response: Auth.TokenResponse;
  readonly refreshToken: string;
  readonly refreshExpiresAt: Date;
}

interface CandidateUser {
  id: string;
  password_hash: string;
  status: string;
  mfa_enabled: boolean;
  mfa_secret_enc: Buffer | null;
  locale: string;
  permissions_version: number;
}

/** Tentatives par identifiant et par audience sur 15 minutes, avant blocage temporaire. */
const MAX_ATTEMPTS_PER_IDENTIFIER = 10;
const ATTEMPT_WINDOW_SECONDS = 15 * 60;

/**
 * Connexion : identifiant + mot de passe (+ TOTP si activé), choix de la société,
 * enregistrement de l'appareil pour la caisse et le mobile, ouverture d'une
 * session dont le jeton de renouvellement tourne à chaque usage.
 */
@Injectable()
export class Authenticate {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly cache: Cache,
    private readonly hasher: PasswordHasher,
    private readonly tokens: TokenService,
    private readonly cipher: FieldCipher,
    @Inject(IDENTITY_OPTIONS) private readonly options: IdentityOptions,
  ) {}

  async execute(cmd: LoginCommand, trace: TraceInfo): Promise<IssuedSession> {
    const identifier = cmd.identifier.trim().toLowerCase();
    const hits = await this.cache.slidingWindowHit(`login:${cmd.audience}:${identifier}`, ATTEMPT_WINDOW_SECONDS);
    if (hits !== null && hits > MAX_ATTEMPTS_PER_IDENTIFIER) {
      throw new AppError('RATE_LIMITED', undefined, { retryAfterSeconds: ATTEMPT_WINDOW_SECONDS });
    }

    const anon = anonymousContext(trace, cmd.audience);
    const user = await this.uow.read(anon, (db) =>
      db
        .selectFrom('core.users')
        .select(['id', 'password_hash', 'status', 'mfa_enabled', 'mfa_secret_enc', 'locale', 'permissions_version'])
        .where((eb) => (identifier.includes('@') ? eb('email', '=', identifier) : eb('phone', '=', cmd.identifier.trim())))
        .executeTakeFirst(),
    );

    // Hors transaction : le hachage ne tient jamais une connexion ouverte.
    const passwordOk = await this.hasher.verify(user?.password_hash, cmd.password);
    if (!user || !passwordOk || user.status !== 'ACTIVE') {
      await this.recordAttempt(cmd, trace, user?.id ?? null, false);
      throw new AppError('INVALID_CREDENTIALS');
    }

    if (user.mfa_enabled && cmd.audience === 'ERP') {
      if (!cmd.mfaCode) throw new AppError('MFA_REQUIRED');
      if (!this.checkMfa(user, cmd.mfaCode)) {
        await this.recordAttempt(cmd, trace, user.id, false);
        throw new AppError('INVALID_CREDENTIALS');
      }
    }

    const company = await this.chooseCompany(user.id, cmd, anon);
    if (requiresDevice(cmd.audience) && !cmd.device) {
      throw new AppError('VALIDATION_FAILED', 'Appareil requis', {
        errors: [{ path: 'body.device', message: 'Obligatoire pour la caisse et le mobile', code: 'required' }],
      });
    }

    const locale = user.locale as Locale;
    const sessionId = newId();
    const refresh = this.tokens.newRefreshToken();
    const refreshExpiresAt = new Date(Date.now() + this.options.refreshTtlSeconds[cmd.audience] * 1000);
    const ctx = identifiedContext(trace, cmd.audience, { userId: user.id, sessionId, deviceId: null, companyId: company.id, locale });

    const outcome = await this.uow.run(ctx, {}, async ({ db }) => {
      let deviceId: string | null = null;
      if (cmd.device) {
        const device = await db
          .insertInto('core.devices')
          .values({
            user_id: user.id,
            device_uid: cmd.device.uid,
            platform: cmd.device.platform,
            app_version: cmd.device.appVersion ?? null,
            push_token: cmd.device.pushToken ?? null,
            last_seen_at: sql<Date>`now()`,
          })
          .onConflict((oc) =>
            oc.columns(['user_id', 'device_uid']).doUpdateSet({
              platform: cmd.device!.platform,
              app_version: cmd.device!.appVersion ?? null,
              push_token: cmd.device!.pushToken ?? null,
              last_seen_at: sql<Date>`now()`,
            }),
          )
          .returning(['id', 'revoked_at'])
          .executeTakeFirstOrThrow();
        if (device.revoked_at) return { revoked: true, deviceId: device.id };
        deviceId = device.id;
      }

      await db
        .insertInto('core.sessions')
        .values({
          id: sessionId,
          family_id: sessionId,
          user_id: user.id,
          device_id: deviceId,
          company_id: company.id,
          audience: cmd.audience,
          refresh_token_hash: refresh.hash,
          ip: cmd.ip,
          user_agent: cmd.userAgent.slice(0, 500),
          expires_at: refreshExpiresAt,
        })
        .execute();
      await db.updateTable('core.users').set({ last_login_at: sql<Date>`now()` }).where('id', '=', user.id).execute();
      await db
        .insertInto('audit.login_events')
        .values({ user_id: user.id, identifier: identifier.slice(0, 254), success: true, ip: cmd.ip, user_agent: cmd.userAgent.slice(0, 500) })
        .execute();
      return { revoked: false, deviceId };
    });

    if (outcome.revoked) {
      await this.recordAttempt(cmd, trace, user.id, false);
      throw new AppError('DEVICE_REVOKED');
    }

    const accessToken = await this.tokens.signAccess({
      sub: user.id,
      sid: sessionId,
      did: outcome.deviceId,
      aud: cmd.audience,
      cid: company.id,
      pv: user.permissions_version,
    });

    return {
      refreshToken: refresh.token,
      refreshExpiresAt,
      response: {
        tokenType: 'Bearer',
        accessToken,
        expiresIn: this.tokens.accessTtlSeconds,
        user: { id: user.id, locale },
        company: { id: company.id, code: company.code, name: company.legal_name },
      },
    };
  }

  private checkMfa(user: CandidateUser, code: string): boolean {
    if (!user.mfa_secret_enc) return false;
    try {
      const secret = this.cipher.decrypt(user.mfa_secret_enc, `core.users.mfa_secret_enc:${user.id}`);
      return verifyTotp(secret, code);
    } catch {
      return false;
    }
  }

  private async chooseCompany(
    userId: string,
    cmd: LoginCommand,
    anon: ReturnType<typeof anonymousContext>,
  ): Promise<{ id: string; code: string; legal_name: string }> {
    const companies = await this.uow.read(anon, async (db) => {
      const result = await sql<{ company_id: string; code: string; legal_name: string }>`
        SELECT company_id, code, legal_name FROM core.user_companies(${userId}::uuid, ${ROLE_AUDIENCE[cmd.audience]})
        ORDER BY code`.execute(db);
      return result.rows;
    });
    if (companies.length === 0) throw new AppError('AUDIENCE_FORBIDDEN');
    if (cmd.companyId) {
      const chosen = companies.find((c) => c.company_id === cmd.companyId);
      if (!chosen) throw new AppError('FORBIDDEN');
      return { id: chosen.company_id, code: chosen.code, legal_name: chosen.legal_name };
    }
    if (companies.length > 1) {
      throw new AppError('COMPANY_REQUIRED', undefined, {
        companies: companies.map((c) => ({ id: c.company_id, code: c.code, name: c.legal_name })),
      });
    }
    const only = companies[0]!;
    return { id: only.company_id, code: only.code, legal_name: only.legal_name };
  }

  private async recordAttempt(cmd: LoginCommand, trace: TraceInfo, userId: string | null, success: boolean): Promise<void> {
    await this.uow.run(anonymousContext(trace, cmd.audience), {}, ({ db }) =>
      db
        .insertInto('audit.login_events')
        .values({
          user_id: userId,
          identifier: cmd.identifier.trim().toLowerCase().slice(0, 254),
          success,
          ip: cmd.ip,
          user_agent: cmd.userAgent.slice(0, 500),
        })
        .execute(),
    );
  }
}
