import { type DynamicModule, Module } from '@nestjs/common';
import { CatalogModule } from '../catalog';
import { InventoryModule } from '../inventory';
import { PricingModule } from '../pricing';
import { SalesModule } from '../sales';
import { Carts } from './application/carts';
import { Checkout } from './application/checkout';
import { ECOMMERCE_OPTIONS, type EcommerceOptions, ShopContext } from './application/shop-context';
import { ShopQueries } from './application/shop-queries';
import { ShopController } from './interface/shop.controller';

/** Paniers, checkout, expéditions, paiements en ligne, avis. */
@Module({})
export class EcommerceModule {
  static forRoot(options: EcommerceOptions): DynamicModule {
    return {
      module: EcommerceModule,
      imports: [CatalogModule, PricingModule, InventoryModule, SalesModule],
      controllers: [ShopController],
      providers: [{ provide: ECOMMERCE_OPTIONS, useValue: options }, ShopContext, Carts, Checkout, ShopQueries],
    };
  }
}
