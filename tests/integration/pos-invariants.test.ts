import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { login, newKey, saleBody, setupWorld, type TestContext } from './support/fixture';

/**
 * Invariants du dossier d'architecture (§Tests et qualité), vérifiés sur la vraie
 * base, à travers l'API complète (guards, transaction, RLS, fonctions SQL).
 */
describe('Caisse : invariants sous concurrence', () => {
  let t: TestContext;
  let cashier: string;

  beforeAll(async () => {
    t = await setupWorld({ stockA: 1, terminalsA: 5, creditLimit: '1500.00' });
    cashier = await login(t.app, 'pos', t.world.emails.cashierA);
  });

  afterAll(async () => {
    await t?.close();
  });

  const sell = (body: unknown, key = newKey(), token = cashier) =>
    t.app.inject({
      method: 'POST',
      url: '/pos/v1/sales',
      headers: { authorization: `Bearer ${token}`, 'idempotency-key': key },
      payload: body as Record<string, unknown>,
    });

  it('100 ventes simultanées du dernier article : 1 acceptée, 99 refusées, stock jamais négatif', async () => {
    const responses = await Promise.all(
      Array.from({ length: 100 }, (_, i) => sell(saleBody(t.world, t.world.terminalsA[i % t.world.terminalsA.length]!))),
    );
    const accepted = responses.filter((r) => r.statusCode === 201);
    const refused = responses.filter((r) => r.statusCode === 422 && r.json().code === 'STOCK_INSUFFICIENT');
    expect(accepted).toHaveLength(1);
    expect(refused).toHaveLength(99);

    const stock = await t.admin.query(
      `SELECT on_hand, reserved, inventory.ledger_balance(location_id, variant_id) AS ledger
       FROM inventory.stock_balances WHERE location_id = $1 AND variant_id = $2`,
      [t.world.storeLocationA, t.world.variantId],
    );
    expect(stock.rows[0]).toEqual({ on_hand: '0.000', reserved: '0.000', ledger: '0.000' });
    const orders = await t.admin.query(`SELECT count(*)::int AS n FROM sales.orders WHERE company_id = $1`, [t.world.companyId]);
    expect(orders.rows[0].n).toBe(1);
  });

  it('une vente rejouée 3 fois : une seule vente, un seul mouvement, une seule écriture de caisse', async () => {
    await t.admin.query(
      `SELECT inventory.move_stock($1, $2, NULL, core.virtual_location($1, 'SUPPLIER'), $3, 5, 'RECEIPT', 'OPENING', $1, $4, 600)`,
      [t.world.companyId, t.world.variantId, t.world.storeLocationA, t.world.users.admin],
    );
    const key = newKey();
    const body = saleBody(t.world, t.world.terminalsA[0]!, { quantity: '2' });
    const [first, second, third] = await Promise.all([sell(body, key), sell(body, key), sell(body, key)]);
    expect([first!.statusCode, second!.statusCode, third!.statusCode]).toEqual([201, 201, 201]);
    expect(second!.json()).toEqual(first!.json());
    expect(third!.json()).toEqual(first!.json());

    const counts = await t.admin.query(
      `SELECT (SELECT count(*)::int FROM sales.orders WHERE id = $1) AS orders,
              (SELECT count(*)::int FROM inventory.stock_movements WHERE source_id = $1) AS movements,
              (SELECT count(*)::int FROM finance.cash_ledger_entries e JOIN finance.payment_allocations a ON a.payment_id = e.payment_id
                WHERE a.order_id = $1) AS cash_entries`,
      [key],
    );
    expect(counts.rows[0]).toEqual({ orders: 1, movements: 1, cash_entries: 1 });

    const reused = await sell({ ...body, lines: [{ ...body.lines[0], quantity: '1' }], payments: [{ method: 'CASH', amount: '1000.00' }] }, key);
    expect(reused.statusCode).toBe(409);
    expect(reused.json().code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('deux ventes à crédit simultanées d’un même client ne dépassent jamais le plafond', async () => {
    const responses = await Promise.all([
      sell(saleBody(t.world, t.world.terminalsA[1]!, { customerId: t.world.customerId, paid: false })),
      sell(saleBody(t.world, t.world.terminalsA[2]!, { customerId: t.world.customerId, paid: false })),
    ]);
    const statuses = responses.map((r) => r.statusCode).sort();
    expect(statuses).toEqual([201, 422]);
    expect(responses.find((r) => r.statusCode === 422)!.json().code).toBe('CREDIT_LIMIT_EXCEEDED');
    const balance = await t.admin.query(`SELECT balance FROM sales.customer_balances WHERE customer_id = $1`, [t.world.customerId]);
    expect(balance.rows[0].balance).toBe('1000.00');
  });

  it('numérotation continue, sans trou ni doublon, malgré les ventes refusées', async () => {
    const numbers = await t.admin.query<{ number: string }>(
      `SELECT number FROM sales.orders WHERE company_id = $1 AND store_id = $2 ORDER BY number`,
      [t.world.companyId, t.world.storeA],
    );
    const sequence = numbers.rows.map((r) => Number(r.number.split('/')[1]));
    expect(sequence).toEqual(sequence.map((_, i) => i + 1));
  });

  it('pour chaque compte et chaque client : solde projeté = somme du journal', async () => {
    const drifts = await t.admin.query(`SELECT * FROM core.projection_drifts()`);
    expect(drifts.rows).toEqual([]);
    const allocations = await t.admin.query(
      `SELECT o.id FROM sales.orders o
       JOIN finance.payment_allocations a ON a.order_id = o.id
       WHERE o.company_id = $1 GROUP BY o.id, o.grand_total HAVING sum(a.amount) > o.grand_total`,
      [t.world.companyId],
    );
    expect(allocations.rows).toEqual([]);
  });

  it('un caissier d’une autre agence ne voit pas le poste (404, sans révéler son existence)', async () => {
    const other = await login(t.app, 'pos', t.world.emails.cashierB);
    const response = await sell(saleBody(t.world, t.world.terminalsA[0]!), newKey(), other);
    expect(response.statusCode).toBe(404);
    expect(response.json().code).toBe('NOT_FOUND');
  });
});
