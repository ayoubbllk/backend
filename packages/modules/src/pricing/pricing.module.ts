import { Module } from '@nestjs/common';
import { CatalogModule } from '../catalog';
import { PricingApi } from './application/pricing-api';

/** Listes de prix, promotions, coupons, dérogations : le prix est toujours calculé côté serveur. */
@Module({
  imports: [CatalogModule],
  providers: [PricingApi],
  exports: [PricingApi],
})
export class PricingModule {}
