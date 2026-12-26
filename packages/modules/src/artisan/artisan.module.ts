import { Module } from '@nestjs/common';
import { ARTISAN_ACCOUNTS } from '../platform';
import { SalesModule } from '../sales';
import { ArtisanApplications } from './application/artisan-applications';
import { MarketplaceNotifications } from './application/marketplace-notifications';
import { ArtisanDocuments } from './application/artisan-documents';
import { ArtisanJobs, RequestChats } from './application/artisan-jobs';
import { ClientServiceRequests } from './application/client-requests';
import { ArtisanDirectory } from './application/artisan-directory';
import { DirectJobs } from './application/direct-jobs';
import { Artisans } from './application/artisans';
import { ServiceRequests } from './application/requests';
import { ShopArtisanController } from './interface/artisan-application.controller';
import { ErpArtisanDocumentsController, ShopArtisanDocumentsController } from './interface/artisan-documents.controller';
import { ArtisanController } from './interface/artisan.controller';
import { ArtisanDirectoryController, ArtisanJobsController, ClientRequestsController, ErpRequestAttachmentsController, ErpRequestFollowUpController, RequestChatsController, DirectJobsController, ErpDirectJobsController } from './interface/client-requests.controller';

/**
 * Artisans : profils et vérification (accès au tarif artisan), zones, paliers,
 * demandes de service, devis, rendez-vous, avis (ERP) ; demande « Devenir
 * artisan » envoyée depuis l'application (validée par l'action ERP verify).
 */
@Module({
  imports: [SalesModule],
  controllers: [ArtisanController, ShopArtisanController, ShopArtisanDocumentsController, ErpArtisanDocumentsController, ClientRequestsController, ErpRequestAttachmentsController, ArtisanJobsController, RequestChatsController, ErpRequestFollowUpController, ArtisanDirectoryController, DirectJobsController, ErpDirectJobsController],
  providers: [Artisans, ServiceRequests, ArtisanApplications, ArtisanDocuments, ClientServiceRequests, ArtisanJobs, RequestChats, ArtisanDirectory, DirectJobs, MarketplaceNotifications, { provide: ARTISAN_ACCOUNTS, useExisting: ArtisanApplications }],
  exports: [ARTISAN_ACCOUNTS],
})
export class ArtisanModule {}
