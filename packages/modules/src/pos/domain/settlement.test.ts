import { AppError, Money } from '@erp/kernel';
import { describe, expect, it } from 'vitest';
import { cashBase, discountPercent, settle } from './settlement';

const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    return error instanceof AppError ? error.code : 'OTHER';
  }
  return 'NONE';
};

describe('settle', () => {
  it('paiement exact en espèces avec rendu de monnaie', () => {
    const s = settle(Money.of('9000'), [{ method: 'CASH', amount: Money.of('9000'), tendered: Money.of('10000') }]);
    expect(s.paymentStatus).toBe('PAID');
    expect(s.change.toString()).toBe('1000.00');
    expect(s.onCredit.toString()).toBe('0.00');
  });

  it('paiement mixte espèces + carte', () => {
    const s = settle(Money.of('9000'), [
      { method: 'CASH', amount: Money.of('4000') },
      { method: 'CIB_EDAHABIA', amount: Money.of('5000') },
    ]);
    expect(s.paymentStatus).toBe('PAID');
  });

  it('reste dû porté à crédit', () => {
    const s = settle(Money.of('9000'), [{ method: 'CASH', amount: Money.of('2000') }]);
    expect(s.paymentStatus).toBe('PARTIALLY_PAID');
    expect(s.onCredit.toString()).toBe('7000.00');
    expect(settle(Money.of('9000'), []).paymentStatus).toBe('UNPAID');
  });

  it('refuse un trop-perçu, un rendu hors espèces et des espèces insuffisantes', () => {
    expect(code(() => settle(Money.of('100'), [{ method: 'CASH', amount: Money.of('101') }]))).toBe('PAYMENT_MISMATCH');
    expect(code(() => settle(Money.of('100'), [{ method: 'CIB_EDAHABIA', amount: Money.of('100'), tendered: Money.of('100') }]))).toBe('PAYMENT_MISMATCH');
    expect(code(() => settle(Money.of('100'), [{ method: 'CASH', amount: Money.of('100'), tendered: Money.of('50') }]))).toBe('PAYMENT_MISMATCH');
    expect(code(() => settle(Money.of('100'), [{ method: 'CASH', amount: Money.of('0') }]))).toBe('PAYMENT_MISMATCH');
  });
});

describe('cashBase / discountPercent', () => {
  it('la part espèces est plafonnée au total', () => {
    expect(cashBase(Money.of('100'), [{ method: 'CASH', amount: Money.of('150') }]).toString()).toBe('100.00');
    expect(cashBase(Money.of('100'), [{ method: 'QR_CODE', amount: Money.of('100') }]).toString()).toBe('0.00');
  });

  it('pourcentage de remise sur le brut', () => {
    expect(discountPercent(Money.of('200'), Money.of('30')).toString()).toBe('15');
    expect(discountPercent(Money.zero(), Money.zero()).toString()).toBe('0');
  });
});
