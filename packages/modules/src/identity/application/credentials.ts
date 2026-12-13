import { Injectable } from '@nestjs/common';
import { AppError, type RequestContext } from '@erp/kernel';
import { sql } from 'kysely';
import { UnitOfWork } from '../../platform';
import { PasswordHasher } from '../infrastructure/passwords';

const MIN_PASSWORD_LENGTH = 12;

/**
 * Définition des secrets d'un compte (mot de passe, PIN caissier). Le changement
 * de mot de passe révoque toutes les sessions ouvertes de l'utilisateur.
 */
@Injectable()
export class Credentials {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly hasher: PasswordHasher,
  ) {}

  async setPassword(ctx: RequestContext, identifier: string, password: string): Promise<string> {
    if (password.length < MIN_PASSWORD_LENGTH) {
      throw new AppError('VALIDATION_FAILED', `Mot de passe : ${MIN_PASSWORD_LENGTH} caractères minimum`);
    }
    const passwordHash = await this.hasher.hash(password);
    return this.uow.run(ctx, { reason: 'Réinitialisation du mot de passe' }, async ({ db }) => {
      const user = await db
        .updateTable('core.users')
        .set({ password_hash: passwordHash })
        .where((eb) => (identifier.includes('@') ? eb('email', '=', identifier.toLowerCase()) : eb('phone', '=', identifier)))
        .returning('id')
        .executeTakeFirst();
      if (!user) throw new AppError('NOT_FOUND', undefined, { entity: 'user' });
      await db
        .updateTable('core.sessions')
        .set({ revoked_at: sql<Date>`now()` })
        .where('user_id', '=', user.id)
        .where('revoked_at', 'is', null)
        .execute();
      await db
        .insertInto('audit.security_events')
        .values({ user_id: user.id, type: 'PASSWORD_RESET', severity: 'MEDIUM', details: JSON.stringify({ requestId: ctx.requestId }) })
        .execute();
      return user.id;
    });
  }

  async setPin(ctx: RequestContext, identifier: string, pin: string): Promise<string> {
    if (!/^\d{4,8}$/.test(pin)) throw new AppError('VALIDATION_FAILED', 'PIN : 4 à 8 chiffres');
    const pinHash = await this.hasher.hash(pin);
    return this.uow.run(ctx, { reason: 'Définition du PIN caissier' }, async ({ db }) => {
      const user = await db
        .updateTable('core.users')
        .set({ pos_pin_hash: pinHash })
        .where((eb) => (identifier.includes('@') ? eb('email', '=', identifier.toLowerCase()) : eb('phone', '=', identifier)))
        .returning('id')
        .executeTakeFirst();
      if (!user) throw new AppError('NOT_FOUND', undefined, { entity: 'user' });
      return user.id;
    });
  }
}
