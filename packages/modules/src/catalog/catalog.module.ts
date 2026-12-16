import { Module } from '@nestjs/common';
import { CatalogAdmin } from './application/catalog-admin';
import { CatalogApi } from './application/catalog-api';
import { CatalogQueries } from './application/catalog-queries';
import { ErpCatalogAdminController } from './interface/catalog-admin.controller';
import { ErpCatalogController } from './interface/catalog.controller';

/** Produits, variantes, unités, codes-barres, traductions, taxes. */
@Module({
  controllers: [ErpCatalogController, ErpCatalogAdminController],
  providers: [CatalogApi, CatalogQueries, CatalogAdmin],
  exports: [CatalogApi, CatalogQueries],
})
export class CatalogModule {}
