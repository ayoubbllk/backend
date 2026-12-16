import { Decimal } from '@erp/kernel';
import { describe, expect, it } from 'vitest';
import { allocateLandedCosts } from './goods-receipts';

const d = (v: string | number) => new Decimal(v);

describe('Répartition des frais d’approche', () => {
  // Ligne A : 100 sacs à 500 DA (50 000 DA, 50 kg/sac) ; ligne B : 10 rouleaux à 5 000 DA (50 000 DA, 20 kg).
  const lines = [
    { quantity: d(100), value: d(50_000), weight: d(50) },
    { quantity: d(10), value: d(50_000), weight: d(20) },
  ];

  it('à la valeur : chaque ligne porte sa part de la valeur d’achat', () => {
    const [a, b] = allocateLandedCosts(lines, [{ amount: d(10_000), method: 'VALUE' }]);
    expect(a!.toFixed(4)).toBe('50.0000'); // 5 000 DA / 100 sacs
    expect(b!.toFixed(4)).toBe('500.0000'); // 5 000 DA / 10 rouleaux
  });

  it('à la quantité et au poids, frais cumulés', () => {
    const [a, b] = allocateLandedCosts(lines, [
      { amount: d(1_100), method: 'QTY' },
      { amount: d(5_200), method: 'WEIGHT' },
    ]);
    // QTY : 10 DA par unité ; poids : 5 000 kg contre 200 kg → 5 000 et 200 DA
    expect(a!.toFixed(4)).toBe('60.0000');
    expect(b!.toFixed(4)).toBe('30.0000');
  });

  it('refuse une répartition au poids sans poids renseigné', () => {
    expect(() => allocateLandedCosts([{ quantity: d(1), value: d(10), weight: null }], [{ amount: d(5), method: 'WEIGHT' }])).toThrow();
  });

  it('sans frais, aucun surcoût', () => {
    expect(allocateLandedCosts(lines, []).map((x) => x.toFixed(4))).toEqual(['0.0000', '0.0000']);
  });
});
