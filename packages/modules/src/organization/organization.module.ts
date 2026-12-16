import { Module } from '@nestjs/common';
import { OrganizationService } from './application/organization-service';
import { OrganizationController } from './interface/organization.controller';

/** Société, agences, magasins, entrepôts, départements, numérotation, paramètres. */
@Module({
  controllers: [OrganizationController],
  providers: [OrganizationService],
  exports: [OrganizationService],
})
export class OrganizationModule {}
