import { Inject, Injectable } from '@nestjs/common';
import { AppError, type Audience, type Locale, newId } from '@erp/kernel';
import type { DB } from '@erp/db';
import { sql, type Transaction } from 'kysely';
import { type TraceInfo, UnitOfWork } from '../../platform';
import { IDENTITY_OPTIONS, type IdentityOptions, INSTALLED_APP_PLATFORMS, type RefreshTransport, ROLE_AUDIENCE } from '../identity.options';
import { TokenService } from '../infrastructure/tokens';
import type { IssuedSession } from './authenticate';
import { anonymousContext } from './contexts';
import { RevocationList } from './revocation-list';

export interface RefreshCommand {
  readonly refreshToken: string;
  readonly audience: Audience;
  readonly ip: string;
  readonly userAgent: string;
  /** Transport utilisé par le client ; 'body' sur la boutique exige une session ouverte par l'application installée. */
  readonly transport: RefreshTransport;
}

type Outcome =
  | { kind: 'rotated'; issued: Omit<IssuedSession, 'response'> & { sessionId: string; userId: string; deviceId: string | null; companyId: string; companyCode: string; companyName: string; locale: Locale; pv: number } }
  | { kind: 'reused'; revokedSessionIds: string[] }
  | { kind: 'denied'; code: 'UNAUTHENTICATED' | 'SESSION_REVOKED' | 'DEVICE_REVOKED' | 'FORBIDDEN'; revokedSessionIds: string[] };

/**
 * Rotation du jeton de renouvellement : chaque usage émet un nouveau jeton et
 * invalide l'ancien. Un ancien jeton présenté à nouveau (vol probable) révoque
 * toute la famille de sessions et écrit un événement de sécurité.
 */
