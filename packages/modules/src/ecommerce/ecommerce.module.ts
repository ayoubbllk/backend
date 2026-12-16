import { type DynamicModule, Module } from '@nestjs/common';
import { CatalogModule } from '../catalog';
import { InventoryModule } from '../inventory';
import { PricingModule } from '../pricing';
import { SalesModule } from '../sales';
import { Carts } from './application/carts';
import { Checkout } from './application/checkout';
import { ECOMMERCE_OPTIONS, type EcommerceOptions, ShopContext } from './application/shop-context';
import { OnlineOrders } from './application/online-orders';
import { ShopAdmin } from './application/shop-admin';
import { EcommerceAdminController } from './interface/ecommerce-admin.controller';
import { ShopController } from './interface/shop.controller';

/** Boutique (paniers, checkout) et son administration : commandes en ligne, expéditions, tarifs, paiements, avis, paniers. */
@Module({})
export class EcommerceModule {
  static forRoot(options: EcommerceOptions): DynamicModule {
    return {
      module: EcommerceModule,
      imports: [CatalogModule, PricingModule, InventoryModule, SalesModule],
      controllers: [ShopController, EcommerceAdminController],
      providers: [{ provide: ECOMMERCE_OPTIONS, useValue: options }, ShopContext, Carts, Checkout, OnlineOrders, ShopAdmin],
    };
  }
}
