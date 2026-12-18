import { randomUUID } from 'node:crypto';
import { NotificationDispatcher } from '@erp/modules/notification';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createNotificationWorkerContext } from '../../apps/worker/src/testing';
import { login, PASSWORD, setupWorld, type TestContext } from './support/fixture';

/**
 * Lot L — CRM et notifications : prospect affecté (notification in-app), interaction,
 * conversion en client (reprise de la fiche du même téléphone), réclamation suivie jusqu'à
 * la clôture, consentements historisés, gabarits FR/AR, consommateur d'événements idempotent.
 */
describe('CRM et notifications', () => {
  let t: TestContext;
  let admin: string;
  let rep: string;
  let rep2: string;
  let rep2Id: string;
  const auth = (token: string) => ({ authorization: `Bearer ${token}` });
  const suffix = Date.now().toString(36).toUpperCase();
  const digits = String(Date.now()).slice(-7);
  const inbox = async (token: string) => (await t.app.inject({ method: 'GET', url: '/erp/v1/notifications', headers: auth(token) })).json() as { items: Array<{ id: string; type: string; title: string; body: string; link: string | null }> };

  beforeAll(async () => {
    t = await setupWorld({ stockA: 0, terminalsA: 0, creditLimit: '0' });
    admin = await login(t.app, 'erp', t.world.emails.admin);
    const roles = (await t.app.inject({ method: 'GET', url: '/erp/v1/roles', headers: auth(admin) })).json() as Array<{ id: string; code: string }>;
    const user = async (prefix: string) => {
      const email = `${prefix}-${suffix}@test.local`.toLowerCase();
      const r = await t.app.inject({ method: 'POST', url: '/erp/v1/users', headers: auth(admin), payload: { email, password: PASSWORD, roleId: roles.find((x) => x.code === 'SALES_REP')!.id, branchId: t.world.branchA } });
      expect(r.statusCode).toBe(201);
      return { token: await login(t.app, 'erp', email), id: (r.json() as { id: string }).id };
    };
    rep = (await user('crm-a')).token;
    const second = await user('crm-b');
    rep2 = second.token;
    rep2Id = second.id;
  });

  afterAll(async () => {
    await t?.close();
  });

  it('prospects : affectation notifiée, interaction, perte motivée, conversion avec reprise de la fiche du même téléphone', async () => {
    const assignees = (await t.app.inject({ method: 'GET', url: '/erp/v1/crm/assignees', headers: auth(rep) })).json() as Array<{ id: string }>;
    expect(assignees.map((a) => a.id)).toContain(rep2Id);
    expect((await t.app.inject({ method: 'POST', url: '/erp/v1/crm/leads', headers: auth(rep), payload: { name: 'X', source: 'PHONE', ownerUserId: t.world.users.cashierA } })).statusCode).toBe(400);
    const notAllowed = await t.app.inject({ method: 'POST', url: '/erp/v1/crm/leads', headers: auth(rep), payload: { name: 'Quincaillerie Baba', source: 'PHONE', ownerUserId: t.world.users.cashierA } });
    expect(notAllowed.json().detail).toMatch(/crm.manage/);

    const lead = await t.app.inject({
      method: 'POST',
      url: '/erp/v1/crm/leads',
      headers: auth(rep),
      payload: { name: 'Quincaillerie Baba', phone: `+213661${digits}`, source: 'VISIT', ownerUserId: rep2Id, note: 'Intéressé par le tarif pro' },
    });
    expect(lead.statusCode).toBe(201);
    const leadId = lead.json().id;
    const notified = await inbox(rep2);
    expect(notified.items[0]).toMatchObject({ type: 'crm.lead.assigned', title: 'Prospect à suivre', body: 'Le prospect Quincaillerie Baba vous est confié.' });
    expect((await t.app.inject({ method: 'GET', url: '/erp/v1/notifications/unread-count', headers: auth(rep2) })).json()).toEqual({ unread: 1 });
    expect((await t.app.inject({ method: 'POST', url: '/erp/v1/crm/leads', headers: auth(rep), payload: { name: 'Doublon', phone: `+213661${digits}`, source: 'WEB' } })).statusCode).toBe(409);

    await t.app.inject({ method: 'POST', url: '/erp/v1/crm/interactions', headers: auth(rep2), payload: { leadId, channel: 'PHONE', type: 'CALL', notes: 'Rappel : devis à envoyer' } });
    expect((await t.app.inject({ method: 'GET', url: `/erp/v1/crm/leads/${leadId}`, headers: auth(rep) })).json().status).toBe('CONTACTED');
    expect((await t.app.inject({ method: 'PATCH', url: `/erp/v1/crm/leads/${leadId}`, headers: auth(rep), payload: { status: 'LOST' } })).statusCode).toBe(400);
    const converted = await t.app.inject({ method: 'POST', url: `/erp/v1/crm/leads/${leadId}/convert`, headers: auth(rep2), payload: { type: 'BUSINESS' } });
    expect([converted.json().status, converted.json().convertedCustomerName]).toEqual(['CONVERTED', 'Quincaillerie Baba']);
    const relation = (await t.app.inject({ method: 'GET', url: `/erp/v1/crm/customers/${converted.json().convertedCustomerId}`, headers: auth(rep) })).json();
    expect(relation.interactions.map((i: { type: string }) => i.type)).toEqual(['CALL', 'NOTE']);

    const known = (await t.admin.query<{ id: string }>(`INSERT INTO sales.customers (company_id, code, display_name, phone) VALUES ($1, $2, 'Karim Particulier', $3) RETURNING id`, [t.world.companyId, `CRM-${suffix}`, `+213662${digits}`])).rows[0]!.id;
    const second = (await t.app.inject({ method: 'POST', url: '/erp/v1/crm/leads', headers: auth(rep), payload: { name: 'Karim', phone: `+213662${digits}`, source: 'WEB' } })).json();
    const reused = await t.app.inject({ method: 'POST', url: `/erp/v1/crm/leads/${second.id}/convert`, headers: auth(rep), payload: { type: 'INDIVIDUAL' } });
    expect(reused.json().convertedCustomerId).toBe(known);
  });

  it('réclamation : affectation notifiée, circuit contrôlé, historique motivé, synthèse', async () => {
    const created = await t.app.inject({ method: 'POST', url: '/erp/v1/crm/complaints', headers: auth(rep), payload: { customerId: t.world.customerId, subject: 'Livraison incomplète : 2 sacs manquants', assignedTo: rep2Id } });
    expect(created.statusCode).toBe(201);
    const id = created.json().id;
    const notified = await inbox(rep2);
    expect(notified.items[0]).toMatchObject({ type: 'crm.complaint.assigned', link: `/crm/reclamations/${id}` });
    expect(notified.items[0]!.body).toMatch(/Client à crédit.*2 sacs manquants/);
    const status = (s: string, reason = 'Traitement de la réclamation') => t.app.inject({ method: 'POST', url: `/erp/v1/crm/complaints/${id}/status`, headers: auth(rep2), payload: { status: s, reason } });
    expect((await status('RESOLVED')).statusCode).toBe(409);
    await status('IN_PROGRESS', 'Vérification avec le dépôt');
    const resolved = (await status('RESOLVED', 'Sacs livrés le lendemain')).json();
    expect(resolved.resolvedAt).not.toBeNull();
    const closed = (await status('CLOSED', 'Client satisfait')).json();
    expect(closed.history.map((h: { event: string }) => h.event)).toEqual(['OPEN', 'ASSIGNED', 'IN_PROGRESS', 'RESOLVED', 'CLOSED']);
    expect((await status('IN_PROGRESS')).statusCode).toBe(409);
    const summary = (await t.app.inject({ method: 'GET', url: '/erp/v1/crm/summary', headers: auth(rep2) })).json();
    expect(summary).toMatchObject({ openComplaints: 0, myComplaints: 0, convertedThisMonth: 2 });
  });

  it('consentements historisés ; boîte de réception lue', async () => {
    const set = (channel: string, granted: boolean) =>
      t.app.inject({ method: 'PUT', url: `/erp/v1/crm/customers/${t.world.customerId}/consents`, headers: auth(rep), payload: { channel, granted, reason: 'Demande du client au téléphone' } });
    expect((await set('SMS', true)).statusCode).toBe(200);
    expect((await set('SMS', true)).statusCode).toBe(409);
    const revoked = (await set('SMS', false)).json() as Array<{ channel: string; active: boolean; history: unknown[] }>;
    expect(revoked.find((c) => c.channel === 'SMS')).toMatchObject({ active: false, history: [expect.objectContaining({ revokedAt: expect.any(String) })] });
    const relation = (await t.app.inject({ method: 'GET', url: `/erp/v1/crm/customers/${t.world.customerId}`, headers: auth(rep) })).json();
    expect(relation.interactions.filter((i: { notes: string }) => i.notes.startsWith('Consentement SMS'))).toHaveLength(2);
    expect(relation.complaints).toHaveLength(1);

    const first = (await inbox(rep2)).items[0]!;
    expect((await t.app.inject({ method: 'POST', url: `/erp/v1/notifications/${first.id}/read`, headers: auth(rep2) })).json()).toEqual({ unread: 1 });
    expect((await t.app.inject({ method: 'POST', url: `/erp/v1/notifications/${first.id}/read`, headers: auth(rep) })).statusCode).toBe(404);
    expect((await t.app.inject({ method: 'POST', url: '/erp/v1/notifications/read-all', headers: auth(rep2) })).json()).toEqual({ unread: 0 });
  });

  it('gabarits : variables conservées, aperçu, nouvelle langue ; événement notifié une seule fois', async () => {
    const templates = (await t.app.inject({ method: 'GET', url: '/erp/v1/notification-templates', headers: auth(admin) })).json() as Array<{ id: string; code: string; channel: string; locale: string; variables: string[] }>;
    expect((await t.app.inject({ method: 'GET', url: '/erp/v1/notification-templates', headers: auth(rep) })).statusCode).toBe(403);
    const confirmed = templates.find((x) => x.code === 'order.confirmed' && x.channel === 'IN_APP' && x.locale === 'fr')!;
    expect(confirmed.variables).toEqual(['number']);
    const lost = await t.app.inject({ method: 'PUT', url: `/erp/v1/notification-templates/${confirmed.id}`, headers: auth(admin), payload: { subject: 'Commande confirmée', body: 'Votre commande est confirmée.' } });
    expect(lost.json().detail).toMatch(/\{\{number\}\}/);
    const preview = (await t.app.inject({ method: 'POST', url: '/erp/v1/notification-templates/preview', headers: auth(admin), payload: { subject: null, body: 'Commande {{number}} pour {{name}}', data: { number: 'CMD-1' } } })).json();
    expect(preview).toEqual({ subject: null, body: 'Commande CMD-1 pour ', missing: ['name'] });
    const exists = await t.app.inject({ method: 'POST', url: '/erp/v1/notification-templates', headers: auth(admin), payload: { code: 'order.confirmed', channel: 'IN_APP', locale: 'fr', subject: null, body: 'x {{number}}' } });
    expect(exists.statusCode).toBe(409);
    const unknown = await t.app.inject({ method: 'POST', url: '/erp/v1/notification-templates', headers: auth(admin), payload: { code: 'order.unknown', channel: 'IN_APP', locale: 'en', subject: null, body: 'Order {{number}}' } });
    expect(unknown.statusCode).toBe(422);

    // Événement « commande en ligne confirmée » : le client est prévenu une seule fois (rejeu idempotent).
    const client = await t.admin.query<{ id: string }>(`INSERT INTO core.users (phone, password_hash, status, locale) VALUES ($1, 'x', 'ACTIVE', 'ar') RETURNING id`, [`+213663${digits}`]);
    await t.admin.query(`INSERT INTO sales.customer_users (customer_id, user_id, role) VALUES ($1, $2, 'OWNER')`, [t.world.customerId, client.rows[0]!.id]);
    const worker = await createNotificationWorkerContext();
    const dispatcher = worker.get(NotificationDispatcher);
    const event = {
      id: randomUUID(),
      type: 'ecommerce.order.confirmed' as const,
      version: 1,
      occurredAt: new Date().toISOString(),
      companyId: t.world.companyId,
      branchId: t.world.branchA,
      actor: 'test',
      traceparent: null,
      data: { orderId: randomUUID(), customerId: t.world.customerId, number: `CMD-WEB-${suffix}` },
    };
    expect(await dispatcher.handle(event)).toBe('applied');
    expect(await dispatcher.handle(event)).toBe('duplicate');
    await worker.close();
    const sent = await t.admin.query<{ title: string; body: string; channels: string[] }>(
      `SELECT n.title, n.body, array_agg(d.channel || ':' || d.status ORDER BY d.channel) AS channels
       FROM notification.notifications n JOIN notification.notification_deliveries d ON d.notification_id = n.id
       WHERE n.user_id = $1 GROUP BY n.id, n.title, n.body`,
      [client.rows[0]!.id],
    );
    expect(sent.rows).toEqual([{ title: 'تم تأكيد الطلب', body: `تم تأكيد طلبك رقم CMD-WEB-${suffix}.`, channels: ['IN_APP:SENT', 'PUSH:QUEUED'] }]);
  });
});
