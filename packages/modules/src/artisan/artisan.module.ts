import { Module } from '@nestjs/common';
import { ARTISAN_ACCOUNTS } from '../platform';
import { SalesModule } from '../sales';
import { ArtisanApplications } from './application/artisan-applications';
import { Artisans } from './application/artisans';
import { ServiceRequests } from './application/requests';
import { ErpArtisanController, ShopArtisanController } from './interface/artisan-application.controller';
import { ArtisanController } from './interface/artisan.controller';

/**
 * Artisans : profils et vérification (accès au tarif artisan), zones, paliers,
 * demandes de service, devis, rendez-vous, avis (ERP) ; demande « Devenir
 * artisan » envoyée depuis l'application mobile et sa file de validation.
 */
@Module({
  imports: [SalesModule],
  controllers: [ArtisanController, ShopArtisanController, ErpArtisanController],
  providers: [Artisans, ServiceRequests, ArtisanApplications, { provide: ARTISAN_ACCOUNTS, useExisting: ArtisanApplications }],
  exports: [ARTISAN_ACCOUNTS],
})
export class ArtisanModule {}
