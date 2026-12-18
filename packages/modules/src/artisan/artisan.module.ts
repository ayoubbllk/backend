import { Module } from '@nestjs/common';
import { ARTISAN_ACCOUNTS } from '../platform';
import { SalesModule } from '../sales';
import { ArtisanApplications } from './application/artisan-applications';
import { ArtisanDocuments } from './application/artisan-documents';
import { Artisans } from './application/artisans';
import { ServiceRequests } from './application/requests';
import { ShopArtisanController } from './interface/artisan-application.controller';
import { ErpArtisanDocumentsController, ShopArtisanDocumentsController } from './interface/artisan-documents.controller';
import { ArtisanController } from './interface/artisan.controller';

/**
 * Artisans : profils et vérification (accès au tarif artisan), zones, paliers,
 * demandes de service, devis, rendez-vous, avis (ERP) ; demande « Devenir
 * artisan » envoyée depuis l'application (validée par l'action ERP verify).
 */
@Module({
  imports: [SalesModule],
  controllers: [ArtisanController, ShopArtisanController, ShopArtisanDocumentsController, ErpArtisanDocumentsController],
  providers: [Artisans, ServiceRequests, ArtisanApplications, ArtisanDocuments, { provide: ARTISAN_ACCOUNTS, useExisting: ArtisanApplications }],
  exports: [ARTISAN_ACCOUNTS],
})
export class ArtisanModule {}
