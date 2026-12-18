import { Module } from '@nestjs/common';
import { NotificationModule } from '../notification';
import { SalesModule } from '../sales';
import { CrmService } from './application/crm';
import { CrmController } from './interface/crm.controller';

/** Relation client : prospects, interactions, réclamations, consentements. */
@Module({
  imports: [SalesModule, NotificationModule],
  controllers: [CrmController],
  providers: [CrmService],
})
export class CrmModule {}
