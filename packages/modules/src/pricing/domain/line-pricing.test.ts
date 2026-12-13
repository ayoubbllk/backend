import { Money, Quantity } from '@erp/kernel';
import { describe, expect, it } from 'vitest';
import { computeLineAmounts, computeStampDuty, computeTotals } from './line-pricing';

const ttc = (unit: string, qty: string, rate = '19.00', discount = '0') =>
  computeLineAmounts({ quantity: Quantity.of(qty), unitPrice: Money.of(unit), discount: Money.of(discount), taxRatePercent: rate, pricesIncludeTax: true });
const ht = (unit: string, qty: string, rate = '19.00', discount = '0') =>
  computeLineAmounts({ quantity: Quantity.of(qty), unitPrice: Money.of(unit), discount: Money.of(discount), taxRatePercent: rate, pricesIncludeTax: false });

describe('computeLineAmounts', () => {
  it('ventile une ligne TTC en HT + TVA exactement', () => {
    const l = ttc('4500.00', '2');
    expect(l.lineTotal.toString()).toBe('9000.00');
    expect(l.taxBase.toString()).toBe('7563.03');
    expect(l.tax.toString()).toBe('1436.97');
    expect(l.taxBase.add(l.tax).eq(l.totalInclTax)).toBe(true);
  });

  it('ajoute la TVA à une ligne HT (liste B2B)', () => {
    const l = ht('1100.00', '3');
    expect(l.taxBase.toString()).toBe('3300.00');
    expect(l.tax.toString()).toBe('627.00');
    expect(l.totalInclTax.toString()).toBe('3927.00');
  });

  it('applique la remise avant la TVA', () => {
    const l = ttc('1000.00', '1', '19.00', '100.00');
    expect(l.lineTotal.toString()).toBe('900.00');
    expect(l.discount.toString()).toBe('100.00');
  });

  it('refuse une remise négative ou supérieure au montant', () => {
    expect(() => ttc('10.00', '1', '19.00', '10.01')).toThrow(/Remise/);
    expect(() => computeLineAmounts({ quantity: Quantity.of('1'), unitPrice: Money.of('10'), discount: Money.of('-1'), taxRatePercent: '19', pricesIncludeTax: true })).toThrow(/négative/);
  });

  it('HT + TVA = TTC au centime pour toute combinaison (invariant)', () => {
    for (let cents = 1; cents <= 3000; cents += 7) {
      for (const qty of ['1', '3', '2.5', '0.125']) {
        for (const rate of ['0', '9.00', '19.00']) {
          const unit = (cents / 100).toFixed(2);
          const l = ttc(unit, qty, rate);
          expect(l.taxBase.add(l.tax).eq(l.lineTotal)).toBe(true);
          expect(l.tax.isNegative()).toBe(false);
        }
      }
    }
  });
});

describe('computeTotals', () => {
  it('somme les lignes et ajoute port et timbre', () => {
    const totals = computeTotals([ttc('4500.00', '2'), ttc('1250.00', '1')], Money.of('400'), Money.of('10'));
    expect(totals.grandTotal.toString()).toBe('10660.00');
    expect(totals.subtotal.add(totals.taxTotal).add(totals.shippingTotal).add(totals.stampDuty).eq(totals.grandTotal)).toBe(true);
  });
});

describe('computeStampDuty', () => {
  const policy = { enabled: true, ratePercent: '1', minimum: '5.00', maximum: '2500.00' };

  it('est nul si désactivé ou sans espèces', () => {
    expect(computeStampDuty({ ...policy, enabled: false }, Money.of('1000')).toString()).toBe('0.00');
    expect(computeStampDuty(policy, Money.zero()).toString()).toBe('0.00');
  });

  it('applique taux, plancher et plafond paramétrés', () => {
    expect(computeStampDuty(policy, Money.of('100')).toString()).toBe('5.00');
    expect(computeStampDuty(policy, Money.of('12345')).toString()).toBe('123.45');
    expect(computeStampDuty(policy, Money.of('1000000')).toString()).toBe('2500.00');
  });
});
