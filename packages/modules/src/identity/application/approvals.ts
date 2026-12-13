import { Injectable } from '@nestjs/common';
import { AppError, type RequestContext, type ScopeTarget } from '@erp/kernel';
import { Cache, UnitOfWork } from '../../platform';
import { PasswordHasher } from '../infrastructure/passwords';
import { PermissionResolver } from './permission-resolver';

export interface ApprovalInput {
  readonly userId: string;
  readonly pin: string;
}

const MAX_PIN_ATTEMPTS = 5;
const PIN_WINDOW_SECONDS = 15 * 60;

/**
 * Confirmation renforcée en caisse : le PIN personnel d'un responsable qui détient
 * la permission sur le périmètre concerné. L'approbateur doit être une autre
 * personne que le demandeur ; son identité est renvoyée pour l'audit.
 */
@Injectable()
export class ApprovalVerifier {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly hasher: PasswordHasher,
    private readonly permissions: PermissionResolver,
    private readonly cache: Cache,
  ) {}

  async verify(ctx: RequestContext, approval: ApprovalInput, permission: string, target: ScopeTarget): Promise<string> {
    if (ctx.actor.kind !== 'user' || !ctx.companyId) throw new AppError('FORBIDDEN');
    if (approval.userId === ctx.actor.userId) throw new AppError('SEGREGATION_OF_DUTIES');

    const attempts = await this.cache.slidingWindowHit(`pin:${approval.userId}`, PIN_WINDOW_SECONDS);
    if (attempts !== null && attempts > MAX_PIN_ATTEMPTS) {
      throw new AppError('RATE_LIMITED', undefined, { retryAfterSeconds: PIN_WINDOW_SECONDS });
    }

    const approver = await this.uow.read(ctx, (db) =>
      db
        .selectFrom('core.users')
        .select(['pos_pin_hash', 'status', 'permissions_version'])
        .where('id', '=', approval.userId)
        .executeTakeFirst(),
    );
    const pinOk = await this.hasher.verify(approver?.pos_pin_hash, approval.pin);
    if (!approver || !pinOk || approver.status !== 'ACTIVE') {
      throw new AppError('APPROVAL_REQUIRED', 'PIN du responsable incorrect');
    }

    const grants = await this.permissions.grants(approval.userId, ctx.companyId, 'POS', approver.permissions_version, ctx.surface);
    if (!grants.allows(permission, target)) {
      throw new AppError('APPROVAL_REQUIRED', 'Le responsable ne détient pas ce droit sur ce magasin', { permission });
    }
    return approval.userId;
  }
}
