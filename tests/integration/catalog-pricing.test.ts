import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { login, newKey, saleBody, setupWorld, type TestContext } from './support/fixture';

/**
 * Lot B — catalogue et prix : produit avec variantes et conditionnements, prix
 * datés sans écrasement, simulation par le moteur serveur, promotion automatique
 * appliquée en caisse, TVA datée.
 */
describe('Catalogue et tarification', () => {
  let t: TestContext;
  let admin: string;
  let cashier: string;
  const auth = (token: string) => ({ authorization: `Bearer ${token}` });
  let productId: string;
  let variantId: string;
  let publicListId: string;
  // Le SKU est unique dans toute la base (contrainte uq_variants_sku) : codes propres à chaque exécution.
  const run = Date.now().toString(36).toUpperCase();

  beforeAll(async () => {
    t = await setupWorld({ stockA: 20, terminalsA: 1, creditLimit: '0' });
    admin = await login(t.app, 'erp', t.world.emails.admin);
    cashier = await login(t.app, 'pos', t.world.emails.cashierA);
  });

  afterAll(async () => {
    await t?.close();
  });

  it('crée une catégorie puis un produit avec variante, conditionnement et codes-barres', async () => {
    const units = (await t.app.inject({ method: 'GET', url: '/erp/v1/catalog/units', headers: auth(admin) })).json() as Array<{ id: string; code: string }>;
    const taxes = (await t.app.inject({ method: 'GET', url: '/erp/v1/catalog/tax-rates', headers: auth(admin) })).json() as Array<{ id: string; code: string }>;
    const cat = await t.app.inject({ method: 'POST', url: '/erp/v1/catalog/categories', headers: auth(admin), payload: { slug: `peinture-${run.toLowerCase()}`, nameFr: 'Peinture', nameAr: 'طلاء' } });
    expect(cat.statusCode).toBe(201);

    const created = await t.app.inject({
      method: 'POST',
      url: '/erp/v1/catalog/products',
      headers: auth(admin),
      payload: {
        code: `PNT-${run}`,
        nameFr: 'Peinture acrylique',
        categoryId: cat.json().id,
        taxRateId: taxes.find((x) => x.code === 'TVA19')!.id,
        baseUnitId: units.find((u) => u.code === 'PCE')!.id,
        barcode: `613${Date.now()}`.slice(0, 13),
      },
    });
    expect(created.statusCode).toBe(201);
    productId = created.json().id;
    const version = created.json().version as number;
    expect(created.json().variants).toHaveLength(1);

    const variant = await t.app.inject({
      method: 'POST',
      url: `/erp/v1/catalog/products/${productId}/variants`,
      headers: auth(admin),
      payload: { sku: `PNT-${run}-BLEU`, attributes: { couleur: 'Bleu' } },
    });
    expect(variant.statusCode).toBe(201);
    variantId = (variant.json().variants as Array<{ id: string; sku: string }>).find((v) => v.sku === `PNT-${run}-BLEU`)!.id;

    const carton = await t.app.inject({
      method: 'POST',
      url: `/erp/v1/catalog/variants/${variantId}/units`,
      headers: auth(admin),
      payload: { unitId: units.find((u) => u.code === 'CRT')!.id, factor: '4', isSalesUnit: true, isPurchaseUnit: true },
    });
    expect(carton.statusCode).toBe(201);

    const stale = await t.app.inject({
      method: 'PATCH',
      url: `/erp/v1/catalog/products/${productId}`,
      headers: { ...auth(admin), 'if-match': `"${version}"` },
      payload: { nameFr: 'Peinture acrylique mate' },
    });
    expect(stale.statusCode).toBe(409);

    const unpublishable = await t.app.inject({ method: 'PATCH', url: `/erp/v1/catalog/products/${productId}`, headers: { ...auth(admin), 'if-match': `"${carton.json().version}"` }, payload: { status: 'INACTIVE' } });
    expect(unpublishable.statusCode).toBe(200);
    const publish = await t.app.inject({ method: 'POST', url: `/erp/v1/catalog/products/${productId}/publication`, headers: auth(admin), payload: { published: true } });
    expect(publish.statusCode).toBe(422);

    // Réactivé : un produit inactif n'est pas vendable, le moteur ne lui donne aucun prix.
    const reactivated = await t.app.inject({
      method: 'PATCH',
      url: `/erp/v1/catalog/products/${productId}`,
      headers: { ...auth(admin), 'if-match': `"${unpublishable.json().version}"` },
      payload: { status: 'ACTIVE' },
    });
    expect(reactivated.statusCode).toBe(200);
  });

  it('un nouveau prix clôt la période en cours : jamais d’écrasement, historique conservé', async () => {
    const lists = (await t.app.inject({ method: 'GET', url: '/erp/v1/price-lists', headers: auth(admin) })).json() as Array<{ id: string; code: string; version: number }>;
    publicListId = lists.find((l) => l.code === 'PUBLIC_B2C')!.id;
    const before = lists.find((l) => l.code === 'PUBLIC_B2C')!.version;

    const first = await t.app.inject({ method: 'POST', url: `/erp/v1/price-lists/${publicListId}/items`, headers: auth(admin), payload: { variantId, unitPrice: '2400.00', reason: 'Prix de lancement' } });
    expect(first.statusCode).toBe(201);
    const second = await t.app.inject({ method: 'POST', url: `/erp/v1/price-lists/${publicListId}/items`, headers: auth(admin), payload: { variantId, unitPrice: '2500.00', reason: 'Hausse fournisseur' } });
    expect(second.statusCode).toBe(201);
    const current = second.json() as Array<{ unitPrice: string; current: boolean }>;
    expect(current.filter((i) => i.current).map((i) => i.unitPrice)).toEqual(['2500.00']);

    const history = (await t.app.inject({ method: 'GET', url: `/erp/v1/price-items?variantId=${variantId}&history=true`, headers: auth(admin) })).json() as unknown[];
    expect(history.length).toBe(2);

    const after = ((await t.app.inject({ method: 'GET', url: '/erp/v1/price-lists', headers: auth(admin) })).json() as Array<{ code: string; version: number }>).find((l) => l.code === 'PUBLIC_B2C')!.version;
    expect(after).toBeGreaterThan(before);

    const resolved = await t.app.inject({ method: 'GET', url: `/erp/v1/pricing/resolve?variantId=${variantId}&quantity=2`, headers: auth(admin) });
    expect(resolved.json()).toMatchObject({ unitPrice: '2500.00', priceListCode: 'PUBLIC_B2C', netLineTotal: '5000.00' });
  });

  it('une promotion automatique s’applique en caisse sans exiger le droit de remise du caissier', async () => {
    const promo = await t.app.inject({
      method: 'POST',
      url: '/erp/v1/promotions',
      headers: auth(admin),
      payload: {
        code: 'LANCEMENT-10',
        type: 'PERCENT',
        rules: { target: { kind: 'VARIANTS', ids: [t.world.variantId] }, percent: '10' },
        validFrom: new Date(Date.now() - 60_000).toISOString(),
        channels: ['POS'],
      },
    });
    expect(promo.statusCode).toBe(201);
    const activate = await t.app.inject({ method: 'POST', url: `/erp/v1/promotions/${promo.json().id}/status`, headers: auth(admin), payload: { status: 'ACTIVE', reason: 'Lancement' } });
    expect(activate.statusCode).toBe(204);

    const products = (await t.app.inject({ method: 'GET', url: `/pos/v1/catalog/products?terminalId=${t.world.terminalsA[0]}`, headers: auth(cashier) })).json() as Array<{ variantId: string; promotions: unknown[] }>;
    expect(products.find((p) => p.variantId === t.world.variantId)?.promotions).toHaveLength(1);

    const body = saleBody(t.world, t.world.terminalsA[0]!, { quantity: '2' });
    const sale = await t.app.inject({
      method: 'POST',
      url: '/pos/v1/sales',
      headers: { ...auth(cashier), 'idempotency-key': newKey() },
      payload: { ...body, payments: [{ method: 'CASH', amount: '1800.00' }] },
    });
    expect(sale.statusCode).toBe(201);
    expect(sale.json().totals).toMatchObject({ discountTotal: '200.00', grandTotal: '1800.00' });
    expect(sale.json().paymentStatus).toBe('PAID');

    const ended = await t.app.inject({ method: 'POST', url: `/erp/v1/promotions/${promo.json().id}/status`, headers: auth(admin), payload: { status: 'ENDED', reason: 'Fin' } });
    expect(ended.statusCode).toBe(204);
    const revive = await t.app.inject({ method: 'POST', url: `/erp/v1/promotions/${promo.json().id}/status`, headers: auth(admin), payload: { status: 'ACTIVE', reason: 'Essai' } });
    expect(revive.statusCode).toBe(409);
  });

  it('un nouveau taux de TVA clôt l’ancien et les produits basculent', async () => {
    const created = await t.app.inject({
      method: 'POST',
      url: '/erp/v1/catalog/tax-rates',
      headers: auth(admin),
      payload: { code: 'TVA19', rate: '19.00', validFrom: new Date().toISOString().slice(0, 10), reason: 'Reconduction du taux normal' },
    });
    expect(created.statusCode).toBe(201);
    const taxes = (await t.app.inject({ method: 'GET', url: '/erp/v1/catalog/tax-rates', headers: auth(admin) })).json() as Array<{ id: string; code: string; validTo: string | null; productCount: number }>;
    const open = taxes.filter((x) => x.code === 'TVA19' && x.validTo === null);
    expect(open).toHaveLength(1);
    expect(open[0]!.id).toBe(created.json().id);
    expect(open[0]!.productCount).toBeGreaterThan(0);
  });
});
