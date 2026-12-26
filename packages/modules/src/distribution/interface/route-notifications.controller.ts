import { Controller, HttpCode, Post, Put } from '@nestjs/common';
import type { RequestContext } from '@erp/kernel';
import { z } from 'zod';
import { ApiSurface, Ctx, Doc, RoutePriority, ZBody } from '../../platform';
import { RouteNotifications } from '../application/route-notifications';
import { RoutePush } from '../application/route-push';

const pushTokenSchema = z.object({ token: z.string().min(1).max(4096).nullable() });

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

/**
 * Jeton Firebase du téléphone (notifications push, application fermée). L'app
 * l'envoie à chaque ouverture et quand Firebase le renouvelle ; `null` à la
 * déconnexion pour ne plus rien recevoir sur cet appareil.
 */
@ApiSurface('MOBILE')
@Controller('mobile/v1/devices')
export class MobilePushTokenController {
  constructor(private readonly push: RoutePush) {}

  @Put('push-token')
  @HttpCode(204)
  @RoutePriority('P2')
  @Doc({ summary: 'Enregistre le jeton push (Firebase) de ce téléphone' })
  async save(@Ctx() ctx: RequestContext, @ZBody(pushTokenSchema) body: z.infer<typeof pushTokenSchema>): Promise<void> {
    await this.push.savePushToken(ctx, body.token);
  }
}

/**
 * Même chose pour les comptes client et artisan (session `shop/v1`) : leurs
 * notifications (messages, demandes, travaux) arrivent aussi application fermée.
 */
@ApiSurface('WEB')
@Controller('shop/v1/devices')
export class ShopPushTokenController {
  constructor(private readonly push: RoutePush) {}

  @Put('push-token')
  @HttpCode(204)
  @RoutePriority('P2')
  @Doc({ summary: 'Enregistre le jeton push (Firebase) de ce téléphone (client, artisan)' })
  async save(@Ctx() ctx: RequestContext, @ZBody(pushTokenSchema) body: z.infer<typeof pushTokenSchema>): Promise<void> {
    await this.push.savePushToken(ctx, body.token);
  }
}
