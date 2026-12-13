import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { login, newKey, saleBody, setupWorld, type TestContext } from './support/fixture';

describe('Contrat HTTP : erreurs RFC 9457, guards, audiences', () => {
  let t: TestContext;
  let cashier: string;

  beforeAll(async () => {
    t = await setupWorld({ stockA: 10, terminalsA: 1, creditLimit: '0' });
    cashier = await login(t.app, 'pos', t.world.emails.cashierA);
  });

  afterAll(async () => {
    await t?.close();
  });

  it('sans jeton : 401 problem+json avec traceId', async () => {
    const response = await t.app.inject({ method: 'GET', url: '/erp/v1/customers' });
    expect(response.statusCode).toBe(401);
    expect(response.headers['content-type']).toContain('application/problem+json');
    expect(response.json()).toMatchObject({ code: 'UNAUTHENTICATED', status: 401 });
    expect(response.json().traceId).toMatch(/^[0-9a-f]{32}$/);
  });

  it('jeton de caisse sur l’ERP : audience refusée', async () => {
    const response = await t.app.inject({ method: 'GET', url: '/erp/v1/customers', headers: { authorization: `Bearer ${cashier}` } });
    expect(response.statusCode).toBe(403);
    expect(response.json().code).toBe('AUDIENCE_FORBIDDEN');
  });

  it('permission absente : 403', async () => {
    const response = await t.app.inject({
      method: 'POST',
      url: '/pos/v1/sales',
      headers: { authorization: `Bearer ${cashier}`, 'idempotency-key': newKey() },
      payload: { ...saleBody(t.world, t.world.terminalsA[0]!), lines: [{ ...saleBody(t.world, t.world.terminalsA[0]!).lines[0], discountAmount: '10.00' }], payments: [{ method: 'CASH', amount: '990.00' }] },
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ code: 'FORBIDDEN', meta: { permission: 'sales.discount' } });
  });

  it('corps invalide : 400 avec le détail par champ, champs inconnus refusés', async () => {
    const response = await t.app.inject({
      method: 'POST',
      url: '/pos/v1/sales',
      headers: { authorization: `Bearer ${cashier}`, 'idempotency-key': newKey() },
      payload: { terminalId: 'x', lines: [], payments: [], admin: true },
    });
    expect(response.statusCode).toBe(400);
    const paths = (response.json().errors as Array<{ path: string }>).map((e) => e.path);
    expect(paths).toEqual(expect.arrayContaining(['body.terminalId', 'body.lines', 'body']));
  });

  it('Idempotency-Key obligatoire (UUIDv7) sur une vente', async () => {
    const response = await t.app.inject({
      method: 'POST',
      url: '/pos/v1/sales',
      headers: { authorization: `Bearer ${cashier}`, 'idempotency-key': 'not-a-uuid-v7-key' },
      payload: saleBody(t.world, t.world.terminalsA[0]!),
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().errors[0].path).toBe('headers.idempotency-key');
  });

  it('prix affiché différent du prix serveur : PRICE_CHANGED avec le bon prix', async () => {
    const response = await t.app.inject({
      method: 'POST',
      url: '/pos/v1/sales',
      headers: { authorization: `Bearer ${cashier}`, 'idempotency-key': newKey() },
      payload: saleBody(t.world, t.world.terminalsA[0]!, { expectedUnitPrice: '900.00' }),
    });
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ code: 'PRICE_CHANGED', meta: { lines: [{ line: 1, unitPrice: '1000.00' }] } });
  });

  it('messages en arabe selon Accept-Language', async () => {
    const response = await t.app.inject({ method: 'GET', url: '/erp/v1/customers', headers: { 'accept-language': 'ar' } });
    expect(response.json().title).toBe('المصادقة مطلوبة');
  });

  it('route inconnue : 404 au même format', async () => {
    const response = await t.app.inject({ method: 'GET', url: '/erp/v1/nexiste-pas' });
    expect(response.statusCode).toBe(404);
    expect(response.json().code).toBe('NOT_FOUND');
  });

  it('chaque réponse porte x-request-id et prolonge la trace entrante', async () => {
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const response = await t.app.inject({ method: 'GET', url: '/health/live', headers: { traceparent: `00-${traceId}-00f067aa0ba902b7-01` } });
    expect(response.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    expect(String(response.headers.traceparent)).toContain(traceId);
  });

  it('les droits suivent un changement de rôle sans attendre l’expiration du jeton', async () => {
    const token = await login(t.app, 'pos', t.world.emails.cashierA);
    const me = () => t.app.inject({ method: 'GET', url: '/pos/v1/auth/me', headers: { authorization: `Bearer ${token}` } });
    expect((await me()).json().permissions).toContain('pos.sell');
    await t.admin.query(`DELETE FROM core.user_role_assignments WHERE user_id = $1`, [t.world.users.cashierA]);
    expect((await me()).json().permissions).not.toContain('pos.sell');
  });
});
