export { PricingModule } from './pricing.module';
export { PricingApi, type PricedLine, type PriceRequestLine, type PricingContext, type ValidCoupon } from './application/pricing-api';
export {
  computeLineAmounts,
  computeStampDuty,
  computeTotals,
  totalsToStrings,
  type DocumentTotals,
  type LineAmounts,
  type StampDutyPolicy,
} from './domain/line-pricing';
export { bestPromotion, promotionDiscount, type AppliedPromotion, type AutomaticPromotion } from './domain/promotions';
