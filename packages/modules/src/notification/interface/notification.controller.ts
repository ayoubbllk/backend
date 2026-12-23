import { Controller, Get, HttpCode, Post, Put } from '@nestjs/common';
import { IdParam, Notification, type Page, pageOf } from '@erp/contracts';
import type { RequestContext } from '@erp/kernel';
import { z } from 'zod';
import { ApiSurface, Ctx, Doc, RequirePermission, RoutePriority, ZBody, ZParams, ZQuery } from '../../platform';
import { Inbox } from '../application/inbox';
import { Templates } from '../application/templates';

/** Routes de la boîte de réception in-app, communes aux surfaces (le jeton désigne l'utilisateur). */
abstract class InboxRoutes {
  constructor(protected readonly inbox: Inbox) {}

  @Get()
  @RoutePriority('P2')
  @Doc({ summary: 'Mes notifications (180 derniers jours)', response: pageOf(Notification.NotificationItem) })
  list(@Ctx() ctx: RequestContext, @ZQuery(Notification.NotificationQuery) q: z.infer<typeof Notification.NotificationQuery>): Promise<Page<Notification.NotificationItem>> {
    return this.inbox.list(ctx, q);
  }

  @Get('unread-count')
  @RoutePriority('P2')
  @Doc({ summary: 'Nombre de notifications non lues', response: Notification.UnreadCount })
  unread(@Ctx() ctx: RequestContext) {
    return this.inbox.unread(ctx);
  }

  @Post('read-all')
  @HttpCode(200)
  @RoutePriority('P2')
  @Doc({ summary: 'Tout marquer comme lu', response: Notification.UnreadCount })
  readAll(@Ctx() ctx: RequestContext) {
    return this.inbox.markAllRead(ctx);
  }

  @Post(':id/read')
  @HttpCode(200)
  @RoutePriority('P2')
  @Doc({ summary: 'Marquer une notification comme lue', response: Notification.UnreadCount })
  read(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }) {
    return this.inbox.markRead(ctx, p.id);
  }
}

@ApiSurface('ERP')
@Controller('erp/v1/notifications')
export class ErpInboxController extends InboxRoutes {
  constructor(inbox: Inbox) {
    super(inbox);
  }
}

@ApiSurface('WEB')
@Controller('shop/v1/notifications')
export class ShopInboxController extends InboxRoutes {
  constructor(inbox: Inbox) {
    super(inbox);
  }
}

/** Boîte de réception de l'application mobile (distributeur, admin, chef de magasin). */
@ApiSurface('MOBILE')
@Controller('mobile/v1/notifications')
export class MobileInboxController extends InboxRoutes {
  constructor(inbox: Inbox) {
    super(inbox);
  }
}

/** Gabarits de notification FR/AR (lot L). */
@ApiSurface('ERP')
@Controller('erp/v1/notification-templates')
export class TemplatesController {
  constructor(private readonly templates: Templates) {}

  @Get()
  @RequirePermission('settings.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Gabarits par code, canal et langue', response: z.array(Notification.Template) })
  list(@Ctx() ctx: RequestContext) {
    return this.templates.list(ctx);
  }

  @Get('deliveries')
  @RequirePermission('settings.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Envois des 30 derniers jours par canal et statut', response: Notification.DeliveryStats })
  deliveries(@Ctx() ctx: RequestContext) {
    return this.templates.deliveries(ctx);
  }

  @Post()
  @RequirePermission('settings.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Ajouter une langue ou un canal à un code existant', response: Notification.Template, status: 201 })
  create(@Ctx() ctx: RequestContext, @ZBody(Notification.CreateTemplateBody) body: z.infer<typeof Notification.CreateTemplateBody>) {
    return this.templates.create(ctx, body);
  }

  @Post('preview')
  @HttpCode(200)
  @RequirePermission('settings.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Aperçu d’un gabarit avec des valeurs d’exemple', response: Notification.TemplatePreview })
  preview(@ZBody(Notification.PreviewTemplateBody) body: z.infer<typeof Notification.PreviewTemplateBody>) {
    return this.templates.preview(body);
  }

  @Put(':id')
  @RequirePermission('settings.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Modifier le texte d’un gabarit (mêmes variables)', response: Notification.Template })
  update(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Notification.UpdateTemplateBody) body: z.infer<typeof Notification.UpdateTemplateBody>) {
    return this.templates.update(ctx, p.id, body);
  }
}
