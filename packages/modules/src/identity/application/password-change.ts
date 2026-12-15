import { Injectable } from '@nestjs/common';
import type { Auth } from '@erp/contracts';
import { AppError, type RequestContext } from '@erp/kernel';
import { sql } from 'kysely';
import { Cache, UnitOfWork } from '../../platform';
import { PasswordHasher } from '../infrastructure/passwords';
import { hasStaffRole, minPasswordLength, tooShortError } from './password-policy';
import { RevocationList } from './revocation-list';

const WRONG_PASSWORD_LIMIT = 5;
const WINDOW_SECONDS = 15 * 60;

/**
 * Changement de mot de passe par l'utilisateur connecté (client, artisan,
 * distributeur, admin). L'ancien mot de passe est redemandé. La session en cours
 * reste ouverte ; toutes les autres (autres téléphones, navigateurs) sont fermées.
 */
@Injectable()
export class PasswordChange {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly cache: Cache,
    private readonly hasher: PasswordHasher,
    private readonly revocations: RevocationList,
  ) {}

  async execute(ctx: RequestContext, body: Auth.ChangePasswordBody): Promise<void> {
    if (ctx.actor.kind !== 'user') throw new AppError('UNAUTHENTICATED');
    const { userId, sessionId } = ctx.actor;

    const limitKey = `password:change:${userId}`;
    const hits = await this.cache.slidingWindowHit(limitKey, WINDOW_SECONDS);
    if (hits !== null && hits > WRONG_PASSWORD_LIMIT) throw new AppError('RATE_LIMITED', undefined, { retryAfterSeconds: WINDOW_SECONDS });

    const user = await this.uow.read(ctx, (db) =>
      db.selectFrom('core.users').select(['password_hash', 'status']).where('id', '=', userId).executeTakeFirst(),
    );
    // Hors transaction : le hachage ne tient jamais une connexion ouverte.
    const currentOk = await this.hasher.verify(user?.password_hash, body.currentPassword);
    if (!user || user.status !== 'ACTIVE' || !currentOk) {
      throw new AppError('INVALID_CREDENTIALS', 'Mot de passe actuel incorrect');
    }
    if (body.newPassword === body.currentPassword) {
      throw new AppError('VALIDATION_FAILED', 'Le nouveau mot de passe doit être différent', {
        errors: [{ path: 'body.newPassword', message: 'Identique au mot de passe actuel', code: 'invalid' }],
      });
    }
    const newHash = await this.hasher.hash(body.newPassword);

    const outcome = await this.uow.run(ctx, { reason: 'Changement du mot de passe par son titulaire' }, async (tx) => {
      const min = minPasswordLength(await hasStaffRole(tx, userId));
      if (body.newPassword.length < min) return { kind: 'TOO_SHORT' as const, min };

      await tx.db.updateTable('core.users').set({ password_hash: newHash }).where('id', '=', userId).execute();
      const current = await tx.db.selectFrom('core.sessions').select('family_id').where('id', '=', sessionId).executeTakeFirst();
      const revoked = await tx.db
        .updateTable('core.sessions')
        .set({ revoked_at: sql<Date>`now()` })
        .where('user_id', '=', userId)
        .where('revoked_at', 'is', null)
        // La session en cours (sa famille de jetons renouvelés) reste ouverte.
        .$if(current !== undefined, (qb) => qb.where('family_id', '<>', current!.family_id))
        .returning('id')
        .execute();
      await tx.db
        .insertInto('audit.security_events')
        .values({
          user_id: userId,
          type: 'PASSWORD_RESET',
          severity: 'INFO',
          details: JSON.stringify({ via: 'password-change', closedSessions: revoked.length, requestId: ctx.requestId }),
        })
        .execute();
      return { kind: 'OK' as const, sessionIds: revoked.map((r) => r.id) };
    });

    if (outcome.kind === 'TOO_SHORT') {
      const error = tooShortError(outcome.min);
      throw new AppError('VALIDATION_FAILED', error.message, error.details);
    }
    await this.revocations.revoke(outcome.sessionIds);
    await this.cache.del(limitKey);
  }
}
