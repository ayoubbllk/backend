import { DailySalesProjector, ReportingProjections } from '@erp/modules/reporting';
import type { INestApplicationContext } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createReportingWorkerContext } from '../../apps/worker/src/testing';
import { login, newKey, saleBody, setupWorld, type TestContext } from './support/fixture';

/**
 * Lot M — pilotage : agrégats du worker (ventes par événement, photo du stock, tournées),
 * rapports sur le périmètre de l'utilisateur, exports CSV réservés à reports.export,
 * tableau de bord par profil.
 */
describe('Pilotage', () => {
  let t: TestContext;
  let worker: INestApplicationContext;
  let admin: string;
  let manager: string;
  let cashier: string;
  const auth = (token: string) => ({ authorization: `Bearer ${token}` });
  const today = new Date(Date.now() + 3_600_000).toISOString().slice(0, 10); // jour ouvré à Alger (UTC+1)
  const period = `from=${today}&to=${today}`;
  const yesterday = new Date(Date.parse(today) - 86_400_000).toISOString().slice(0, 10);
  // Rapports et exports sont délestés en premier (P4) : réessayer comme le ferait l'écran.
  const get = async (token: string, url: string) => {
    let response = await t.app.inject({ method: 'GET', url, headers: auth(token) });
    for (let i = 0; i < 5 && response.statusCode === 503; i++) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      response = await t.app.inject({ method: 'GET', url, headers: auth(token) });
    }
    return response;
  };

  beforeAll(async () => {
    t = await setupWorld({ stockA: 20, terminalsA: 1, creditLimit: '0' });
    worker = await createReportingWorkerContext();
    admin = await login(t.app, 'erp', t.world.emails.admin);
    manager = await login(t.app, 'erp', t.world.emails.manager);
    cashier = await login(t.app, 'erp', t.world.emails.cashierA);
    // Trois ventes au magasin A (agence A), une au magasin B (agence B), un article à 1 000 TTC, coût 600.
    const posA = await login(t.app, 'pos', t.world.emails.cashierA);
    const posB = await login(t.app, 'pos', t.world.emails.cashierB);
    for (const [token, terminal] of [[posA, t.world.terminalsA[0]!], [posA, t.world.terminalsA[0]!], [posA, t.world.terminalsA[0]!], [posB, t.world.terminalB]] as const) {
      const sale = await t.app.inject({ method: 'POST', url: '/pos/v1/sales', headers: { ...auth(token), 'idempotency-key': newKey() }, payload: saleBody(t.world, terminal) });
      expect(sale.statusCode).toBe(201);
    }
  });

  afterAll(async () => {
    await worker?.close();
    await t?.close();
  });

  it('projette les ventes par événement, une seule fois, et les rapporte sur le périmètre de chacun', async () => {
    const events = await t.admin.query<{ id: string; payload: { version: number; branchId: string | null; actor: string; traceparent: string | null; data: never }; occurred_at: Date }>(
      `SELECT id, payload, occurred_at FROM core.outbox_events WHERE company_id = $1 AND event_type = 'sales.order.completed'`,
      [t.world.companyId],
    );
    expect(events.rows).toHaveLength(4);
    const projector = worker.get(DailySalesProjector);
    for (const e of events.rows) {
      const envelope = {
        id: e.id,
        type: 'sales.order.completed' as const,
        version: e.payload.version,
        occurredAt: e.occurred_at.toISOString(),
        companyId: t.world.companyId,
        branchId: e.payload.branchId,
        actor: e.payload.actor,
        traceparent: e.payload.traceparent,
        data: e.payload.data,
      };
      // Un worker de développement peut avoir déjà consommé l'événement : le résultat reste unique.
      expect(['applied', 'duplicate']).toContain(await projector.handle(envelope));
      expect(await projector.handle(envelope)).toBe('duplicate');
    }

    const all = await get(admin, `/erp/v1/reports/sales?${period}&groupBy=store`);
    expect(all.statusCode).toBe(200);
    const report = all.json();
    expect(report).toMatchObject({ source: 'summary', totals: { qty: '4.000', cost: '2400.00' } });
    expect(Number(report.totals.revenue)).toBeCloseTo(4 * (1000 / 1.19), 1);
    expect(report.rows.map((r: { qty: string; share: string }) => [r.qty, r.share])).toEqual([
      ['3.000', '75.0'],
      ['1.000', '25.0'],
    ]);
    expect((await get(admin, `/erp/v1/reports/sales?${period}&groupBy=channel`)).json().rows).toEqual([expect.objectContaining({ key: 'POS', label: 'Caisse', share: '100.0' })]);
    const sellers = (await get(admin, `/erp/v1/reports/sales?${period}&groupBy=seller`)).json();
    expect(sellers.source).toBe('orders');
    expect(sellers.rows.map((r: { qty: string }) => r.qty).sort()).toEqual(['1.000', '3.000']);

    // Responsable du magasin A : agence A seulement ; une agence hors périmètre est introuvable.
    expect((await get(manager, `/erp/v1/reports/sales?${period}`)).json().totals.qty).toBe('3.000');
    expect((await get(manager, `/erp/v1/reports/sales?${period}&branchId=${t.world.branchB}`)).statusCode).toBe(404);
    expect((await get(cashier, `/erp/v1/reports/sales?${period}`)).statusCode).toBe(403);
    // Période inversée ou trop longue refusée.
    expect((await get(admin, `/erp/v1/reports/sales?from=${today}&to=2020-01-01`)).statusCode).toBe(400);
  });

  it('valorise le stock au CMUP, actuel et photographié, et calcule la rotation', async () => {
    const live = (await get(admin, '/erp/v1/reports/stock?groupBy=location')).json();
    expect(live).toMatchObject({ source: 'live', totals: { qty: '26.000', value: '15600.00' } });
    expect((await get(manager, '/erp/v1/reports/stock')).json().totals.value).toBe('10200.00');

    // Photo de la veille (prise d'ordinaire à 23 h 55) ; la date du jour lit le stock actuel.
    expect(await worker.get(ReportingProjections).snapshotStock(yesterday)).toBeGreaterThan(0);
    const snapshot = (await get(admin, `/erp/v1/reports/stock?date=${yesterday}&groupBy=product`)).json();
    expect(snapshot).toMatchObject({ source: 'snapshot', date: yesterday, totals: { value: '15600.00' } });
    expect((await get(admin, '/erp/v1/reports/stock?date=2020-01-01')).statusCode).toBe(422);

    const rotation = (await get(admin, `/erp/v1/reports/rotation?from=${yesterday}&to=${today}`)).json();
    expect(rotation.snapshots).toBe(1);
    expect(rotation.rows[0]).toMatchObject({ soldQty: '4.000', costOfSales: '2400.00', onHand: '26.000', stockValue: '15600.00' });
    expect(rotation.rows[0].daysOfCover).toBe('13.0'); // 26 en stock / (4 vendus sur 2 jours)
  });

  it('mesure les tournées : arrêts, kilomètres GPS, par distributeur', async () => {
    const employee = (
      await t.admin.query<{ id: string }>(
        `INSERT INTO hr.employees (company_id, user_id, matricule, first_name, last_name, hire_date) VALUES ($1, $2, $3, 'Samir', 'Route', '2024-01-01') RETURNING id`,
        [t.world.companyId, t.world.users.cashierA, `EMP-M-${Date.now().toString(36)}`],
      )
    ).rows[0]!.id;
    const distributorId = (await t.admin.query<{ id: string }>(`SELECT distribution.create_distributor($1, $2, 0) AS id`, [employee, t.world.branchA])).rows[0]!.id;
    const vehicle = await t.app.inject({ method: 'POST', url: '/erp/v1/vehicles', headers: auth(admin), payload: { branchId: t.world.branchA, plate: `0${Date.now().toString().slice(-4)}-116-16`, model: 'Hyundai HD35' } });
    const route = await t.app.inject({ method: 'POST', url: '/erp/v1/routes', headers: auth(admin), payload: { distributorId, vehicleId: vehicle.json()[0].id, plannedDate: today } });
    expect(route.statusCode).toBe(201);
    const routeId = route.json().id as string;
    for (const time of ['09:00', '11:00']) {
      await t.app.inject({ method: 'POST', url: `/erp/v1/routes/${routeId}/stops`, headers: auth(admin), payload: { type: 'VISIT', customerId: t.world.customerId, plannedTime: time } });
    }
    // Deux positions à environ 1,1 km l'une de l'autre (Alger), une troisième trop imprécise, ignorée.
    await t.admin.query(
      `INSERT INTO tracking.gps_positions (route_id, distributor_id, recorded_at, received_at, position, accuracy_m)
       VALUES ($1, $2, now() - interval '20 minutes', now(), 'SRID=4326;POINT(3.0588 36.7538)', 10),
              ($1, $2, now() - interval '10 minutes', now(), 'SRID=4326;POINT(3.0588 36.7638)', 10),
              ($1, $2, now() - interval '5 minutes', now(), 'SRID=4326;POINT(3.2000 36.9000)', 500)`,
      [routeId, distributorId],
    );

    expect(await worker.get(ReportingProjections).refreshRoutes()).toBeGreaterThan(0);
    const report = (await get(admin, `/erp/v1/reports/routes?${period}`)).json();
    expect(report.totals).toMatchObject({ routes: 1, stopsPlanned: 2, stopsDone: 0, completion: '0.0' });
    expect(report.distributors).toEqual([expect.objectContaining({ distributorId, routes: 1, stopsPlanned: 2 })]);
    const km = await t.admin.query<{ km: string }>(`SELECT km::text FROM reporting.route_performance WHERE route_id = $1`, [routeId]);
    expect(Number(km.rows[0]!.km)).toBeCloseTo(1.11, 1);
    expect((await get(manager, `/erp/v1/reports/routes?${period}&branchId=${t.world.branchB}`)).statusCode).toBe(404);
  });

  it('exporte en CSV pour un tableur français, avec reports.export seulement', async () => {
    const csv = await get(admin, `/erp/v1/reports/sales/export?${period}&groupBy=store`);
    expect(csv.statusCode).toBe(200);
    expect(csv.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(csv.headers['content-disposition']).toMatch(/^attachment; filename="ventes-store-\d{4}-\d{2}-\d{2}\.csv"$/);
    const lines = csv.body.split('\r\n');
    expect(lines[0]!.charCodeAt(0)).toBe(0xfeff);
    expect(lines[0]!.slice(1)).toBe('Magasin;Détail;Quantité;CA HT (DA);Coût (DA);Marge (DA);Taux de marge (%);Part du CA (%)');
    expect(lines[1]).toMatch(/^Magasin A;[^;]*;3,000;\d+,\d{2};1800,00;/);
    expect((await get(admin, `/erp/v1/reports/stock/export?groupBy=location`)).body).toContain(';10200,00;');
    expect((await get(admin, `/erp/v1/reports/rotation/export?${period}`)).statusCode).toBe(200);
    expect((await get(admin, `/erp/v1/reports/routes/export?${period}`)).body).toMatch(/TRN-BA-/);
    // Le responsable consulte mais n'exporte pas.
    const refused = await get(manager, `/erp/v1/reports/sales/export?${period}`);
    expect(refused.statusCode).toBe(403);
    expect(refused.json().meta).toMatchObject({ permission: 'reports.export' });
  });

  it('tableau de bord par profil : indicateurs et tâches selon les droits', async () => {
    const complaint = await t.app.inject({ method: 'POST', url: '/erp/v1/crm/complaints', headers: auth(admin), payload: { customerId: t.world.customerId, subject: 'Sac de ciment déchiré à la livraison' } });
    expect(complaint.statusCode).toBe(201);

    const home = (await get(admin, '/erp/v1/home')).json();
    expect(home.greeting).toBe(t.world.emails.admin);
    expect(home.kpis.map((k: { key: string }) => k.key)).toEqual(expect.arrayContaining(['sales-today', 'cash', 'stock', 'margin-month']));
    expect(home.kpis.find((k: { key: string }) => k.key === 'sales-today')).toMatchObject({ value: '4000.00', hint: '4 commande(s)' });
    expect(home.kpis.find((k: { key: string }) => k.key === 'stock').value).toBe('15600.00');
    expect(home.tasks).toEqual(expect.arrayContaining([{ key: 'complaints', label: expect.any(String), count: 1, link: '/crm/reclamations', tone: 'danger' }]));
    expect(home.salesTrend).toHaveLength(14);
    expect(home.salesTrend.at(-1)).toEqual({ day: today, revenue: '4000.00' });

    // Responsable du magasin A : ventes et stock de son agence ; ni trésorerie ni réclamations.
    const mine = (await get(manager, '/erp/v1/home')).json();
    expect(mine.kpis.find((k: { key: string }) => k.key === 'sales-today')).toMatchObject({ value: '3000.00' });
    expect(mine.kpis.find((k: { key: string }) => k.key === 'stock').value).toBe('10200.00');
    expect(mine.tasks.map((x: { key: string }) => x.key)).not.toContain('complaints');

    // Caissier : aucun indicateur de pilotage.
    const till = (await get(cashier, '/erp/v1/home')).json();
    expect(till.kpis.map((k: { key: string }) => k.key)).not.toEqual(expect.arrayContaining(['stock', 'cash', 'margin-month']));
    expect(till.tasks).toEqual([]);
  });
});
