import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { login, newKey, PASSWORD, setupWorld, type TestContext } from './support/fixture';

/**
 * Lot D — achats : fournisseur, commande approuvée par une autre personne, réception
 * partielle avec frais d'approche (CMUP recalculé), facture rapprochée, paiement
 * préparé par le comptable et approuvé par une autre personne.
 */
describe('Achats', () => {
  let t: TestContext;
  let admin: string;
  let approver: string;
  let accountant: string;
  let supplierId: string;
  let poId: string;
  let receiptId: string;
  let invoiceId: string;
  let bankId: string;
  const auth = (token: string) => ({ authorization: `Bearer ${token}` });
  const suffix = Date.now().toString(36).toUpperCase();

  beforeAll(async () => {
    t = await setupWorld({ stockA: 20, terminalsA: 1, creditLimit: '0' });
    admin = await login(t.app, 'erp', t.world.emails.admin);
    const roles = (await t.app.inject({ method: 'GET', url: '/erp/v1/roles', headers: auth(admin) })).json() as Array<{ id: string; code: string }>;
    const createUser = async (email: string, role: string, branchId?: string) => {
      const r = await t.app.inject({
        method: 'POST',
        url: '/erp/v1/users',
        headers: auth(admin),
        payload: { email, password: PASSWORD, roleId: roles.find((x) => x.code === role)!.id, ...(branchId ? { branchId } : {}) },
      });
      expect(r.statusCode).toBe(201);
    };
    await createUser(`dir-${suffix}@test.local`.toLowerCase(), 'BRANCH_MANAGER', t.world.branchA);
    await createUser(`compta-${suffix}@test.local`.toLowerCase(), 'ACCOUNTANT');
    approver = await login(t.app, 'erp', `dir-${suffix}@test.local`.toLowerCase());
    accountant = await login(t.app, 'erp', `compta-${suffix}@test.local`.toLowerCase());
    bankId = (
      await t.admin.query<{ id: string }>(`INSERT INTO finance.cash_accounts (company_id, branch_id, type, name, bank_name) VALUES ($1, $2, 'BANK', 'Banque A', 'BNA') RETURNING id`, [
        t.world.companyId,
        t.world.branchA,
      ])
    ).rows[0]!.id;
  });

  afterAll(async () => {
    await t?.close();
  });

  it('fournisseur, puis commande soumise et approuvée par une autre personne', async () => {
    const supplier = await t.app.inject({ method: 'POST', url: '/erp/v1/suppliers', headers: auth(admin), payload: { code: 'CIMENTERIE', name: 'Cimenterie du Chélif', paymentTermsDays: 30 } });
    expect(supplier.statusCode).toBe(201);
    supplierId = supplier.json().id;
    expect((await t.app.inject({ method: 'POST', url: '/erp/v1/suppliers', headers: auth(admin), payload: { code: 'CIMENTERIE', name: 'Doublon' } })).statusCode).toBe(409);

    const po = await t.app.inject({
      method: 'POST',
      url: '/erp/v1/purchase-orders',
      headers: auth(admin),
      payload: { supplierId, branchId: t.world.branchA, lines: [{ variantId: t.world.variantId, productUnitId: t.world.productUnitId, quantity: '10', unitPrice: '800' }] },
    });
    expect(po.statusCode).toBe(201);
    poId = po.json().id;
    expect(po.json().number).toMatch(/^BC-BA-/);
    expect(po.json().grandTotal).toBe('9520.00');

    expect((await t.app.inject({ method: 'POST', url: `/erp/v1/purchase-orders/${poId}/submit`, headers: auth(admin), payload: {} })).statusCode).toBe(200);
    const self = await t.app.inject({ method: 'POST', url: `/erp/v1/purchase-orders/${poId}/approve`, headers: auth(admin), payload: {} });
    expect(self.statusCode).toBe(422);
    expect(self.json().code).toBe('SEGREGATION_OF_DUTIES');
    const approved = await t.app.inject({ method: 'POST', url: `/erp/v1/purchase-orders/${poId}/approve`, headers: auth(approver), payload: {} });
    expect(approved.statusCode).toBe(200);
    expect(approved.json().status).toBe('APPROVED');
  });

  it('réception partielle avec fret : entrée au coût de revient et CMUP recalculé', async () => {
    const po = (await t.app.inject({ method: 'GET', url: `/erp/v1/purchase-orders/${poId}`, headers: auth(admin) })).json() as { lines: Array<{ id: string }> };
    const lineId = po.lines[0]!.id;
    const tooMuch = await t.app.inject({ method: 'POST', url: '/erp/v1/goods-receipts', headers: auth(admin), payload: { purchaseOrderId: poId, locationId: t.world.storeLocationA, lines: [{ poLineId: lineId, quantity: '12' }] } });
    expect(tooMuch.statusCode).toBe(422);

    const receipt = await t.app.inject({ method: 'POST', url: '/erp/v1/goods-receipts', headers: auth(admin), payload: { purchaseOrderId: poId, locationId: t.world.storeLocationA, lines: [{ poLineId: lineId, quantity: '6' }] } });
    expect(receipt.statusCode).toBe(201);
    receiptId = receipt.json().id;
    const cost = await t.app.inject({ method: 'POST', url: `/erp/v1/goods-receipts/${receiptId}/landed-costs`, headers: auth(admin), payload: { type: 'FREIGHT', amount: '600.00', allocationMethod: 'VALUE' } });
    expect(cost.statusCode).toBe(201);

    const validated = await t.app.inject({ method: 'POST', url: `/erp/v1/goods-receipts/${receiptId}/validate`, headers: auth(admin) });
    expect(validated.statusCode).toBe(200);
    expect(validated.json().lines[0].totalUnitCost).toBe('900.0000');

    const stock = (await t.app.inject({ method: 'GET', url: `/erp/v1/stock?locationId=${t.world.storeLocationA}&variantId=${t.world.variantId}`, headers: auth(admin) })).json() as {
      items: Array<{ onHand: string; avgCost: string }>;
    };
    expect(Number(stock.items[0]!.onHand)).toBe(26);
    expect(Number(stock.items[0]!.avgCost)).toBeCloseTo((20 * 600 + 6 * 900) / 26, 3);

    const after = (await t.app.inject({ method: 'GET', url: `/erp/v1/purchase-orders/${poId}`, headers: auth(admin) })).json();
    expect(after.status).toBe('PARTIALLY_RECEIVED');
    expect(after.lines[0].qtyReceived).toBe('6.000');
  });

  it('facture rapprochée de la réception, réception non refacturable', async () => {
    const invoice = await t.app.inject({
      method: 'POST',
      url: '/erp/v1/supplier-invoices',
      headers: auth(accountant),
      payload: { supplierId, number: 'F-2026-001', invoiceDate: '2026-12-01', total: '5712.00', receiptIds: [receiptId] },
    });
    expect(invoice.statusCode).toBe(201);
    invoiceId = invoice.json().id;
    expect(invoice.json().matchGap).toBe('0.00');
    expect(invoice.json().dueDate).toBe('2026-12-31');
    const twice = await t.app.inject({
      method: 'POST',
      url: '/erp/v1/supplier-invoices',
      headers: auth(accountant),
      payload: { supplierId, number: 'F-2026-002', invoiceDate: '2026-12-01', total: '10.00', receiptIds: [receiptId] },
    });
    expect(twice.statusCode).toBe(409);
    expect((await t.app.inject({ method: 'POST', url: `/erp/v1/supplier-invoices/${invoiceId}/validate`, headers: auth(accountant), payload: {} })).json().status).toBe('VALIDATED');
  });

  it('paiement : préparé par le comptable, approuvé par une autre personne ; coffre vide refusé', async () => {
    const safe = (await t.admin.query<{ id: string }>(`SELECT id FROM finance.cash_accounts WHERE company_id = $1 AND type = 'SAFE' AND branch_id = $2`, [t.world.companyId, t.world.branchA])).rows[0]!.id;
    const cash = await t.app.inject({
      method: 'POST',
      url: '/erp/v1/supplier-payments',
      headers: { ...auth(accountant), 'idempotency-key': newKey() },
      payload: { supplierId, cashAccountId: safe, method: 'CASH', allocations: [{ invoiceId, amount: '1000.00' }] },
    });
    expect(cash.statusCode).toBe(201);
    const selfDecision = await t.app.inject({ method: 'POST', url: `/erp/v1/supplier-payments/${cash.json().id}/decision`, headers: auth(accountant), payload: { approve: true, reason: 'Je valide' } });
    expect(selfDecision.json().code).toBe('SEGREGATION_OF_DUTIES');
    const empty = await t.app.inject({ method: 'POST', url: `/erp/v1/supplier-payments/${cash.json().id}/decision`, headers: auth(admin), payload: { approve: true, reason: 'Paiement acompte' } });
    expect(empty.statusCode).toBe(422);
    expect(empty.json().code).toBe('CASH_INSUFFICIENT');
    expect((await t.app.inject({ method: 'POST', url: `/erp/v1/supplier-payments/${cash.json().id}/decision`, headers: auth(admin), payload: { approve: false, reason: 'Coffre vide' } })).json().status).toBe('CANCELLED');

    const over = await t.app.inject({
      method: 'POST',
      url: '/erp/v1/supplier-payments',
      headers: { ...auth(accountant), 'idempotency-key': newKey() },
      payload: { supplierId, cashAccountId: bankId, method: 'TRANSFER', allocations: [{ invoiceId, amount: '6000.00' }] },
    });
    expect(over.json().code).toBe('PAYMENT_OVER_ALLOCATED');
    const transfer = await t.app.inject({
      method: 'POST',
      url: '/erp/v1/supplier-payments',
      headers: { ...auth(accountant), 'idempotency-key': newKey() },
      payload: { supplierId, cashAccountId: bankId, method: 'TRANSFER', reference: 'VIR-0001', allocations: [{ invoiceId, amount: '5712.00' }] },
    });
    expect(transfer.statusCode).toBe(201);
    const confirmed = await t.app.inject({ method: 'POST', url: `/erp/v1/supplier-payments/${transfer.json().id}/decision`, headers: auth(admin), payload: { approve: true, reason: 'Virement émis' } });
    expect(confirmed.json().status).toBe('CONFIRMED');

    const invoice = (await t.app.inject({ method: 'GET', url: `/erp/v1/supplier-invoices/${invoiceId}`, headers: auth(admin) })).json();
    expect(invoice.status).toBe('PAID');
    expect(invoice.remaining).toBe('0.00');
    const supplier = (await t.app.inject({ method: 'GET', url: `/erp/v1/suppliers/${supplierId}`, headers: auth(admin) })).json();
    expect(supplier.balanceDue).toBe('0.00');
    const balance = await t.admin.query<{ balance: string }>(`SELECT balance::text FROM finance.cash_account_balances WHERE cash_account_id = $1`, [bankId]);
    expect(balance.rows[0]!.balance).toBe('-5712.00');
  });
});
