import { Module } from '@nestjs/common';
import { NotificationDispatcher } from './application/dispatcher';
import { Inbox } from './application/inbox';
import { NotificationApi } from './application/notification-api';
import { Templates } from './application/templates';
import { ErpInboxController, MobileInboxController, ShopInboxController, TemplatesController } from './interface/notification.controller';

/** Notifications : boîtes de réception in-app, gabarits FR/AR, consommateur d'événements (worker). */
@Module({
  controllers: [ErpInboxController, ShopInboxController, TemplatesController, MobileInboxController],
  providers: [NotificationApi, Inbox, Templates, NotificationDispatcher],
  exports: [NotificationApi, NotificationDispatcher],
})
export class NotificationModule {}
