import { AppError, Decimal, Money, type Quantity } from '@erp/kernel';

export interface LineAmountsInput {
  readonly quantity: Quantity;
  readonly unitPrice: Money;
  readonly discount: Money;
  /** Taux de TVA en pourcentage, ex. "19.00". */
  readonly taxRatePercent: string;
  /** Prix TTC (liste B2C) ou HT (liste B2B) selon catalog.price_lists.prices_include_tax. */
  readonly pricesIncludeTax: boolean;
}

export interface LineAmounts {
  /** Quantité × prix unitaire, arrondi au centime. */
  readonly gross: Money;
  readonly discount: Money;
  /** Montant de la ligne après remise, dans le mode de la liste (sales.order_lines.line_total). */
  readonly lineTotal: Money;
  readonly taxBase: Money;
  readonly tax: Money;
  readonly totalInclTax: Money;
}

/**
 * Montants d'une ligne. Arrondi au centime une fois par montant, en fin de
 * calcul ; la TVA d'une ligne TTC est la différence TTC − HT, de sorte que
 * HT + TVA = TTC au centime près, toujours.
 */
export function computeLineAmounts(input: LineAmountsInput): LineAmounts {
  if (input.discount.isNegative()) {
    throw new AppError('BUSINESS_RULE_VIOLATED', 'Remise négative');
  }
  const gross = input.unitPrice.mul(input.quantity.value).round();
  if (input.discount.gt(gross)) {
    throw new AppError('BUSINESS_RULE_VIOLATED', 'Remise supérieure au montant de la ligne');
  }
  const lineTotal = gross.sub(input.discount).round();
  const rate = new Decimal(input.taxRatePercent).dividedBy(100);

  if (input.pricesIncludeTax) {
    const taxBase = lineTotal.div(rate.plus(1)).round();
    return { gross, discount: input.discount, lineTotal, taxBase, tax: lineTotal.sub(taxBase), totalInclTax: lineTotal };
  }
  const tax = lineTotal.mul(rate).round();
  return { gross, discount: input.discount, lineTotal, taxBase: lineTotal, tax, totalInclTax: lineTotal.add(tax) };
}

export interface DocumentTotals {
  readonly subtotal: Money;
  readonly discountTotal: Money;
  readonly taxTotal: Money;
  readonly shippingTotal: Money;
  readonly stampDuty: Money;
  readonly grandTotal: Money;
}

/** Totaux d'un document : HT, TVA et remises sommés ligne à ligne ; total = TTC + port + timbre. */
export function computeTotals(lines: readonly LineAmounts[], shipping: Money = Money.zero(), stampDuty: Money = Money.zero()): DocumentTotals {
  const subtotal = Money.sum(lines.map((l) => l.taxBase));
  const taxTotal = Money.sum(lines.map((l) => l.tax));
  const discountTotal = Money.sum(lines.map((l) => l.discount));
  const totalInclTax = Money.sum(lines.map((l) => l.totalInclTax));
  return {
    subtotal,
    discountTotal,
    taxTotal,
    shippingTotal: shipping,
    stampDuty,
    grandTotal: totalInclTax.add(shipping).add(stampDuty),
  };
}

export function totalsToStrings(totals: DocumentTotals): Record<keyof DocumentTotals, string> {
  return {
    subtotal: totals.subtotal.toString(),
    discountTotal: totals.discountTotal.toString(),
    taxTotal: totals.taxTotal.toString(),
    shippingTotal: totals.shippingTotal.toString(),
    stampDuty: totals.stampDuty.toString(),
    grandTotal: totals.grandTotal.toString(),
  };
}

export interface StampDutyPolicy {
  readonly enabled: boolean;
  /** Pourcentage appliqué au montant réglé en espèces. */
  readonly ratePercent: string;
  readonly minimum: string;
  readonly maximum: string | null;
}

/**
 * Droit de timbre sur la part réglée en espèces. Taux, plancher et plafond sont
 * paramétrés (core.settings « sales.stamp_duty ») : aucune valeur fiscale n'est
 * codée en dur, elles restent à valider par le comptable.
 */
export function computeStampDuty(policy: StampDutyPolicy, cashBase: Money): Money {
  if (!policy.enabled || !cashBase.isPositive()) return Money.zero(cashBase.currency);
  let duty = cashBase.mul(new Decimal(policy.ratePercent).dividedBy(100)).round();
  const minimum = Money.of(policy.minimum, cashBase.currency);
  if (duty.lt(minimum)) duty = minimum;
  if (policy.maximum !== null) duty = duty.min(Money.of(policy.maximum, cashBase.currency));
  return duty;
}
