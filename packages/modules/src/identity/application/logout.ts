import { Injectable } from '@nestjs/common';
import { type RequestContext } from '@erp/kernel';
import { sql } from 'kysely';
import { UnitOfWork } from '../../platform';
import { RevocationList } from './revocation-list';

/** Déconnexion : révoque toute la famille de la session courante (jetons d'accès compris). */
@Injectable()
export class Logout {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly revocations: RevocationList,
  ) {}

  async execute(ctx: RequestContext): Promise<void> {
    if (ctx.actor.kind !== 'user') return;
    const sessionId = ctx.actor.sessionId;
    const ids = await this.uow.run(ctx, {}, async ({ db }) => {
      const current = await db.selectFrom('core.sessions').select('family_id').where('id', '=', sessionId).executeTakeFirst();
      if (!current) return [sessionId];
      await db
        .updateTable('core.sessions')
        .set({ revoked_at: sql<Date>`now()` })
        .where('family_id', '=', current.family_id)
        .where('revoked_at', 'is', null)
        .execute();
      const family = await db.selectFrom('core.sessions').select('id').where('family_id', '=', current.family_id).execute();
      return family.map((r) => r.id);
    });
    await this.revocations.revoke(ids);
  }
}
