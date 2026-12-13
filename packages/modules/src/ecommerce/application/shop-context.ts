import { Inject, Injectable } from '@nestjs/common';
import { AppError, Grants, type RequestContext } from '@erp/kernel';
import type { TraceInfo } from '../../platform';

export interface EcommerceOptions {
  /** Société dont la boutique publique expose le catalogue. */
  readonly shopCompanyId: string | null;
}

export const ECOMMERCE_OPTIONS = Symbol('ECOMMERCE_OPTIONS');

/** Contexte des visiteurs anonymes de la boutique : lecture seule, pool « shop ». */
@Injectable()
export class ShopContext {
  constructor(@Inject(ECOMMERCE_OPTIONS) private readonly options: EcommerceOptions) {}

  visitor(trace: TraceInfo, locale: 'fr' | 'ar' | 'en'): RequestContext {
    if (!this.options.shopCompanyId) {
      throw new AppError('CONFIG_MISSING', 'Boutique non paramétrée', { setting: 'SHOP_COMPANY_ID' });
    }
    return {
      requestId: trace.requestId,
      traceId: trace.traceId,
      traceparent: trace.traceparent,
      actor: { kind: 'system', job: 'shop-visitor' },
      audience: 'WEB',
      surface: 'shop',
      locale,
      companyId: this.options.shopCompanyId,
      branchIds: '*',
      grants: Grants.none(),
    };
  }
}
