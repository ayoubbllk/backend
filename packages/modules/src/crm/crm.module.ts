import { Module } from '@nestjs/common';
import { NotificationModule } from '../notification';
import { SalesModule } from '../sales';
import { ClientComplaints } from './application/client-complaints';
import { CrmService } from './application/crm';
import { ClientComplaintsController } from './interface/client-complaints.controller';
import { CrmController } from './interface/crm.controller';

/** Relation client : prospects, interactions, réclamations, consentements. */
@Module({
  imports: [SalesModule, NotificationModule],
  controllers: [CrmController, ClientComplaintsController],
  providers: [CrmService, ClientComplaints],
})
export class CrmModule {}
