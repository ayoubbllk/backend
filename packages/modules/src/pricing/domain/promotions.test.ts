import { Money, Quantity } from '@erp/kernel';
import { describe, expect, it } from 'vitest';
import { bestPromotion, promotionDiscount, type AutomaticPromotion } from './promotions';

const line = (qty: string, unitPrice: string, overrides: Partial<{ variantId: string; categoryId: string }> = {}) => ({
  variantId: overrides.variantId ?? 'v1',
  categoryId: overrides.categoryId ?? 'c1',
  quantity: Quantity.of(qty),
  gross: Money.of(unitPrice).mul(qty).round(),
});

const percent = (code: string, pct: string, target: AutomaticPromotion['target'] = { kind: 'ALL' }, minQty?: string): AutomaticPromotion => ({
  id: code,
  code,
  type: 'PERCENT',
  target,
  percent: pct,
  ...(minQty ? { minQty } : {}),
});

describe('Promotions automatiques', () => {
  it('pourcentage arrondi au centime sur le montant de la ligne', () => {
    expect(promotionDiscount(percent('P10', '10'), line('3', '1150')).toString()).toBe('345.00');
    expect(promotionDiscount(percent('P7', '7.5'), line('1', '650.33')).toString()).toBe('48.77');
  });

  it('« 3 achetés, 1 offert » : une unité offerte par groupe complet de 4', () => {
    const b3g1: AutomaticPromotion = { id: 'B', code: 'B3G1', type: 'BUY_X_GET_Y', target: { kind: 'ALL' }, buyQty: 3, getQty: 1 };
    expect(promotionDiscount(b3g1, line('3', '1200')).toString()).toBe('0.00');
    expect(promotionDiscount(b3g1, line('4', '1200')).toString()).toBe('1200.00');
    expect(promotionDiscount(b3g1, line('9', '1200')).toString()).toBe('2400.00');
  });

  it('montant par unité, plafonné au montant de la ligne', () => {
    const amount: AutomaticPromotion = { id: 'A', code: 'A', type: 'AMOUNT', target: { kind: 'ALL' }, amountPerUnit: '100' };
    expect(promotionDiscount(amount, line('4', '450')).toString()).toBe('400.00');
    expect(promotionDiscount(amount, line('2', '45')).toString()).toBe('90.00');
  });

  it('respecte la cible (catégories, variantes) et la quantité minimale', () => {
    expect(promotionDiscount(percent('C', '10', { kind: 'CATEGORIES', ids: ['c2'] }), line('1', '1000')).isZero()).toBe(true);
    expect(promotionDiscount(percent('V', '10', { kind: 'VARIANTS', ids: ['v1'] }), line('1', '1000')).toString()).toBe('100.00');
    expect(promotionDiscount(percent('M', '10', { kind: 'ALL' }, '10'), line('9', '100')).isZero()).toBe(true);
    expect(promotionDiscount(percent('M', '10', { kind: 'ALL' }, '10'), line('10', '100')).toString()).toBe('100.00');
  });

  it('une seule promotion par ligne : la plus avantageuse, sans cumul', () => {
    const best = bestPromotion([percent('P5', '5'), percent('P15', '15'), percent('P10', '10')], line('1', '2000'));
    expect(best).toMatchObject({ code: 'P15' });
    expect(best?.discount.toString()).toBe('300.00');
    expect(bestPromotion([percent('X', '10', { kind: 'VARIANTS', ids: ['autre'] })], line('1', '2000'))).toBeNull();
  });
});
