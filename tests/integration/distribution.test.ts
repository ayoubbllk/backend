import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { login, PASSWORD, setupWorld, type TestContext } from './support/fixture';

/**
 * Lot G — distribution : véhicule, tournée, livraison d'une commande existante et
 * vente directe chargée, encaissement au portefeuille, déchargement, clôture calculée
 * par la base (Chargé = Livré + Déchargé + Restant), validation par une autre personne
 * avec écart d'argent et versement au coffre.
 */
describe('Distribution', () => {
  let t: TestContext;
  let admin: string;
  let director: string;
  let distributorId: string;
  let vehicleId: string;
  let routeId: string;
  let orderId: string;
  let walletId: string;
  const auth = (token: string) => ({ authorization: `Bearer ${token}` });
  const today = new Date().toISOString().slice(0, 10);
  const suffix = Date.now().toString(36).toUpperCase();
  const onHand = async (location: string) =>
    Number(
      ((await t.app.inject({ method: 'GET', url: `/erp/v1/stock?locationId=${location}&variantId=${t.world.variantId}`, headers: auth(admin) })).json() as { items: Array<{ onHand: string }> }).items[0]
        ?.onHand ?? 0,
    );

  beforeAll(async () => {
    t = await setupWorld({ stockA: 20, terminalsA: 1, creditLimit: '50000' });
    admin = await login(t.app, 'erp', t.world.emails.admin);
    const roles = (await t.app.inject({ method: 'GET', url: '/erp/v1/roles', headers: auth(admin) })).json() as Array<{ id: string; code: string }>;
    const email = `dir-g-${suffix}@test.local`.toLowerCase();
    await t.app.inject({ method: 'POST', url: '/erp/v1/users', headers: auth(admin), payload: { email, password: PASSWORD, roleId: roles.find((r) => r.code === 'BRANCH_MANAGER')!.id, branchId: t.world.branchA } });
    director = await login(t.app, 'erp', email);
    const employee = (
      await t.admin.query<{ id: string }>(
        `INSERT INTO hr.employees (company_id, user_id, matricule, first_name, last_name, hire_date) VALUES ($1, $2, $3, 'Karim', 'Livreur', '2024-01-01') RETURNING id`,
        [t.world.companyId, t.world.users.cashierA, `EMP-${suffix}`],
      )
    ).rows[0]!.id;
    distributorId = (await t.admin.query<{ id: string }>(`SELECT distribution.create_distributor($1, $2, 0) AS id`, [employee, t.world.branchA])).rows[0]!.id;
    walletId = (await t.admin.query<{ id: string }>(`SELECT wallet_account_id AS id FROM distribution.distributors WHERE id = $1`, [distributorId])).rows[0]!.id;
  });

  afterAll(async () => {
    await t?.close();
  });

  it('crée un véhicule (avec son emplacement de stock) et planifie une tournée unique par jour', async () => {
    const created = await t.app.inject({ method: 'POST', url: '/erp/v1/vehicles', headers: auth(admin), payload: { branchId: t.world.branchA, plate: `0${suffix.slice(-4)}-116-16`, model: 'Hyundai HD35' } });
    expect(created.statusCode).toBe(201);
    vehicleId = (created.json() as Array<{ id: string; stockLocationCode: string }>)[0]!.id;
    const route = await t.app.inject({ method: 'POST', url: '/erp/v1/routes', headers: auth(admin), payload: { distributorId, vehicleId, plannedDate: today } });
    expect(route.statusCode).toBe(201);
    routeId = route.json().id;
    expect(route.json().number).toMatch(/^TRN-BA-/);
    const twice = await t.app.inject({ method: 'POST', url: '/erp/v1/routes', headers: auth(admin), payload: { distributorId, vehicleId, plannedDate: today } });
    expect(twice.statusCode).toBe(409);
  });

  it('charge la commande réservée et des articles libres, livre avec encaissement, décharge', async () => {
    const order = (
      await t.app.inject({
        method: 'POST',
        url: '/erp/v1/orders',
        headers: auth(admin),
        payload: { customerId: t.world.customerId, branchId: t.world.branchA, fulfillLocationId: t.world.storeLocationA, lines: [{ variantId: t.world.variantId, productUnitId: t.world.productUnitId, quantity: '3' }] },
      })
    ).json();
    orderId = order.id;
    expect((await t.app.inject({ method: 'POST', url: `/erp/v1/orders/${orderId}/confirm`, headers: auth(admin), payload: {} })).statusCode).toBe(200);
    const stop = await t.app.inject({ method: 'POST', url: `/erp/v1/routes/${routeId}/stops`, headers: auth(admin), payload: { type: 'DELIVERY', orderId } });
    expect(stop.statusCode).toBe(201);
    const again = await t.app.inject({ method: 'POST', url: `/erp/v1/routes/${routeId}/stops`, headers: auth(admin), payload: { type: 'DELIVERY', orderId } });
    expect(again.statusCode).toBe(409);
    await t.app.inject({ method: 'POST', url: `/erp/v1/routes/${routeId}/stops`, headers: auth(admin), payload: { type: 'VISIT', customerId: t.world.customerId, plannedTime: '10:30' } });

    const loaded = await t.app.inject({
      method: 'POST',
      url: `/erp/v1/routes/${routeId}/load`,
      headers: auth(admin),
      payload: { fromLocationId: t.world.storeLocationA, lines: [{ variantId: t.world.variantId, quantity: '5' }] },
    });
    expect(loaded.statusCode).toBe(200);
    expect(loaded.json().status).toBe('LOADED');
    const vehicleLocation = loaded.json().vehicleLocationId;
    expect(await onHand(vehicleLocation)).toBe(8);
    expect(await onHand(t.world.storeLocationA)).toBe(12);

    expect((await t.app.inject({ method: 'POST', url: `/erp/v1/routes/${routeId}/start`, headers: auth(admin), payload: {} })).json().status).toBe('IN_PROGRESS');
    expect((await t.app.inject({ method: 'GET', url: `/erp/v1/orders/${orderId}`, headers: auth(admin) })).json().status).toBe('OUT_FOR_DELIVERY');
    const stopId = (loaded.json().stops as Array<{ id: string; type: string }>).find((s) => s.type === 'DELIVERY')!.id;
    const early = await t.app.inject({ method: 'POST', url: `/erp/v1/routes/${routeId}/submit`, headers: auth(admin), payload: { cashDeclared: '0.00' } });
    expect(early.statusCode).toBe(422);
    const delivered = await t.app.inject({ method: 'POST', url: `/erp/v1/routes/${routeId}/stops/${stopId}/outcome`, headers: auth(admin), payload: { outcome: 'DELIVERED', collectedCash: '3000.00' } });
    expect(delivered.statusCode).toBe(200);
    expect(delivered.json().walletBalance).toBe('3000.00');
    const o = (await t.app.inject({ method: 'GET', url: `/erp/v1/orders/${orderId}`, headers: auth(admin) })).json();
    expect(o.status).toBe('DELIVERED');
    expect(o.paymentStatus).toBe('PAID');
    expect(o.lines[0].unitCost).toBe('600.00');

    const unloaded = await t.app.inject({ method: 'POST', url: `/erp/v1/routes/${routeId}/unload`, headers: auth(admin), payload: { toLocationId: t.world.storeLocationA, lines: [{ variantId: t.world.variantId, quantity: '4' }] } });
    expect(unloaded.statusCode).toBe(200);
    const live = unloaded.json().reconciliation.lines[0];
    expect([live.loaded, live.delivered, live.unloaded, live.remainingExpected]).toEqual(['8.000', '3.000', '4.000', '1.000']);
  });

  it('clôture : écart d’argent, validation par une autre personne, espèces au coffre', async () => {
    const submitted = await t.app.inject({ method: 'POST', url: `/erp/v1/routes/${routeId}/submit`, headers: auth(admin), payload: { cashDeclared: '2900.00' } });
    expect(submitted.statusCode).toBe(200);
    expect(submitted.json().status).toBe('SUBMITTED');
    expect(submitted.json().reconciliation.cashExpected).toBe('3000.00');
    expect(submitted.json().reconciliation.cashDifference).toBe('-100.00');

    const self = await t.app.inject({ method: 'POST', url: `/erp/v1/routes/${routeId}/reconciliation`, headers: auth(admin), payload: { reason: 'Moi-même', counted: [] } });
    expect(self.json().code).toBe('SEGREGATION_OF_DUTIES');
    const validated = await t.app.inject({
      method: 'POST',
      url: `/erp/v1/routes/${routeId}/reconciliation`,
      headers: auth(director),
      payload: { reason: 'Écart de 100 DA expliqué (monnaie rendue)', counted: [{ variantId: t.world.variantId, remainingCounted: '1' }] },
    });
    expect(validated.statusCode).toBe(200);
    expect(validated.json().status).toBe('RECONCILED');
    const balances = await t.admin.query<{ id: string; balance: string }>(
      `SELECT cash_account_id AS id, balance::text FROM finance.cash_account_balances WHERE cash_account_id = ANY($1::uuid[])`,
      [[walletId, (await t.admin.query<{ id: string }>(`SELECT id FROM finance.cash_accounts WHERE type = 'SAFE' AND branch_id = $1`, [t.world.branchA])).rows[0]!.id]],
    );
    const byId = new Map(balances.rows.map((r) => [r.id, r.balance]));
    expect(byId.get(walletId)).toBe('0.00');
    expect([...byId.values()]).toContain('2900.00');
  });
});
