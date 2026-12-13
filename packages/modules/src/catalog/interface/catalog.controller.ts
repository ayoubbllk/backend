import { Controller, Get } from '@nestjs/common';
import { Catalog, type Page, pageOf } from '@erp/contracts';
import type { RequestContext } from '@erp/kernel';
import { ApiSurface, Ctx, Doc, RequirePermission, RoutePriority, ZQuery } from '../../platform';
import { CatalogQueries } from '../application/catalog-queries';

@ApiSurface('ERP')
@Controller('erp/v1/catalog')
export class ErpCatalogController {
  constructor(private readonly queries: CatalogQueries) {}

  @Get('variants')
  @RequirePermission('catalog.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Variantes du catalogue (recherche, pagination par curseur)', response: pageOf(Catalog.VariantSummary) })
  list(@Ctx() ctx: RequestContext, @ZQuery(Catalog.VariantListQuery) query: Catalog.VariantListQuery): Promise<Page<Catalog.VariantSummary>> {
    return this.queries.listVariants(ctx, query);
  }
}
