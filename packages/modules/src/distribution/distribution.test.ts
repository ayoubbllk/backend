import { Distribution } from '@erp/contracts';
import { describe, expect, it } from 'vitest';
import { deviceTime, pointInRoute } from './application/device-time';

const NOW = new Date('2026-12-15T10:00:00Z');
const at = (iso: string) => new Date(iso);

describe('heure du téléphone', () => {
  it('garde l’heure de l’appareil pour une action faite hors ligne', () => {
    expect(deviceTime('2026-12-15T08:30:00Z', NOW)).toEqual(at('2026-12-15T08:30:00Z'));
  });

  it('remplace une heure absurde (horloge déréglée) par celle du serveur', () => {
    expect(deviceTime('2026-12-15T11:00:00Z', NOW)).toEqual(NOW); // 1 h dans le futur
    expect(deviceTime('2026-12-10T10:00:00Z', NOW)).toEqual(NOW); // 5 jours avant
    expect(deviceTime('2026-12-15T10:04:00Z', NOW)).toEqual(at('2026-12-15T10:04:00Z')); // petit décalage toléré
  });
});

describe('positions GPS de la tournée', () => {
  const started = at('2026-12-15T07:00:00Z');

  it('accepte les points pendant la tournée en cours', () => {
    expect(pointInRoute(at('2026-12-15T09:00:00Z'), started, null, NOW)).toBe(true);
  });

  it('refuse les points avant le départ ou dans le futur', () => {
    expect(pointInRoute(at('2026-12-15T06:00:00Z'), started, null, NOW)).toBe(false);
    expect(pointInRoute(at('2026-12-15T10:30:00Z'), started, null, NOW)).toBe(false);
  });

  it('tournée finie : accepte les points en retard qui datent de la tournée, pas après', () => {
    const ended = at('2026-12-15T09:00:00Z');
    expect(pointInRoute(at('2026-12-15T08:59:00Z'), started, ended, NOW)).toBe(true);
    expect(pointInRoute(at('2026-12-15T09:30:00Z'), started, ended, NOW)).toBe(false);
  });
});

describe('contrats du distributeur', () => {
  it('lot GPS : 1 à 200 points, coordonnées valides', () => {
    const p = { recordedAt: '2026-12-15T09:00:00Z', lat: 36.75, lng: 3.06, accuracyM: 8 };
    expect(Distribution.PositionsBody.safeParse({ points: [p] }).success).toBe(true);
    expect(Distribution.PositionsBody.safeParse({ points: [] }).success).toBe(false);
    expect(Distribution.PositionsBody.safeParse({ points: [{ ...p, lat: 91 }] }).success).toBe(false);
    expect(Distribution.PositionsBody.safeParse({ points: Array.from({ length: 201 }, () => p) }).success).toBe(false);
  });

  it('fin d’arrêt : résultat obligatoire parmi fait, absent, échec', () => {
    const ok = { occurredAt: '2026-12-15T09:00:00Z', outcome: 'SKIPPED' };
    expect(Distribution.CompleteStopBody.safeParse(ok).success).toBe(true);
    expect(Distribution.CompleteStopBody.safeParse({ ...ok, outcome: 'CANCELLED' }).success).toBe(false);
  });

  it('échec d’arrêt : la raison est obligatoire', () => {
    const failed = { occurredAt: '2026-12-15T09:00:00Z', outcome: 'FAILED' };
    expect(Distribution.CompleteStopBody.safeParse(failed).success).toBe(false);
    expect(Distribution.CompleteStopBody.safeParse({ ...failed, failureReason: 'CUSTOMER_ABSENT' }).success).toBe(true);
    expect(Distribution.CompleteStopBody.safeParse({ ...failed, failureReason: 'RAIN' }).success).toBe(false);
  });

  it('livraison : au moins une ligne, espèces 0 par défaut', () => {
    const line = { orderLineId: '01900000-0000-7000-8000-00000000c011', quantity: '10' };
    const parsed = Distribution.ConfirmDeliveryBody.safeParse({ occurredAt: '2026-12-15T09:00:00Z', lines: [line] });
    expect(parsed.success && parsed.data.cashCollected).toBe('0');
    expect(Distribution.ConfirmDeliveryBody.safeParse({ occurredAt: '2026-12-15T09:00:00Z', lines: [] }).success).toBe(false);
    expect(Distribution.ConfirmDeliveryBody.safeParse({ occurredAt: '2026-12-15T09:00:00Z', lines: [{ ...line, quantity: '0' }] }).success).toBe(false);
  });

  it('vente terrain : UUIDv7 du téléphone, acompte seulement à crédit', () => {
    const sale = {
      occurredAt: '2026-12-15T09:00:00Z',
      clientOperationId: '01900000-0000-7000-8000-000000000001',
      lines: [{ variantId: '01900000-0000-7000-8000-000000000002', productUnitId: '01900000-0000-7000-8000-000000000003', quantity: '2' }],
      payment: 'CASH',
    };
    expect(Distribution.FieldSaleBody.safeParse(sale).success).toBe(true);
    expect(Distribution.FieldSaleBody.safeParse({ ...sale, cashAmount: '100' }).success).toBe(false);
    expect(Distribution.FieldSaleBody.safeParse({ ...sale, payment: 'CREDIT', cashAmount: '100' }).success).toBe(true);
    expect(Distribution.FieldSaleBody.safeParse({ ...sale, clientOperationId: '01900000-0000-4000-8000-000000000001' }).success).toBe(false);
  });

  it('retour et dépense : raison connue, montant positif', () => {
    const base = { occurredAt: '2026-12-15T09:00:00Z', clientOperationId: '01900000-0000-7000-8000-000000000001' };
    const line = { orderLineId: '01900000-0000-7000-8000-000000000002', quantity: '1', reason: 'DAMAGED' };
    expect(Distribution.RouteReturnBody.safeParse({ ...base, lines: [line] }).success).toBe(true);
    expect(Distribution.RouteReturnBody.safeParse({ ...base, lines: [{ ...line, reason: 'BROKEN' }] }).success).toBe(false);
    const expense = { ...base, categoryId: '01900000-0000-7000-8000-000000000003', amount: '2500' };
    expect(Distribution.RouteExpenseBody.safeParse(expense).success).toBe(true);
    expect(Distribution.RouteExpenseBody.safeParse({ ...expense, amount: '0' }).success).toBe(false);
  });

  it('événements : seulement ceux que l’application peut envoyer (pas START ni END)', () => {
    const e = { type: 'START', occurredAt: '2026-12-15T09:00:00Z' };
    expect(Distribution.RouteEventsBody.safeParse({ events: [e] }).success).toBe(false);
    expect(Distribution.RouteEventsBody.safeParse({ events: [{ ...e, type: 'PAUSE' }] }).success).toBe(true);
  });
});
