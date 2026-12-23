import { Controller, HttpCode, Post } from '@nestjs/common';
import type { RequestContext } from '@erp/kernel';
import { z } from 'zod';
import { ApiSurface, Ctx, Doc, RoutePriority } from '../../platform';
import { RouteNotifications } from '../application/route-notifications';

/**
 * L'application mobile appelle cette route avant de lire sa boîte de réception
 * (`mobile/v1/notifications`) : elle crée les notifications des tournées
 * (tournée prête, démarrée, clôture à valider, clôture validée).
 */
@ApiSurface('MOBILE')
@Controller('mobile/v1/route-notifications')
export class MobileRouteNotificationsController {
  constructor(private readonly notes: RouteNotifications) {}

  @Post('sync')
  @HttpCode(200)
  @RoutePriority('P2')
  @Doc({ summary: 'Crée mes notifications de tournée manquantes', response: z.object({ created: z.number().int() }) })
  sync(@Ctx() ctx: RequestContext): Promise<{ created: number }> {
    return this.notes.sync(ctx);
  }
}
