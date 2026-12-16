import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { login, newKey, setupWorld, type TestContext } from './support/fixture';

/**
 * Lot E — ventes et facturation : commande back-office (crédit sous verrou,
 * réservation), livraison au CMUP, facture et registre client, encaissements,
 * retour en quarantaine puis remise en stock avec avoir, remboursement approuvé
 * par une autre personne, relevé de compte.
 */
describe('Ventes et facturation', () => {
  let t: TestContext;
  let admin: string;
  let manager: string;
  let orderId: string;
  let invoiceId: string;
  let returnId: string;
  let safeId: string;
  const auth = (token: string) => ({ authorization: `Bearer ${token}` });
  const line = (quantity: string) => ({ variantId: t.world.variantId, productUnitId: t.world.productUnitId, quantity });
  const stock = async () => {
    const page = (await t.app.inject({ method: 'GET', url: `/erp/v1/stock?locationId=${t.world.storeLocationA}&variantId=${t.world.variantId}`, headers: auth(admin) })).json() as {
      items: Array<{ onHand: string; reserved: string }>;
    };
    return { onHand: Number(page.items[0]!.onHand), reserved: Number(page.items[0]!.reserved) };
  };
  const balance = async () => Number((await t.app.inject({ method: 'GET', url: `/erp/v1/customers/${t.world.customerId}/balance`, headers: auth(admin) })).json().balance);
  const order = (token: string, quantity: string) =>
    t.app.inject({ method: 'POST', url: '/erp/v1/orders', headers: auth(token), payload: { customerId: t.world.customerId, branchId: t.world.branchA, fulfillLocationId: t.world.storeLocationA, lines: [line(quantity)] } });

  beforeAll(async () => {
    t = await setupWorld({ stockA: 20, terminalsA: 1, creditLimit: '5000' });
    admin = await login(t.app, 'erp', t.world.emails.admin);
    manager = await login(t.app, 'erp', t.world.emails.manager);
    safeId = (await t.admin.query<{ id: string }>(`SELECT id FROM finance.cash_accounts WHERE company_id = $1 AND type = 'SAFE' AND branch_id = $2`, [t.world.companyId, t.world.branchA])).rows[0]!.id;
  });

  afterAll(async () => {
    await t?.close();
  });

  it('confirme dans le plafond de crédit avec réservation, refuse au-delà', async () => {
    const created = await order(manager, '4');
    expect(created.statusCode).toBe(201);
    orderId = created.json().id;
    expect(created.json().status).toBe('DRAFT');
    expect(created.json().totals.grandTotal).toBe('4000.00');

    const confirmed = await t.app.inject({ method: 'POST', url: `/erp/v1/orders/${orderId}/confirm`, headers: auth(manager), payload: {} });
    expect(confirmed.statusCode).toBe(200);
    expect(confirmed.json().lines[0].reserved).toBe('4.000');
    expect(await stock()).toEqual({ onHand: 20, reserved: 4 });

    const second = (await order(manager, '2')).json();
    const refused = await t.app.inject({ method: 'POST', url: `/erp/v1/orders/${second.id}/confirm`, headers: auth(manager), payload: {} });
    expect(refused.statusCode).toBe(422);
    expect(refused.json().code).toBe('CREDIT_LIMIT_EXCEEDED');
    const cancelled = await t.app.inject({ method: 'POST', url: `/erp/v1/orders/${second.id}/cancel`, headers: auth(manager), payload: { reason: 'Hors plafond' } });
    expect(cancelled.json().status).toBe('CANCELLED');
  });

  it('livre (sortie des réservations au CMUP), facture une seule fois, encaisse en deux fois', async () => {
    const delivered = await t.app.inject({ method: 'POST', url: `/erp/v1/orders/${orderId}/deliver`, headers: auth(manager), payload: {} });
    expect(delivered.statusCode).toBe(200);
    expect(delivered.json().lines[0].unitCost).toBe('600.00');
    expect(await stock()).toEqual({ onHand: 16, reserved: 0 });

    const invoiced = await t.app.inject({ method: 'POST', url: `/erp/v1/orders/${orderId}/invoice`, headers: auth(manager), payload: {} });
    expect(invoiced.statusCode).toBe(200);
    invoiceId = invoiced.json().invoices[0].id;
    expect(invoiced.json().invoices[0].number).toMatch(/^FA-BA-/);
    expect((await t.app.inject({ method: 'POST', url: `/erp/v1/orders/${orderId}/invoice`, headers: auth(manager), payload: {} })).statusCode).toBe(409);
    expect(await balance()).toBe(4000);
    const cancelInvoiced = await t.app.inject({ method: 'POST', url: `/erp/v1/orders/${orderId}/cancel`, headers: auth(manager), payload: { reason: 'Essai' } });
    expect(cancelInvoiced.statusCode).toBe(409);

    const pay = (amount: string) =>
      t.app.inject({
        method: 'POST',
        url: '/erp/v1/customer-payments',
        headers: { ...auth(manager), 'idempotency-key': newKey() },
        payload: { customerId: t.world.customerId, cashAccountId: safeId, method: 'CASH', allocations: [{ invoiceId, amount }] },
      });
    expect((await pay('2500.00')).statusCode).toBe(201);
    expect((await t.app.inject({ method: 'GET', url: `/erp/v1/orders/${orderId}`, headers: auth(admin) })).json().paymentStatus).toBe('PARTIALLY_PAID');
    const over = await pay('2000.00');
    expect(over.json().code).toBe('PAYMENT_OVER_ALLOCATED');
    expect((await pay('1500.00')).statusCode).toBe(201);
    const after = (await t.app.inject({ method: 'GET', url: `/erp/v1/orders/${orderId}`, headers: auth(admin) })).json();
    expect(after.paymentStatus).toBe('PAID');
    expect(after.status).toBe('COMPLETED');
    expect(await balance()).toBe(0);
  });

  it('retour : quarantaine, inspection, remise en stock et avoir ; remboursement approuvé par une autre personne', async () => {
    const lineId = (await t.app.inject({ method: 'GET', url: `/erp/v1/orders/${orderId}`, headers: auth(admin) })).json().lines[0].id;
    const tooMany = await t.app.inject({ method: 'POST', url: '/erp/v1/returns', headers: auth(manager), payload: { orderId, reason: 'Sac abîmé', lines: [{ orderLineId: lineId, quantity: '5' }] } });
    expect(tooMany.statusCode).toBe(422);
    const created = await t.app.inject({ method: 'POST', url: '/erp/v1/returns', headers: auth(manager), payload: { orderId, reason: 'Sac abîmé', lines: [{ orderLineId: lineId, quantity: '1' }] } });
    expect(created.statusCode).toBe(201);
    returnId = created.json().id;
    expect(created.json().number).toMatch(/^RET-BA-/);
    for (const action of ['approve', 'receive']) {
      expect((await t.app.inject({ method: 'POST', url: `/erp/v1/returns/${returnId}/${action}`, headers: auth(manager), payload: {} })).statusCode).toBe(200);
    }
    const returnLine = created.json().lines[0].id;
    const inspected = await t.app.inject({ method: 'POST', url: `/erp/v1/returns/${returnId}/inspection`, headers: auth(manager), payload: { lines: [{ lineId: returnLine, condition: 'NEW', decision: 'RESTOCK' }] } });
    expect(inspected.json().status).toBe('INSPECTED');
    const accepted = await t.app.inject({ method: 'POST', url: `/erp/v1/returns/${returnId}/accept`, headers: auth(manager), payload: {} });
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json().creditNoteNumber).toMatch(/^AV-BA-/);
    expect(accepted.json().creditAmount).toBe('1000.00');
    expect(accepted.json().refundableAmount).toBe('1000.00');
    expect((await stock()).onHand).toBe(17);
    expect(await balance()).toBe(-1000);
    const orderAfter = (await t.app.inject({ method: 'GET', url: `/erp/v1/orders/${orderId}`, headers: auth(admin) })).json();
    expect(orderAfter.status).toBe('PARTIALLY_RETURNED');
    expect(orderAfter.lines[0].returned).toBe('1.000');

    const refund = await t.app.inject({ method: 'POST', url: '/erp/v1/refunds', headers: auth(manager), payload: { returnId, amount: '1000.00', reason: 'Remboursement du sac' } });
    expect(refund.statusCode).toBe(201);
    const refundId = refund.json().id;
    const self = await t.app.inject({ method: 'POST', url: `/erp/v1/refunds/${refundId}/decision`, headers: auth(admin), payload: { approve: true, reason: 'Accord du responsable' } });
    expect(self.statusCode).toBe(200);
    const paid = await t.app.inject({
      method: 'POST',
      url: `/erp/v1/refunds/${refundId}/payment`,
      headers: { ...auth(manager), 'idempotency-key': newKey() },
      payload: { cashAccountId: safeId, method: 'CASH' },
    });
    expect(paid.json().status).toBe('PAID');
    expect(await balance()).toBe(0);
    const ret = (await t.app.inject({ method: 'GET', url: `/erp/v1/returns/${returnId}`, headers: auth(admin) })).json();
    expect(ret.status).toBe('REFUNDED');
    expect((await t.app.inject({ method: 'GET', url: `/erp/v1/orders/${orderId}`, headers: auth(admin) })).json().paymentStatus).toBe('PARTIALLY_REFUNDED');
  });

  it('refuse qu’un demandeur approuve son propre remboursement ; facture, avoir et relevé cohérents', async () => {
    const lineId = (await t.app.inject({ method: 'GET', url: `/erp/v1/orders/${orderId}`, headers: auth(admin) })).json().lines[0].id;
    const r = (await t.app.inject({ method: 'POST', url: '/erp/v1/returns', headers: auth(admin), payload: { orderId, reason: 'Deuxième sac', lines: [{ orderLineId: lineId, quantity: '1' }] } })).json();
    for (const action of ['approve', 'receive']) await t.app.inject({ method: 'POST', url: `/erp/v1/returns/${r.id}/${action}`, headers: auth(admin), payload: {} });
    await t.app.inject({ method: 'POST', url: `/erp/v1/returns/${r.id}/inspection`, headers: auth(admin), payload: { lines: [{ lineId: r.lines[0].id, condition: 'DAMAGED', decision: 'DAMAGED' }] } });
    await t.app.inject({ method: 'POST', url: `/erp/v1/returns/${r.id}/accept`, headers: auth(admin), payload: {} });
    expect((await stock()).onHand).toBe(17);
    const refund = (await t.app.inject({ method: 'POST', url: '/erp/v1/refunds', headers: auth(admin), payload: { returnId: r.id, amount: '500.00', reason: 'Geste' } })).json();
    const self = await t.app.inject({ method: 'POST', url: `/erp/v1/refunds/${refund.id}/decision`, headers: auth(admin), payload: { approve: true, reason: 'Moi-même' } });
    expect(self.json().code).toBe('SEGREGATION_OF_DUTIES');

    const invoice = (await t.app.inject({ method: 'GET', url: `/erp/v1/invoices/${invoiceId}`, headers: auth(admin) })).json();
    expect(invoice.creditNotes).toHaveLength(2);
    expect(invoice.lines[0].credited).toBe('2.000');
    expect(invoice.chainHash).toMatch(/^[0-9a-f]{64}$/);
    const tooMuch = await t.app.inject({ method: 'POST', url: `/erp/v1/invoices/${invoiceId}/credit-notes`, headers: auth(admin), payload: { reason: 'Trop', lines: [{ invoiceLineId: invoice.lines[0].id, quantity: '3' }] } });
    expect(tooMuch.statusCode).toBe(422);

    const statement = (await t.app.inject({ method: 'GET', url: `/erp/v1/customers/${t.world.customerId}/statement`, headers: auth(admin) })).json();
    expect(statement.entries.map((e: { type: string }) => e.type)).toEqual(['INVOICE', 'PAYMENT', 'PAYMENT', 'CREDIT_NOTE', 'REFUND', 'CREDIT_NOTE']);
    expect(statement.closingBalance).toBe('-1000.00');
  });
});
