import { Module } from '@nestjs/common';
import { CatalogApi } from './application/catalog-api';
import { CatalogQueries } from './application/catalog-queries';
import { ErpCatalogController } from './interface/catalog.controller';

/** Produits, variantes, unités, codes-barres, traductions, taxes. */
@Module({
  controllers: [ErpCatalogController],
  providers: [CatalogApi, CatalogQueries],
  exports: [CatalogApi, CatalogQueries],
})
export class CatalogModule {}
