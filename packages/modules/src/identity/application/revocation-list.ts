import { Injectable } from '@nestjs/common';
import { Cache } from '../../platform';
import { TokenService } from '../infrastructure/tokens';

/**
 * Sessions révoquées, gardées en Redis le temps de vie d'un jeton d'accès : un
 * jeton encore valide d'une session révoquée est refusé immédiatement.
 */
@Injectable()
export class RevocationList {
  constructor(
    private readonly cache: Cache,
    private readonly tokens: TokenService,
  ) {}

  async revoke(sessionIds: readonly string[]): Promise<void> {
    await Promise.all(sessionIds.map((sid) => this.cache.set(`revoked:${sid}`, '1', this.tokens.accessTtlSeconds + 30)));
  }

  /** true : révoquée ; false : valide ; null : Redis indisponible (le jeton court fait foi). */
  isRevoked(sessionId: string): Promise<boolean | null> {
    return this.cache.exists(`revoked:${sessionId}`);
  }
}
