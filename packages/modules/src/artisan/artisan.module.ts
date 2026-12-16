import { Module } from '@nestjs/common';
import { SalesModule } from '../sales';
import { Artisans } from './application/artisans';
import { ServiceRequests } from './application/requests';
import { ArtisanController } from './interface/artisan.controller';

/** Artisans : profils et vérification (accès au tarif artisan), zones, paliers, demandes de service, devis, rendez-vous, avis. */
@Module({
  imports: [SalesModule],
  controllers: [ArtisanController],
  providers: [Artisans, ServiceRequests],
})
export class ArtisanModule {}
