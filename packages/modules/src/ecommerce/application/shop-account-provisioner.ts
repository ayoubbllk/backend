import { Inject, Injectable } from '@nestjs/common';
import { AppError } from '@erp/kernel';
import type { AccountProvisioner, ShopAccountProfile, TxContext } from '../../platform';
import { ShopCustomers } from '../../sales';
import { ECOMMERCE_OPTIONS, type EcommerceOptions } from './shop-context';

/** Les comptes de la boutique sont créés dans la société qu'elle expose (SHOP_COMPANY_ID). */
@Injectable()
export class ShopAccountProvisioner implements AccountProvisioner {
  constructor(
    @Inject(ECOMMERCE_OPTIONS) private readonly options: EcommerceOptions,
    private readonly customers: ShopCustomers,
  ) {}

  companyId(): string {
    if (!this.options.shopCompanyId) {
      throw new AppError('CONFIG_MISSING', 'Boutique non paramétrée', { setting: 'SHOP_COMPANY_ID' });
    }
    return this.options.shopCompanyId;
  }

  assertPhoneAvailable(tx: TxContext, phone: string, userId: string | null): Promise<void> {
    return this.customers.assertPhoneAvailable(tx, phone, userId);
  }

  provision(tx: TxContext, profile: ShopAccountProfile): Promise<{ customerId: string }> {
    return this.customers.provision(tx, profile);
  }
}
