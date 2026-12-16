import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { login, PASSWORD, setupWorld, type TestContext } from './support/fixture';

/**
 * Lot K — boutique en ligne : checkout avec « X achetés, Y offerts », coupon (plafond par
 * client), livraison offerte ; administration des commandes (confirmation, expédition, suivi,
 * livraison, colis retourné), tarifs de livraison, avis produits, paniers abandonnés.
 */
describe('E-commerce', () => {
  let t: TestContext;
  let admin: string;
  let shop: string;
  let ecom: string;
  let customerId: string;
  let addressId: string;
  let firstOrder: string;
  const auth = (token: string) => ({ authorization: `Bearer ${token}` });
  const suffix = Date.now().toString(36).toUpperCase();
  const onHand = async () => (await t.admin.query<{ q: string }>(`SELECT on_hand::text AS q FROM inventory.stock_balances WHERE location_id = $1 AND variant_id = $2`, [t.world.storeLocationA, t.world.variantId])).rows[0]!.q;
  const setCart = async (quantity: string) => {
    const r = await t.app.inject({ method: 'PUT', url: '/shop/v1/cart/items', headers: auth(shop), payload: { variantId: t.world.variantId, productUnitId: t.world.productUnitId, quantity } });
    expect(r.statusCode).toBe(200);
    return r.json() as { version: number };
  };
  const quote = (couponCode?: string) =>
    t.app.inject({ method: 'POST', url: '/shop/v1/checkout/quote', headers: auth(shop), payload: { addressId, shippingMethod: 'HOME', ...(couponCode ? { couponCode } : {}) } });
  const checkout = (cartVersion: number, couponCode?: string) =>
    t.app.inject({
      method: 'POST',
      url: '/shop/v1/checkout',
      headers: { ...auth(shop), 'idempotency-key': randomUUID() },
      payload: { cartVersion, addressId, shippingMethod: 'HOME', paymentMethod: 'COD', ...(couponCode ? { couponCode } : {}) },
    });

  beforeAll(async () => {
    t = await setupWorld({ stockA: 20, terminalsA: 0, creditLimit: '0' });
    admin = await login(t.app, 'erp', t.world.emails.admin);
    const roles = (await t.app.inject({ method: 'GET', url: '/erp/v1/roles', headers: auth(admin) })).json() as Array<{ id: string; code: string }>;
    const user = async (code: string, prefix: string) => {
      const email = `${prefix}-${suffix}@test.local`.toLowerCase();
      const r = await t.app.inject({ method: 'POST', url: '/erp/v1/users', headers: auth(admin), payload: { email, password: PASSWORD, roleId: roles.find((x) => x.code === code)!.id } });
      expect(r.statusCode).toBe(201);
      return { email, id: (r.json() as { id: string }).id };
    };
    const client = await user('CUSTOMER', 'client-k');
    const manager = await user('ECOM_MANAGER', 'ecom-k');
    customerId = (await t.admin.query<{ id: string }>(`INSERT INTO sales.customers (company_id, code, display_name, phone) VALUES ($1, $2, 'Client Web', '0550000077') RETURNING id`, [t.world.companyId, `WEB-${suffix}`])).rows[0]!.id;
    await t.admin.query(`INSERT INTO sales.customer_users (customer_id, user_id, role) VALUES ($1, $2, 'OWNER')`, [customerId, client.id]);
    addressId = (
      await t.admin.query<{ id: string }>(`INSERT INTO sales.customer_addresses (customer_id, label, wilaya_code, commune, address_line) VALUES ($1, 'Maison', 16, 'Kouba', '5 rue des Oliviers') RETURNING id`, [customerId])
    ).rows[0]!.id;
    await t.admin.query(`INSERT INTO core.settings (company_id, key, value) VALUES ($1, 'ecommerce.fulfillment', $2)`, [
      t.world.companyId,
      JSON.stringify({ locationId: t.world.storeLocationA, branchId: t.world.branchA, reservationMinutes: 60 }),
    ]);
    // Promotions (valeurs d'exemple) : 3 achetés + 1 offert, coupon −10 % une fois par client, livraison offerte dès 3 500.
    const promo = (code: string, type: string, rules: object) =>
      t.admin.query<{ id: string }>(
        `INSERT INTO catalog.promotions (company_id, code, type, rules, validity, channels, status) VALUES ($1, $2, $3, $4, tstzrange(now() - interval '1 day', NULL), ARRAY['WEB'], 'ACTIVE') RETURNING id`,
        [t.world.companyId, code, type, JSON.stringify(rules)],
      );
    await promo('B3G1', 'BUY_X_GET_Y', { target: { kind: 'ALL' }, buyQty: 3, getQty: 1 });
    await promo('LIVR', 'FREE_SHIPPING', { target: { kind: 'ALL' }, minOrderAmount: '3500.00' });
    const welcome = (await promo('WEB10', 'PERCENT', { target: { kind: 'ALL' }, percent: '10' })).rows[0]!.id;
    await t.admin.query(`INSERT INTO catalog.coupons (promotion_id, code, max_uses_per_customer) VALUES ($1, $2, 1)`, [welcome, `BIENVENUE${suffix}`]);
    shop = await login(t.app, 'shop', client.email);
    ecom = await login(t.app, 'erp', manager.email);
  });

  afterAll(async () => {
    await t?.close();
  });

  it('checkout : « 3 achetés, 1 offert », coupon sans effet refusé, coupon −10 %, plafond par client, tarifs de livraison', async () => {
    await setCart('4');
    const noRate = await quote();
    expect(noRate.json().detail).toMatch(/Mode de livraison indisponible/);
    const rates = await t.app.inject({ method: 'PUT', url: '/erp/v1/ecommerce/shipping-rates', headers: auth(ecom), payload: { wilayaCodes: [16, 9, 35], method: 'HOME', fee: '500.00', delayDays: 2 } });
    expect((rates.json() as unknown[]).length).toBe(3);

    const fourUnits = (await quote()).json();
    expect(fourUnits.benefits).toEqual({ promotions: [{ code: 'B3G1', discount: '1000.00' }], couponCode: null, shippingFee: '500.00', freeShipping: null });
    expect(fourUnits.totals.grandTotal).toBe('3500.00');
    const useless = await quote(`bienvenue${suffix}`);
    expect(useless.json().detail).toMatch(/sans effet/);
    expect((await quote('INCONNU')).json().detail).toMatch(/inconnu/);

    await setCart('5');
    const five = (await quote()).json();
    // 5 unités : une offerte (1 000), 4 000 de marchandise : livraison offerte par LIVR.
    expect([five.totals.grandTotal, five.benefits.freeShipping]).toEqual(['4000.00', 'LIVR']);

    const cart = await setCart('2');
    const coupon = (await quote(`BIENVENUE${suffix}`)).json();
    expect(coupon.benefits.promotions).toEqual([{ code: 'WEB10', discount: '200.00' }]);
    expect(coupon.totals.grandTotal).toBe('2300.00');
    const placed = await checkout(cart.version, `BIENVENUE${suffix}`);
    expect(placed.statusCode).toBe(201);
    firstOrder = placed.json().orderId;
    expect([placed.json().status, placed.json().benefits.couponCode]).toEqual(['PENDING', `BIENVENUE${suffix}`]);
    const redeemed = await t.admin.query(`SELECT 1 FROM catalog.coupon_redemptions WHERE order_id = $1`, [firstOrder]);
    expect(redeemed.rowCount).toBe(1);

    const again = await setCart('2');
    expect((await checkout(again.version, `BIENVENUE${suffix}`)).json().detail).toMatch(/déjà utilisé par ce client/);
  });

  it('administration : confirmation, expédition, sortie de stock à l’expédition, livraison suivie', async () => {
    const queue = (await t.app.inject({ method: 'GET', url: '/erp/v1/ecommerce/orders?queue=TO_CONFIRM', headers: auth(ecom) })).json();
    expect(queue.items.map((o: { id: string }) => o.id)).toContain(firstOrder);
    expect(queue.items[0].reservationExpiresAt).not.toBeNull();
    const confirmed = await t.app.inject({ method: 'POST', url: `/erp/v1/ecommerce/orders/${firstOrder}/confirm`, headers: auth(ecom), payload: { reason: 'Client joint par téléphone' } });
    expect([confirmed.json().status, confirmed.json().reservationExpiresAt, confirmed.json().couponCode]).toEqual(['CONFIRMED', null, `BIENVENUE${suffix}`]);

    const noCarrier = await t.app.inject({ method: 'POST', url: `/erp/v1/ecommerce/orders/${firstOrder}/shipments`, headers: auth(ecom), payload: {} });
    expect(noCarrier.json().detail).toMatch(/Transporteur obligatoire/);
    const shipped = await t.app.inject({ method: 'POST', url: `/erp/v1/ecommerce/orders/${firstOrder}/shipments`, headers: auth(ecom), payload: { carrier: 'Yalidine', trackingNumber: `YAL-${suffix}` } });
    expect(shipped.statusCode).toBe(201);
    const shipment = shipped.json().shipments[0];
    expect([shipped.json().status, shipment.status, shipment.fee]).toEqual(['READY', 'PENDING', '500.00']);
    expect((await t.app.inject({ method: 'POST', url: `/erp/v1/ecommerce/orders/${firstOrder}/shipments`, headers: auth(ecom), payload: { carrier: 'Yalidine' } })).statusCode).toBe(409);

    const before = await onHand();
    const status = (s: string) => t.app.inject({ method: 'POST', url: `/erp/v1/ecommerce/orders/${firstOrder}/shipments/${shipment.id}/status`, headers: auth(ecom), payload: { status: s } });
    expect((await status('SHIPPED')).json().status).toBe('OUT_FOR_DELIVERY');
    expect(Number(before) - Number(await onHand())).toBe(2);
    expect((await status('PENDING')).statusCode).toBe(400);
    await status('IN_TRANSIT');
    const delivered = (await status('DELIVERED')).json();
    expect([delivered.status, delivered.shipments[0].status, delivered.shipments[0].events.map((e: { status: string }) => e.status)]).toEqual([
      'DELIVERED',
      'DELIVERED',
      ['PENDING', 'SHIPPED', 'IN_TRANSIT', 'DELIVERED'],
    ]);
    const order = await t.admin.query<{ fulfillment_status: string }>(`SELECT fulfillment_status FROM sales.orders WHERE id = $1`, [firstOrder]);
    expect(order.rows[0]!.fulfillment_status).toBe('FULFILLED');
  });

  it('colis en échec puis retourné : stock réintégré, commande annulée ; annulation d’une commande à confirmer', async () => {
    const cart = await setCart('1');
    const second = (await checkout(cart.version)).json().orderId;
    await t.app.inject({ method: 'POST', url: `/erp/v1/ecommerce/orders/${second}/confirm`, headers: auth(ecom), payload: {} });
    const s = (await t.app.inject({ method: 'POST', url: `/erp/v1/ecommerce/orders/${second}/shipments`, headers: auth(ecom), payload: { carrier: 'ZR Express' } })).json().shipments[0];
    const before = await onHand();
    const status = (st: string) => t.app.inject({ method: 'POST', url: `/erp/v1/ecommerce/orders/${second}/shipments/${s.id}/status`, headers: auth(ecom), payload: { status: st, note: 'Client injoignable' } });
    await status('SHIPPED');
    expect((await status('FAILED')).json().status).toBe('READY');
    const returned = (await status('RETURNED')).json();
    expect([returned.status, returned.shipments[0].status]).toEqual(['CANCELLED', 'RETURNED']);
    expect(await onHand()).toBe(before);

    const third = (await checkout((await setCart('1')).version)).json().orderId;
    expect((await t.app.inject({ method: 'POST', url: `/erp/v1/ecommerce/orders/${third}/cancel`, headers: auth(ecom), payload: {} })).statusCode).toBe(400);
    const cancelled = await t.app.inject({ method: 'POST', url: `/erp/v1/ecommerce/orders/${third}/cancel`, headers: auth(ecom), payload: { reason: 'Doublon signalé par le client' } });
    expect(cancelled.json().status).toBe('CANCELLED');
    const active = await t.admin.query(`SELECT 1 FROM inventory.stock_reservations r JOIN sales.order_lines l ON l.id = r.order_line_id WHERE l.order_id = $1 AND r.status = 'ACTIVE'`, [third]);
    expect(active.rowCount).toBe(0);
  });

  it('avis produits modérés, paniers inactifs marqués abandonnés, synthèse', async () => {
    const product = (await t.admin.query<{ id: string }>(`SELECT product_id AS id FROM catalog.product_variants WHERE id = $1`, [t.world.variantId])).rows[0]!.id;
    const review = (
      await t.admin.query<{ id: string }>(`INSERT INTO ecommerce.product_reviews (product_id, customer_id, order_id, rating, comment) VALUES ($1, $2, $3, 4, 'Bon produit') RETURNING id`, [product, customerId, firstOrder])
    ).rows[0]!.id;
    const pending = (await t.app.inject({ method: 'GET', url: '/erp/v1/ecommerce/product-reviews', headers: auth(ecom) })).json();
    expect(pending.items.map((r: { id: string }) => r.id)).toEqual([review]);
    const published = await t.app.inject({ method: 'POST', url: `/erp/v1/ecommerce/product-reviews/${review}/publish`, headers: auth(ecom), payload: { reason: 'Conforme' } });
    expect(published.json().status).toBe('PUBLISHED');

    // Panier d'un visiteur sans activité depuis 10 jours (dates posées à l'insertion).
    const list = (await t.admin.query<{ id: string }>(`SELECT id FROM catalog.price_lists WHERE company_id = $1 AND code = 'PUBLIC_B2C'`, [t.world.companyId])).rows[0]!.id;
    const stale = (
      await t.admin.query<{ id: string }>(
        `INSERT INTO ecommerce.carts (company_id, customer_id, guest_token, channel, price_list_id, created_at, updated_at)
         VALUES ($1, $2, $3, 'WEB', $4, now() - interval '10 days', now() - interval '10 days') RETURNING id`,
        [t.world.companyId, customerId, `guest-${suffix}`, list],
      )
    ).rows[0]!.id;
    await t.admin.query(`INSERT INTO ecommerce.cart_items (cart_id, variant_id, product_unit_id, quantity) VALUES ($1, $2, $3, 3)`, [stale, t.world.variantId, t.world.productUnitId]);
    const idle = (await t.app.inject({ method: 'GET', url: '/erp/v1/ecommerce/carts?view=IDLE', headers: auth(ecom) })).json();
    expect(idle.items).toEqual([expect.objectContaining({ customerName: 'Client Web', items: 1, estimatedValue: '3000.00' })]);
    const swept = await t.app.inject({ method: 'POST', url: '/erp/v1/ecommerce/carts/sweep', headers: auth(ecom), payload: { idleDays: 7 } });
    expect(swept.json()).toEqual({ abandoned: 1 });
    const summary = (await t.app.inject({ method: 'GET', url: '/erp/v1/ecommerce/summary', headers: auth(ecom) })).json();
    expect(summary).toMatchObject({ toConfirm: 0, toShip: 0, inDelivery: 0, deliveredToday: 1, pendingReviews: 0, idleCarts: 0 });
  });
});
