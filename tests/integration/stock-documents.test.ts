import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { login, setupWorld, type TestContext } from './support/fixture';

/**
 * Lot C — stock complet : transfert entre agences via le transit avec écart de
 * réception, inventaire avec validation par une autre personne, journal des
 * mouvements, lots, périmètre d'agence.
 */
describe('Stock complet', () => {
  let t: TestContext;
  let admin: string;
  let manager: string;
  let storeLocationB: string;
  const auth = (token: string) => ({ authorization: `Bearer ${token}` });

  const onHand = async (locationId: string) => {
    const page = (await t.app.inject({ method: 'GET', url: `/erp/v1/stock?locationId=${locationId}&variantId=${t.world.variantId}`, headers: auth(admin) })).json() as {
      items: Array<{ onHand: string }>;
    };
    return Number(page.items[0]?.onHand ?? 0);
  };

  beforeAll(async () => {
    t = await setupWorld({ stockA: 20, terminalsA: 1, creditLimit: '0' });
    admin = await login(t.app, 'erp', t.world.emails.admin);
    manager = await login(t.app, 'erp', t.world.emails.manager);
    const locations = (await t.app.inject({ method: 'GET', url: '/erp/v1/stock-locations', headers: auth(admin) })).json() as Array<{ id: string; type: string; branchId: string; stockValue: string }>;
    storeLocationB = locations.find((l) => l.type === 'STORE' && l.branchId === t.world.branchB)!.id;
    expect(locations.some((l) => l.type === 'TRANSIT')).toBe(true);
    expect(locations.find((l) => l.id === t.world.storeLocationA)!.stockValue).toBe('12000.00');
  });

  afterAll(async () => {
    await t?.close();
  });

  it('transfère entre agences : validation, expédition vers le transit, réception avec écart motivé', async () => {
    const created = await t.app.inject({
      method: 'POST',
      url: '/erp/v1/stock-transfers',
      headers: auth(admin),
      payload: { fromLocationId: t.world.storeLocationA, toLocationId: storeLocationB, lines: [{ variantId: t.world.variantId, quantity: '5' }] },
    });
    expect(created.statusCode).toBe(201);
    const transfer = created.json() as { id: string; number: string; status: string; lines: Array<{ id: string; availableAtSource: string }> };
    expect(transfer.status).toBe('DRAFT');
    expect(transfer.number).toMatch(/^TR-BA-/);
    expect(transfer.lines[0]!.availableAtSource).toBe('20.000');

    // Réception directe refusée entre deux agences : le stock doit passer par le transit.
    expect((await t.app.inject({ method: 'POST', url: `/erp/v1/stock-transfers/${transfer.id}/validate`, headers: auth(admin) })).statusCode).toBe(200);
    const direct = await t.app.inject({ method: 'POST', url: `/erp/v1/stock-transfers/${transfer.id}/receive`, headers: auth(admin), payload: { lines: [{ lineId: transfer.lines[0]!.id, qtyReceived: '5' }] } });
    expect(direct.statusCode).toBe(409);

    const shipped = await t.app.inject({ method: 'POST', url: `/erp/v1/stock-transfers/${transfer.id}/ship`, headers: auth(admin) });
    expect(shipped.statusCode).toBe(200);
    expect(shipped.json().status).toBe('IN_TRANSIT');
    expect(await onHand(t.world.storeLocationA)).toBe(15);

    const tooMuch = await t.app.inject({ method: 'POST', url: `/erp/v1/stock-transfers/${transfer.id}/receive`, headers: auth(admin), payload: { lines: [{ lineId: transfer.lines[0]!.id, qtyReceived: '6' }] } });
    expect(tooMuch.statusCode).toBe(422);
    const noReason = await t.app.inject({ method: 'POST', url: `/erp/v1/stock-transfers/${transfer.id}/receive`, headers: auth(admin), payload: { lines: [{ lineId: transfer.lines[0]!.id, qtyReceived: '4' }] } });
    expect(noReason.statusCode).toBe(400);
    const received = await t.app.inject({
      method: 'POST',
      url: `/erp/v1/stock-transfers/${transfer.id}/receive`,
      headers: auth(admin),
      payload: { lines: [{ lineId: transfer.lines[0]!.id, qtyReceived: '4' }], reason: 'Un pot cassé pendant le transport' },
    });
    expect(received.statusCode).toBe(200);
    expect(received.json().status).toBe('RECEIVED');
    expect(received.json().lines[0].qtyReceived).toBe('4.000');
    expect(await onHand(storeLocationB)).toBe(14);

    const journal = (await t.app.inject({ method: 'GET', url: `/erp/v1/stock-movements?variantId=${t.world.variantId}`, headers: auth(admin) })).json() as {
      items: Array<{ reason: string; sourceNumber: string | null; quantity: string; toType: string }>;
    };
    const ofTransfer = journal.items.filter((m) => m.sourceNumber === transfer.number);
    expect(ofTransfer).toHaveLength(3);
    expect(ofTransfer.find((m) => m.toType === 'ADJUSTMENT')!.quantity).toBe('1.000');
  });

  it('inventaire : ouverture, comptage, validation par une autre personne, écarts comptabilisés', async () => {
    const opened = await t.app.inject({ method: 'POST', url: '/erp/v1/stock-counts', headers: auth(manager), payload: { locationId: t.world.storeLocationA } });
    expect(opened.statusCode).toBe(201);
    const count = opened.json() as { id: string; status: string; lines: Array<{ id: string; expectedQty: string }> };
    expect(count.status).toBe('IN_PROGRESS');
    expect(count.lines[0]!.expectedQty).toBe('15.000');

    const again = await t.app.inject({ method: 'POST', url: '/erp/v1/stock-counts', headers: auth(manager), payload: { locationId: t.world.storeLocationA } });
    expect(again.statusCode).toBe(409);

    // Hors périmètre : le responsable du magasin A ne compte pas le magasin B.
    const outside = await t.app.inject({ method: 'POST', url: '/erp/v1/stock-counts', headers: auth(manager), payload: { locationId: storeLocationB } });
    expect(outside.statusCode).toBe(404);

    const recorded = await t.app.inject({ method: 'PUT', url: `/erp/v1/stock-counts/${count.id}/lines`, headers: auth(manager), payload: { lines: [{ lineId: count.lines[0]!.id, countedQty: '13' }] } });
    expect(recorded.statusCode).toBe(200);
    expect(recorded.json().lines[0].difference).toBe('-2.000');
    expect(recorded.json().differenceValue).toBe('-1200.00');
    expect((await t.app.inject({ method: 'POST', url: `/erp/v1/stock-counts/${count.id}/submit`, headers: auth(manager) })).statusCode).toBe(200);

    const posted = await t.app.inject({ method: 'POST', url: `/erp/v1/stock-counts/${count.id}/validate`, headers: auth(admin), payload: { reason: 'Écart contrôlé avec le responsable' } });
    expect(posted.statusCode).toBe(200);
    expect(posted.json().status).toBe('POSTED');
    expect(await onHand(t.world.storeLocationA)).toBe(13);
  });

  it('refuse qu’un compteur valide son propre inventaire', async () => {
    const opened = await t.app.inject({ method: 'POST', url: '/erp/v1/stock-counts', headers: auth(admin), payload: { locationId: storeLocationB } });
    const count = opened.json() as { id: string; lines: Array<{ id: string }> };
    await t.app.inject({ method: 'PUT', url: `/erp/v1/stock-counts/${count.id}/lines`, headers: auth(admin), payload: { lines: count.lines.map((l) => ({ lineId: l.id, countedQty: '14' })) } });
    await t.app.inject({ method: 'POST', url: `/erp/v1/stock-counts/${count.id}/submit`, headers: auth(admin) });
    const self = await t.app.inject({ method: 'POST', url: `/erp/v1/stock-counts/${count.id}/validate`, headers: auth(admin), payload: { reason: 'Validation par moi-même' } });
    expect(self.statusCode).toBe(422);
    expect(self.json().code).toBe('SEGREGATION_OF_DUTIES');
    const cancelled = await t.app.inject({ method: 'POST', url: `/erp/v1/stock-counts/${count.id}/reopen`, headers: auth(admin), payload: { reason: 'Recomptage' } });
    expect(cancelled.json().status).toBe('IN_PROGRESS');
  });

  it('refuse un lot pour un article non suivi par lot', async () => {
    const batch = await t.app.inject({ method: 'POST', url: '/erp/v1/stock-batches', headers: auth(admin), payload: { variantId: t.world.variantId, batchNumber: 'L-001' } });
    expect(batch.statusCode).toBe(422);
    const list = await t.app.inject({ method: 'GET', url: '/erp/v1/stock-batches?expiringWithinDays=30', headers: auth(admin) });
    expect(list.statusCode).toBe(200);
    const reservations = await t.app.inject({ method: 'GET', url: '/erp/v1/stock-reservations', headers: auth(admin) });
    expect(reservations.statusCode).toBe(200);
  });
});
