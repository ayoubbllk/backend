import { Module } from '@nestjs/common';
import { CatalogModule } from '../catalog';
import { PricingAdmin } from './application/pricing-admin';
import { PricingApi } from './application/pricing-api';
import { ErpPricingController } from './interface/pricing.controller';

/** Listes de prix, promotions, coupons, dérogations : le prix est toujours calculé côté serveur. */
@Module({
  imports: [CatalogModule],
  controllers: [ErpPricingController],
  providers: [PricingApi, PricingAdmin],
  exports: [PricingApi],
})
export class PricingModule {}