@Injectable()
export class RefreshSession {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly tokens: TokenService,
    private readonly revocations: RevocationList,
    @Inject(IDENTITY_OPTIONS) private readonly options: IdentityOptions,
  ) {}

  async execute(cmd: RefreshCommand, trace: TraceInfo): Promise<IssuedSession> {
    const hash = this.tokens.hashRefreshToken(cmd.refreshToken);
    const outcome = await this.uow.run<Outcome>(anonymousContext(trace, cmd.audience), {}, async ({ db }) => {
      const session = await db
        .selectFrom('core.sessions as s')
        .innerJoin('core.users as u', 'u.id', 's.user_id')
        .leftJoin('core.devices as d', 'd.id', 's.device_id')
        .leftJoin('core.companies as c', 'c.id', 's.company_id')
        .select([
          's.id', 's.family_id', 's.user_id', 's.device_id', 's.company_id', 's.audience', 's.expires_at', 's.revoked_at', 's.rotated_at',
          'u.status as user_status', 'u.locale', 'u.permissions_version',
          'd.revoked_at as device_revoked_at', 'd.platform as device_platform', 'c.code as company_code', 'c.legal_name as company_name',
        ])
        .where('s.refresh_token_hash', '=', hash)
        .forUpdate('s')
        .executeTakeFirst();

      if (!session || session.audience !== cmd.audience) {
        return { kind: 'denied', code: 'UNAUTHENTICATED', revokedSessionIds: [] };
      }

      // Boutique : une session de navigateur (cookie) ne peut jamais basculer en mode « corps ».
      if (
        cmd.audience === 'WEB' &&
        cmd.transport === 'body' &&
        (session.device_platform === null || !INSTALLED_APP_PLATFORMS.includes(session.device_platform))
      ) {
        return { kind: 'denied', code: 'UNAUTHENTICATED', revokedSessionIds: [] };
      }

      if (session.rotated_at) {
        const revoked = await this.revokeFamily(db, session.family_id);
        await db
          .insertInto('audit.security_events')
          .values({
            user_id: session.user_id,
            type: 'SESSION_REVOKED',
            severity: 'HIGH',
            details: JSON.stringify({ reason: 'REFRESH_TOKEN_REUSED', familyId: session.family_id, ip: cmd.ip, requestId: trace.requestId }),
          })
          .execute();
        return { kind: 'reused', revokedSessionIds: revoked };
      }

      if (session.revoked_at || session.expires_at.getTime() <= Date.now()) {
        return { kind: 'denied', code: 'SESSION_REVOKED', revokedSessionIds: [] };
      }
      if (session.user_status !== 'ACTIVE') {
        return { kind: 'denied', code: 'SESSION_REVOKED', revokedSessionIds: await this.revokeFamily(db, session.family_id) };
      }
      if (session.device_revoked_at) {
        return { kind: 'denied', code: 'DEVICE_REVOKED', revokedSessionIds: await this.revokeFamily(db, session.family_id) };
      }

      const stillMember = await sql<{ ok: boolean }>`
        SELECT EXISTS (SELECT 1 FROM core.user_companies(${session.user_id}::uuid, ${ROLE_AUDIENCE[cmd.audience]})
                       WHERE company_id = ${session.company_id}::uuid) AS ok`.execute(db);
      if (!stillMember.rows[0]?.ok || !session.company_id || !session.company_code || !session.company_name) {
        return { kind: 'denied', code: 'FORBIDDEN', revokedSessionIds: await this.revokeFamily(db, session.family_id) };
      }

      const next = this.tokens.newRefreshToken();
      const sessionId = newId();
      const refreshExpiresAt = new Date(Date.now() + this.options.refreshTtlSeconds[cmd.audience] * 1000);
      await db
        .updateTable('core.sessions')
        .set({ rotated_at: sql<Date>`now()`, revoked_at: sql<Date>`now()` })
        .where('id', '=', session.id)
        .execute();
      await db
        .insertInto('core.sessions')
        .values({
          id: sessionId,
          family_id: session.family_id,
          user_id: session.user_id,
          device_id: session.device_id,
          company_id: session.company_id,
          audience: cmd.audience,
          refresh_token_hash: next.hash,
          ip: cmd.ip,
          user_agent: cmd.userAgent.slice(0, 500),
          expires_at: refreshExpiresAt,
        })
        .execute();
      if (session.device_id) {
        await db.updateTable('core.devices').set({ last_seen_at: sql<Date>`now()` }).where('id', '=', session.device_id).execute();
      }

      return {
        kind: 'rotated',
        issued: {
          refreshToken: next.token,
          refreshExpiresAt,
          sessionId,
          userId: session.user_id,
          deviceId: session.device_id,
          companyId: session.company_id,
          companyCode: session.company_code,
          companyName: session.company_name,
          locale: session.locale as Locale,
          pv: session.permissions_version,
        },
      };
    });

    if (outcome.kind === 'reused') {
      await this.revocations.revoke(outcome.revokedSessionIds);
      throw new AppError('TOKEN_REUSED');
    }
    if (outcome.kind === 'denied') {
      await this.revocations.revoke(outcome.revokedSessionIds);
      throw new AppError(outcome.code);
    }

    const s = outcome.issued;
    const accessToken = await this.tokens.signAccess({ sub: s.userId, sid: s.sessionId, did: s.deviceId, aud: cmd.audience, cid: s.companyId, pv: s.pv });
    return {
      refreshToken: s.refreshToken,
      refreshExpiresAt: s.refreshExpiresAt,
      response: {
        tokenType: 'Bearer',
        accessToken,
        expiresIn: this.tokens.accessTtlSeconds,
        user: { id: s.userId, locale: s.locale },
        company: { id: s.companyId, code: s.companyCode, name: s.companyName },
      },
    };
  }

  private async revokeFamily(db: Transaction<DB>, familyId: string): Promise<string[]> {
    const rows = await db
      .updateTable('core.sessions')
      .set({ revoked_at: sql<Date>`now()` })
      .where('family_id', '=', familyId)
      .where('revoked_at', 'is', null)
      .returning('id')
      .execute();
    // Les sessions déjà tournées de la famille peuvent encore avoir un jeton d'accès valide.
    const all = await db.selectFrom('core.sessions').select('id').where('family_id', '=', familyId).execute();
    return [...new Set([...rows.map((r) => r.id), ...all.map((r) => r.id)])];
  }
}
