import { describe, expect, it } from 'vitest';
import { businessDate } from './clock';
import { Grants } from './grants';
import { Money } from './money';
import { Quantity } from './quantity';

describe('Money', () => {
  it('additionne sans erreur de flottant', () => {
    expect(Money.of('0.10').add(Money.of('0.20')).toString()).toBe('0.30');
    expect(Money.sum(Array.from({ length: 10 }, () => Money.of('0.1'))).toString()).toBe('1.00');
  });

  it('arrondit au centime, demi vers l’extérieur (comme round() de PostgreSQL)', () => {
    expect(Money.of('2.345').round().toString()).toBe('2.35');
    expect(Money.of('2.344').round().toString()).toBe('2.34');
    expect(Money.of('-2.345').round().toString()).toBe('-2.35');
  });

  it('garde toute la précision jusqu’à l’arrondi final', () => {
    expect(Money.of('100').div(3).mul(3).round().toString()).toBe('100.00');
  });

  it('refuse les valeurs non décimales et les devises mélangées', () => {
    expect(() => Money.of('12,50')).toThrow(TypeError);
    expect(() => Money.of(Number.NaN)).toThrow(TypeError);
    expect(() => Money.of('1', 'DZD').add(Money.of('1', 'EUR'))).toThrow(TypeError);
    expect(() => Money.of('1').div(0)).toThrow(RangeError);
  });

  it('sérialise en chaîne à 2 décimales', () => {
    expect(JSON.stringify({ total: Money.of('1250') })).toBe('{"total":"1250.00"}');
  });
});

describe('Quantity', () => {
  it('compte ses décimales significatives', () => {
    expect(Quantity.of('2.500').decimalPlaces()).toBe(1);
    expect(Quantity.of('3').decimalPlaces()).toBe(0);
  });

  it('convertit en unité de base au millième', () => {
    expect(Quantity.of('2').mul('4.0000').round().toString()).toBe('8.000');
    expect(Quantity.of('0.3333').mul(3).round().toString()).toBe('1.000');
  });
});

describe('businessDate', () => {
  it('calcule la journée métier en Africa/Algiers (UTC+1)', () => {
    expect(businessDate(new Date('2026-12-31T23:30:00Z'))).toBe('2027-01-01');
    expect(businessDate(new Date('2026-12-31T22:59:00Z'))).toBe('2026-12-31');
  });
});

describe('Grants', () => {
  const companyWide = { permission: 'sales.read', branchId: null, storeId: null, warehouseId: null };
  const branchA = { permission: 'stock.read', branchId: 'A', storeId: null, warehouseId: null };
  const storeS1 = { permission: 'pos.sell', branchId: 'A', storeId: 'S1', warehouseId: null };

  it('un droit société couvre tout', () => {
    const g = Grants.of([companyWide]);
    expect(g.allows('sales.read', { branchId: 'B', storeId: 'S9' })).toBe(true);
    expect(g.branchesFor('sales.read')).toBe('*');
  });

  it('un droit d’agence couvre les magasins de l’agence, pas les autres agences', () => {
    const g = Grants.of([branchA, { ...branchA, permission: 'pos.sell' }]);
    expect(g.allows('stock.read', { branchId: 'A' })).toBe(true);
    expect(g.allows('pos.sell', { branchId: 'A', storeId: 'S1' })).toBe(true);
    expect(g.allows('stock.read', { branchId: 'B' })).toBe(false);
    expect(g.branchesFor('stock.read')).toEqual(['A']);
  });

  it('un droit de magasin ne couvre ni l’agence ni un autre magasin', () => {
    const g = Grants.of([storeS1]);
    expect(g.allows('pos.sell', { branchId: 'A', storeId: 'S1' })).toBe(true);
    expect(g.allows('pos.sell', { branchId: 'A', storeId: 'S2' })).toBe(false);
    expect(g.allows('pos.sell', { branchId: 'A' })).toBe(false);
  });

  it('sans cible, seul un droit société suffit ; hasAnywhere sert au contrôle de route', () => {
    const g = Grants.of([storeS1]);
    expect(g.allows('pos.sell')).toBe(false);
    expect(g.hasAnywhere('pos.sell')).toBe(true);
    expect(g.hasAnywhere('sales.read')).toBe(false);
  });

  it('le périmètre RLS est l’union des agences, ou * dès qu’un droit société existe', () => {
    expect(Grants.of([branchA, storeS1]).rlsBranches()).toEqual(['A']);
    expect(Grants.of([branchA, companyWide]).rlsBranches()).toBe('*');
    expect(Grants.none().rlsBranches()).toEqual([]);
  });
});
