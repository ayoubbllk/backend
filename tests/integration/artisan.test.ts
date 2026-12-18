import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { login, PASSWORD, setupWorld, type TestContext } from './support/fixture';

/**
 * Lot J — artisans : inscription depuis une fiche client et un compte, vérification par une
 * autre personne (tarif artisan appliqué par le moteur de prix seulement si VERIFIED),
 * palier PREMIUM selon une règle saisie, demande de service jusqu'à l'avis modéré.
 */
describe('Artisans', () => {
  let t: TestContext;
  let admin: string;
  let manager: string;
  let artisanId: string;
  let artisanCustomer: string;
  let requester: string;
  let plumber: string;
  const auth = (token: string) => ({ authorization: `Bearer ${token}` });
  const suffix = Date.now().toString(36).toUpperCase();
  const phone = `+21377${String(Date.now()).slice(-7)}`;
  const price = async (customerId: string) =>
    (await t.admin.query<{ p: string }>(`SELECT unit_price::text AS p FROM catalog.resolve_price($1, $2, $3, 1)`, [t.world.companyId, customerId, t.world.variantId])).rows[0]!.p;

  beforeAll(async () => {
    t = await setupWorld({ stockA: 0, terminalsA: 0, creditLimit: '0' });
    admin = await login(t.app, 'erp', t.world.emails.admin);
    const roles = (await t.app.inject({ method: 'GET', url: '/erp/v1/roles', headers: auth(admin) })).json() as Array<{ id: string; code: string }>;
    const email = `art-mgr-${suffix}@test.local`.toLowerCase();
    expect((await t.app.inject({ method: 'POST', url: '/erp/v1/users', headers: auth(admin), payload: { email, password: PASSWORD, roleId: roles.find((x) => x.code === 'ARTISAN_MANAGER')!.id } })).statusCode).toBe(201);
    manager = await login(t.app, 'erp', email);
    const customer = async (name: string) =>
      (await t.admin.query<{ id: string }>(`INSERT INTO sales.customers (company_id, code, display_name, phone) VALUES ($1, $2, $3, $4) RETURNING id`, [t.world.companyId, `C-${name}-${suffix}`, name, phone])).rows[0]!.id;
    artisanCustomer = await customer('Plomberie Amrani');
    requester = (await t.admin.query<{ id: string }>(`INSERT INTO sales.customers (company_id, code, display_name, phone) VALUES ($1, $2, 'Famille Saadi', $3) RETURNING id`, [t.world.companyId, `C-SAADI-${suffix}`, `${phone}9`])).rows[0]!.id;
    await t.admin.query(`INSERT INTO core.users (phone, password_hash, status) VALUES ($1, 'x', 'ACTIVE')`, [phone]);
    await t.admin.query(
      `INSERT INTO sales.customer_addresses (customer_id, label, wilaya_code, commune, address_line) VALUES ($1, 'Domicile', 16, 'Hydra', '12 rue des Pins')`,
      [requester],
    );
    // Prix artisan standard 900 (public 1000), premium 850.
    await t.admin.query(
      `INSERT INTO catalog.price_list_items (price_list_id, variant_id, min_qty, unit_price, validity)
       SELECT id, $2, 1, CASE type WHEN 'ARTISAN_STANDARD' THEN 900 ELSE 850 END, tstzrange('2024-01-01', NULL)
       FROM catalog.price_lists WHERE company_id = $1 AND type IN ('ARTISAN_STANDARD', 'ARTISAN_PREMIUM')`,
      [t.world.companyId, t.world.variantId],
    );
    plumber = ((await t.app.inject({ method: 'GET', url: '/erp/v1/artisans/specialties', headers: auth(manager) })).json() as Array<{ id: string; code: string }>).find((s) => s.code === 'PLUMBER')!.id;
  });

  afterAll(async () => {
    await t?.close();
  });

  it('inscription, vérification par une autre personne, tarif artisan seulement si vérifié', async () => {
    const body = { customerId: artisanCustomer, businessName: 'Plomberie Amrani', specialtyIds: [plumber], areas: [{ wilayaCode: 16, commune: 'Hydra' }] };
    const unknown = await t.app.inject({ method: 'POST', url: '/erp/v1/artisans', headers: auth(manager), payload: { ...body, login: '+213000000000' } });
    expect(unknown.json().detail).toMatch(/Aucun compte de connexion/);
    const created = await t.app.inject({ method: 'POST', url: '/erp/v1/artisans', headers: auth(manager), payload: { ...body, login: phone } });
    expect(created.statusCode).toBe(201);
    artisanId = created.json().id;
    expect([created.json().status, created.json().tier, created.json().specialties, created.json().wilayas]).toEqual(['PENDING', 'STANDARD', ['Plombier'], [16]]);
    const type = await t.admin.query<{ type: string }>(`SELECT type FROM sales.customers WHERE id = $1`, [artisanCustomer]);
    expect(type.rows[0]!.type).toBe('ARTISAN');
    expect((await t.app.inject({ method: 'POST', url: '/erp/v1/artisans', headers: auth(manager), payload: { ...body, login: phone } })).statusCode).toBe(409);
    expect(await price(artisanCustomer)).toBe('1000.00');

    const self = await t.app.inject({ method: 'POST', url: `/erp/v1/artisans/${artisanId}/verify`, headers: auth(manager), payload: { reason: 'Carte d’artisan contrôlée' } });
    expect(self.json().code).toBe('SEGREGATION_OF_DUTIES');
    const verified = await t.app.inject({ method: 'POST', url: `/erp/v1/artisans/${artisanId}/verify`, headers: auth(admin), payload: { reason: 'Carte d’artisan contrôlée' } });
    expect(verified.json().status).toBe('VERIFIED');
    expect(verified.json().priceList.code).toBe('ARTISAN_STANDARD');
    expect(await price(artisanCustomer)).toBe('900.00');

    const suspended = await t.app.inject({ method: 'POST', url: `/erp/v1/artisans/${artisanId}/suspend`, headers: auth(admin), payload: { reason: 'Réclamation en cours' } });
    expect(suspended.json().status).toBe('SUSPENDED');
    expect(await price(artisanCustomer)).toBe('1000.00');
    await t.app.inject({ method: 'POST', url: `/erp/v1/artisans/${artisanId}/reinstate`, headers: auth(admin), payload: { reason: 'Réclamation close' } });
    const detail = (await t.app.inject({ method: 'GET', url: `/erp/v1/artisans/${artisanId}`, headers: auth(manager) })).json();
    expect(detail.history.map((h: { status: string | null }) => h.status)).toEqual(['PENDING', 'VERIFIED', 'SUSPENDED', 'VERIFIED']);
    expect((await t.app.inject({ method: 'GET', url: '/erp/v1/artisans?status=VERIFIED&wilaya=16', headers: auth(manager) })).json().items).toHaveLength(1);
  });

  it('palier PREMIUM selon la règle saisie, sur les achats facturés de 12 mois', async () => {
    const lists = await t.admin.query<{ id: string; type: string }>(`SELECT id, type FROM catalog.price_lists WHERE company_id = $1 AND type IN ('ARTISAN_STANDARD', 'ARTISAN_PREMIUM')`, [t.world.companyId]);
    const premiumList = lists.rows.find((l) => l.type === 'ARTISAN_PREMIUM')!.id;
    const standardList = lists.rows.find((l) => l.type === 'ARTISAN_STANDARD')!.id;
    const today = new Date().toISOString().slice(0, 10);
    const wrong = await t.app.inject({ method: 'POST', url: '/erp/v1/artisans/benefit-rules', headers: auth(manager), payload: { tier: 'PREMIUM', purchases12mMin: '1500.00', orders12mMin: 1, priceListId: standardList, from: today } });
    expect(wrong.statusCode).toBe(422);
    const rules = await t.app.inject({ method: 'POST', url: '/erp/v1/artisans/benefit-rules', headers: auth(manager), payload: { tier: 'PREMIUM', purchases12mMin: '1500.00', orders12mMin: 1, priceListId: premiumList, from: today } });
    expect(rules.statusCode).toBe(201);

    const before = (await t.app.inject({ method: 'POST', url: '/erp/v1/artisans/tiers/recompute', headers: auth(manager) })).json();
    expect(before).toEqual({ evaluated: 1, promoted: [], demoted: [] });
    await t.admin.query(
      `INSERT INTO sales.invoices (company_id, number, type, customer_id, issue_date, subtotal, grand_total, status) VALUES ($1, $2, 'INVOICE', $3, current_date, 2000, 2000, 'ISSUED')`,
      [t.world.companyId, `FA-ART-${suffix}`, artisanCustomer],
    );
    const after = (await t.app.inject({ method: 'POST', url: '/erp/v1/artisans/tiers/recompute', headers: auth(manager) })).json();
    expect(after).toEqual({ evaluated: 1, promoted: ['Plomberie Amrani'], demoted: [] });
    const detail = (await t.app.inject({ method: 'GET', url: `/erp/v1/artisans/${artisanId}`, headers: auth(manager) })).json();
    expect([detail.tier, detail.priceList.code, detail.purchases.total12m, detail.premiumRule.eligible]).toEqual(['PREMIUM', 'ARTISAN_PREMIUM', '2000.00', true]);
    expect(await price(artisanCustomer)).toBe('850.00');
  });

  it('demande de service : sollicitation, devis, rendez-vous, intervention, avis modéré par une autre personne', async () => {
    const address = (await t.admin.query<{ id: string }>(`SELECT id FROM sales.customer_addresses WHERE customer_id = $1`, [requester])).rows[0]!.id;
    const created = await t.app.inject({
      method: 'POST',
      url: '/erp/v1/service-requests',
      headers: auth(manager),
      payload: { customerId: requester, specialtyId: plumber, addressId: address, description: 'Fuite sous l’évier de la cuisine' },
    });
    expect(created.statusCode).toBe(201);
    const id = created.json().id;
    expect([created.json().status, created.json().wilayaCode]).toEqual(['OPEN', 16]);
    const candidates = (await t.app.inject({ method: 'GET', url: `/erp/v1/service-requests/${id}/candidates`, headers: auth(manager) })).json();
    expect(candidates).toEqual([expect.objectContaining({ artisanId, coversArea: true, invited: false })]);
    const notInvited = await t.app.inject({ method: 'POST', url: `/erp/v1/service-requests/${id}/quotes`, headers: auth(manager), payload: { artisanId, amount: '4500.00', description: 'Remplacement du siphon' } });
    expect(notInvited.statusCode).toBe(422);
    await t.app.inject({ method: 'POST', url: `/erp/v1/service-requests/${id}/invitations`, headers: auth(manager), payload: { artisanIds: [artisanId] } });
    const quoted = await t.app.inject({ method: 'POST', url: `/erp/v1/service-requests/${id}/quotes`, headers: auth(manager), payload: { artisanId, amount: '4500.00', description: 'Remplacement du siphon' } });
    expect(quoted.json().status).toBe('QUOTED');
    expect((await t.app.inject({ method: 'POST', url: `/erp/v1/service-requests/${id}/quotes`, headers: auth(manager), payload: { artisanId, amount: '4000.00', description: 'Autre' } })).statusCode).toBe(409);
    const quoteId = quoted.json().quoteList[0].id;
    expect((await t.app.inject({ method: 'POST', url: `/erp/v1/service-requests/${id}/appointment`, headers: auth(manager), payload: { scheduledAt: new Date(Date.now() + 3_600_000).toISOString() } })).statusCode).toBe(409);
    const accepted = await t.app.inject({ method: 'POST', url: `/erp/v1/service-requests/${id}/quotes/${quoteId}/accept`, headers: auth(manager) });
    expect([accepted.json().status, accepted.json().invitedArtisans[0].status]).toEqual(['ACCEPTED', 'SELECTED']);
    expect((await t.app.inject({ method: 'POST', url: `/erp/v1/service-requests/${id}/appointment`, headers: auth(manager), payload: { scheduledAt: '2020-01-01T09:00:00Z' } })).statusCode).toBe(422);
    const scheduled = await t.app.inject({ method: 'POST', url: `/erp/v1/service-requests/${id}/appointment`, headers: auth(manager), payload: { scheduledAt: new Date(Date.now() + 120_000).toISOString() } });
    expect(scheduled.json().status).toBe('SCHEDULED');
    const done = await t.app.inject({ method: 'POST', url: `/erp/v1/service-requests/${id}/appointment/done`, headers: auth(manager) });
    expect([done.json().status, done.json().appointment.status]).toEqual(['DONE', 'DONE']);

    const reviewed = await t.app.inject({ method: 'POST', url: `/erp/v1/service-requests/${id}/review`, headers: auth(manager), payload: { rating: 4, comment: 'Rapide et propre' } });
    expect(reviewed.json().review.status).toBe('PENDING');
    const reviewId = reviewed.json().review.id;
    expect((await t.app.inject({ method: 'POST', url: `/erp/v1/artisan-reviews/${reviewId}/publish`, headers: auth(manager), payload: { reason: 'Avis conforme' } })).json().code).toBe('SEGREGATION_OF_DUTIES');
    expect((await t.app.inject({ method: 'POST', url: `/erp/v1/artisan-reviews/${reviewId}/publish`, headers: auth(admin), payload: { reason: 'Avis conforme' } })).json().status).toBe('PUBLISHED');
    const artisan = (await t.app.inject({ method: 'GET', url: `/erp/v1/artisans/${artisanId}`, headers: auth(manager) })).json();
    expect([artisan.ratingAvg, artisan.ratingCount]).toEqual(['4.00', 1]);

    const other = (await t.app.inject({ method: 'POST', url: '/erp/v1/service-requests', headers: auth(manager), payload: { customerId: requester, specialtyId: plumber, description: 'Chauffe-eau à remplacer' } })).json();
    const cancelled = await t.app.inject({ method: 'POST', url: `/erp/v1/service-requests/${other.id}/cancel`, headers: auth(manager), payload: { reason: 'Le client a trouvé une solution' } });
    expect(cancelled.json().status).toBe('CANCELLED');
    const kpis = (await t.app.inject({ method: 'GET', url: '/erp/v1/artisans/summary', headers: auth(manager) })).json();
    expect(kpis).toEqual({ pending: 0, verified: 1, premium: 1, openRequests: 0, pendingReviews: 0 });
  });
});
