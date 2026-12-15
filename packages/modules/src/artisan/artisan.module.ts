import { Module } from '@nestjs/common';
import { ARTISAN_ACCOUNTS } from '../platform';
import { SalesModule } from '../sales';
import { ArtisanApplications } from './application/artisan-applications';
import { ErpArtisanController, ShopArtisanController } from './interface/artisan.controller';

/** Artisans : demandes « Devenir artisan », validation, profil, métiers et zones. */
@Module({
  imports: [SalesModule],
  controllers: [ShopArtisanController, ErpArtisanController],
  providers: [ArtisanApplications, { provide: ARTISAN_ACCOUNTS, useExisting: ArtisanApplications }],
  exports: [ARTISAN_ACCOUNTS],
})
export class ArtisanModule {}
