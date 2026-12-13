import { Controller, Get, HttpCode, Res } from '@nestjs/common';
import { ApiSurface, Cache, Database, LoadMonitor, Public, RoutePriority } from '@erp/modules/platform';
import type { FastifyReply } from 'fastify';

/**
 * Sondes : /health/live (le processus répond) et /health/ready (base et Redis
 * joignables). Le détail (pools, latence) n'est exposé que sur le réseau
 * d'administration, via le proxy.
 */
@ApiSurface('SYSTEM')
@Controller('health')
export class HealthController {
  private shuttingDown = false;

  constructor(
    private readonly database: Database,
    private readonly cache: Cache,
    private readonly load: LoadMonitor,
  ) {}

  markShuttingDown(): void {
    this.shuttingDown = true;
  }

  @Public()
  @Get('live')
  @HttpCode(200)
  @RoutePriority('P0')
  live(): { status: 'ok' } {
    return { status: 'ok' };
  }

  @Public()
  @Get('ready')
  @RoutePriority('P0')
  async ready(@Res({ passthrough: true }) reply: FastifyReply): Promise<Record<string, unknown>> {
    const [database, redis] = await Promise.all([
      this.database.ping().then(
        () => true,
        () => false,
      ),
      this.cache.ping(),
    ]);
    // Redis indisponible dégrade le service sans l'arrêter : seule la base conditionne la disponibilité.
    const ready = database && !this.shuttingDown;
    void reply.status(ready ? 200 : 503);
    return { status: ready ? 'ready' : 'unavailable', database, redis, pools: this.database.stats(), ...this.load.snapshot() };
  }
}
