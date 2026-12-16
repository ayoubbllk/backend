import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { login, newKey, setupWorld, type TestContext } from './support/fixture';

/**
 * Lot F — finance : comptes (création, solde d'ouverture unique, clôture à solde nul),
 * registre avec contrepartie des transferts, dépenses (déclaration, approbation par
 * une autre personne, paiement avec contrôle du solde), journal des paiements ;
 * dérogation de prix sur une commande back-office.
 */
describe('Finance', () => {
  let t: TestContext;
  let admin: string;
  let manager: string;
  let bankId: string;
  let safeId: string;
  let categoryId: string;
  const auth = (token: string) => ({ authorization: `Bearer ${token}` });

  beforeAll(async () => {
    t = await setupWorld({ stockA: 20, terminalsA: 1, creditLimit: '50000' });
    admin = await login(t.app, 'erp', t.world.emails.admin);
    manager = await login(t.app, 'erp', t.world.emails.manager);
    safeId = (await t.admin.query<{ id: string }>(`SELECT id FROM finance.cash_accounts WHERE company_id = $1 AND type = 'SAFE' AND branch_id = $2`, [t.world.companyId, t.world.branchA])).rows[0]!.id;
  });

  afterAll(async () => {
    await t?.close();
  });

  it('crée une banque, pose son solde d’ouverture une seule fois, refuse un second coffre', async () => {
    const bank = await t.app.inject({
      method: 'POST',
      url: '/erp/v1/treasury/accounts',
      headers: auth(admin),
      payload: { type: 'BANK', name: 'BNA Alger', branchId: t.world.branchA, bankName: 'BNA', accountRefMasked: '****4512' },
    });
    expect(bank.statusCode).toBe(201);
    bankId = bank.json().id;
    const opening = await t.app.inject({ method: 'POST', url: `/erp/v1/treasury/accounts/${bankId}/opening`, headers: auth(admin), payload: { amount: '50000.00', reason: 'Relevé bancaire au 1er décembre' } });
    expect(opening.json().balance).toBe('50000.00');
    const again = await t.app.inject({ method: 'POST', url: `/erp/v1/treasury/accounts/${bankId}/opening`, headers: auth(admin), payload: { amount: '1.00', reason: 'Deuxième essai' } });
    expect(again.statusCode).toBe(422);
    const safe = await t.app.inject({ method: 'POST', url: '/erp/v1/treasury/accounts', headers: auth(admin), payload: { type: 'SAFE', name: 'Second coffre', branchId: t.world.branchA } });
    expect(safe.statusCode).toBe(409);
  });

  it('dépense : déclarée par le responsable du magasin, approuvée par une autre personne, payée après approvisionnement du coffre', async () => {
    const cats = await t.app.inject({ method: 'POST', url: '/erp/v1/expense-categories', headers: auth(admin), payload: { code: 'CARBURANT', name: 'Carburant' } });
    categoryId = (cats.json() as Array<{ id: string; code: string }>).find((c) => c.code === 'CARBURANT')!.id;
    const declared = await t.app.inject({
      method: 'POST',
      url: '/erp/v1/expenses',
      headers: auth(manager),
      payload: { categoryId, cashAccountId: safeId, amount: '300.00', expenseDate: new Date().toISOString().slice(0, 10), description: 'Plein du camion de livraison' },
    });
    expect(declared.statusCode).toBe(201);
    const expenseId = declared.json().id;
    expect(declared.json().status).toBe('SUBMITTED');
    expect((await t.app.inject({ method: 'POST', url: `/erp/v1/expenses/${expenseId}/decision`, headers: auth(manager), payload: { approve: true, reason: 'Moi-même' } })).statusCode).toBe(403);
    expect((await t.app.inject({ method: 'POST', url: `/erp/v1/expenses/${expenseId}/decision`, headers: auth(admin), payload: { approve: true, reason: 'Ticket vérifié' } })).json().status).toBe('APPROVED');

    const empty = await t.app.inject({ method: 'POST', url: `/erp/v1/expenses/${expenseId}/payment`, headers: auth(admin) });
    expect(empty.json().code).toBe('CASH_INSUFFICIENT');
    const transfer = await t.app.inject({
      method: 'POST',
      url: '/erp/v1/cash-transfers',
      headers: { ...auth(admin), 'idempotency-key': newKey() },
      payload: { fromAccountId: bankId, toAccountId: safeId, amount: '1000.00', reason: 'Approvisionnement du coffre' },
    });
    expect(transfer.statusCode).toBe(201);
    const paid = await t.app.inject({ method: 'POST', url: `/erp/v1/expenses/${expenseId}/payment`, headers: auth(admin) });
    expect(paid.json().status).toBe('PAID');

    const ledger = (await t.app.inject({ method: 'GET', url: `/erp/v1/treasury/accounts/${safeId}/ledger`, headers: auth(admin) })).json();
    expect(ledger.account.balance).toBe('700.00');
    expect(ledger.items.map((e: { sourceType: string }) => e.sourceType)).toEqual(['EXPENSE', 'TRANSFER']);
    expect(ledger.items[0].label).toContain('Carburant');
    expect(ledger.items[1].counterpartAccount).toBe('BNA Alger');

    const summary = (await t.app.inject({ method: 'GET', url: '/erp/v1/expenses/summary', headers: auth(admin) })).json();
    expect(summary.paidThisMonth).toBe('300.00');
    const mine = (await t.app.inject({ method: 'GET', url: '/erp/v1/my-expenses', headers: auth(manager) })).json();
    expect(mine.items).toHaveLength(1);
  });

  it('refuse l’auto-approbation d’une dépense et la clôture d’un compte non soldé', async () => {
    const declared = (
      await t.app.inject({
        method: 'POST',
        url: '/erp/v1/expenses',
        headers: auth(admin),
        payload: { categoryId, cashAccountId: bankId, amount: '100.00', expenseDate: new Date().toISOString().slice(0, 10), description: 'Frais bancaires' },
      })
    ).json();
    const self = await t.app.inject({ method: 'POST', url: `/erp/v1/expenses/${declared.id}/decision`, headers: auth(admin), payload: { approve: true, reason: 'Moi-même' } });
    expect(self.json().code).toBe('SEGREGATION_OF_DUTIES');
    const close = await t.app.inject({ method: 'PATCH', url: `/erp/v1/treasury/accounts/${bankId}`, headers: auth(admin), payload: { status: 'CLOSED', reason: 'Fermeture du compte' } });
    expect(close.statusCode).toBe(422);
    const journal = (await t.app.inject({ method: 'GET', url: '/erp/v1/payments', headers: auth(admin) })).json();
    expect(journal.totals).toEqual({ confirmedIn: '0.00', confirmedOut: '0.00' });
  });

  it('dérogation de prix : demandée sur la ligne, bloque la confirmation, appliquée une fois accordée', async () => {
    const order = (
      await t.app.inject({
        method: 'POST',
        url: '/erp/v1/orders',
        headers: auth(manager),
        payload: { customerId: t.world.customerId, branchId: t.world.branchA, fulfillLocationId: t.world.storeLocationA, lines: [{ variantId: t.world.variantId, productUnitId: t.world.productUnitId, quantity: '10' }] },
      })
    ).json();
    const lineId = order.lines[0].id;
    const higher = await t.app.inject({ method: 'POST', url: `/erp/v1/orders/${order.id}/lines/${lineId}/price-override`, headers: auth(manager), payload: { requestedPrice: '1200.00', reason: 'Erreur' } });
    expect(higher.statusCode).toBe(422);
    const requested = await t.app.inject({ method: 'POST', url: `/erp/v1/orders/${order.id}/lines/${lineId}/price-override`, headers: auth(manager), payload: { requestedPrice: '900.00', reason: 'Gros volume, concurrence' } });
    expect(requested.statusCode).toBe(201);
    const blocked = await t.app.inject({ method: 'POST', url: `/erp/v1/orders/${order.id}/confirm`, headers: auth(manager), payload: {} });
    expect(blocked.json().code).toBe('APPROVAL_REQUIRED');
    const frozen = await t.app.inject({
      method: 'PATCH',
      url: `/erp/v1/orders/${order.id}`,
      headers: { ...auth(manager), 'if-match': `"${requested.json().version}"` },
      payload: { lines: [{ variantId: t.world.variantId, productUnitId: t.world.productUnitId, quantity: '2' }] },
    });
    expect(frozen.statusCode).toBe(422);

    const pending = (await t.app.inject({ method: 'GET', url: '/erp/v1/price-overrides?status=PENDING', headers: auth(admin) })).json() as Array<{ id: string; orderNumber: string }>;
    const mine = pending.find((p) => p.orderNumber === order.number)!;
    const selfDecision = await t.app.inject({ method: 'POST', url: `/erp/v1/price-overrides/${mine.id}/decision`, headers: auth(manager), payload: { approve: true, reason: 'Moi-même' } });
    expect(selfDecision.statusCode).toBe(403);
    expect((await t.app.inject({ method: 'POST', url: `/erp/v1/price-overrides/${mine.id}/decision`, headers: auth(admin), payload: { approve: true, reason: 'Accordé pour ce volume' } })).statusCode).toBe(204);
    const confirmed = await t.app.inject({ method: 'POST', url: `/erp/v1/orders/${order.id}/confirm`, headers: auth(manager), payload: {} });
    expect(confirmed.statusCode).toBe(200);
    expect(confirmed.json().lines[0].unitPrice).toBe('900.00');
    expect(confirmed.json().totals.grandTotal).toBe('9000.00');
  });
});
