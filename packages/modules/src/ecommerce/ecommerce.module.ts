import { type DynamicModule, Module } from '@nestjs/common';
import { CatalogModule } from '../catalog';
import { InventoryModule } from '../inventory';
import { PricingModule } from '../pricing';
import { SalesModule } from '../sales';
import { Carts } from './application/carts';
import { Checkout } from './application/checkout';
import { ACCOUNT_PROVISIONER } from '../platform';
import { ShopAccountProvisioner } from './application/shop-account-provisioner';
import { ECOMMERCE_OPTIONS, type EcommerceOptions, ShopContext } from './application/shop-context';
import { OnlineOrders } from './application/online-orders';
import { ShopAdmin } from './application/shop-admin';
import { ShopQueries } from './application/shop-queries';
import { EcommerceAdminController } from './interface/ecommerce-admin.controller';
import { ShopController } from './interface/shop.controller';
import { MobileCheckout } from './application/mobile-checkout';
import { MobileShopController } from './interface/mobile-shop.controller';
import { AccountLanguage, AccountLanguageController } from './interface/account-language.controller';

/** Boutique (paniers, checkout) et son administration : commandes en ligne, expéditions, tarifs, paiements, avis, paniers. */
@Module({})
export class EcommerceModule {
  static forRoot(options: EcommerceOptions): DynamicModule {
    return {
      module: EcommerceModule,
      imports: [CatalogModule, PricingModule, InventoryModule, SalesModule],
      controllers: [ShopController, EcommerceAdminController, MobileShopController, AccountLanguageController],
      providers: [
        { provide: ECOMMERCE_OPTIONS, useValue: options },
        ShopContext,
        Carts,
        Checkout,
        OnlineOrders,
        ShopAdmin,
        ShopQueries,
        MobileCheckout,
        AccountLanguage,
        // Port de l'inscription en ligne (identity le résout à l'exécution)
        { provide: ACCOUNT_PROVISIONER, useClass: ShopAccountProvisioner },
      ],
      exports: [ACCOUNT_PROVISIONER],
    };
  }
}
