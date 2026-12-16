import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { login, PASSWORD, setupWorld, type TestContext } from './support/fixture';

/**
 * Lot A — organisation et accès : sites créés par les fonctions de la base,
 * garde-fous contre l'élévation de droits, révocation, journal d'audit.
 */
describe('Organisation et administration des accès', () => {
  let t: TestContext;
  let admin: string;
  let manager: string;
  const auth = (token: string) => ({ authorization: `Bearer ${token}` });

  beforeAll(async () => {
    t = await setupWorld({ stockA: 0, terminalsA: 1, creditLimit: '0' });
    admin = await login(t.app, 'erp', t.world.emails.admin);
    manager = await login(t.app, 'erp', t.world.emails.manager);
  });

  afterAll(async () => {
    await t?.close();
  });

  it('crée une agence puis un magasin avec ses emplacements de stock', async () => {
    const branch = await t.app.inject({ method: 'POST', url: '/erp/v1/branches', headers: auth(admin), payload: { code: 'BC', name: 'Agence C', wilayaCode: 9 } });
    expect(branch.statusCode).toBe(201);
    const branchId = branch.json().id as string;

    const site = await t.app.inject({ method: 'POST', url: '/erp/v1/sites', headers: auth(admin), payload: { kind: 'STORE', branchId, code: 'MAG-C1', name: 'Magasin C1' } });
    expect(site.statusCode).toBe(201);

    const sites = await t.app.inject({ method: 'GET', url: '/erp/v1/sites', headers: auth(admin) });
    const created = (sites.json() as Array<{ id: string; code: string; locationId: string | null }>).find((s) => s.code === 'MAG-C1');
    expect(created?.locationId).toBeTruthy();

    const duplicate = await t.app.inject({ method: 'POST', url: '/erp/v1/branches', headers: auth(admin), payload: { code: 'BC', name: 'Doublon', wilayaCode: 9 } });
    expect(duplicate.statusCode).toBe(409);
  });

  it('crée un compte avec son rôle et son périmètre, puis le verrouille', async () => {
    const roles = (await t.app.inject({ method: 'GET', url: '/erp/v1/roles', headers: auth(admin) })).json() as Array<{ id: string; code: string }>;
    const cashierRole = roles.find((r) => r.code === 'CASHIER')!;
    const email = `nouveau-${Date.now()}@test.local`;
    const created = await t.app.inject({
      method: 'POST',
      url: '/erp/v1/users',
      headers: auth(admin),
      payload: { email, password: PASSWORD, roleId: cashierRole.id, storeId: t.world.storeA },
    });
    expect(created.statusCode).toBe(201);
    const userId = created.json().id as string;

    const detail = (await t.app.inject({ method: 'GET', url: `/erp/v1/users/${userId}`, headers: auth(admin) })).json();
    expect(detail.assignments).toHaveLength(1);
    expect(detail.assignments[0]).toMatchObject({ roleCode: 'CASHIER', storeId: t.world.storeA, branchId: t.world.branchA, active: true });

    const token = await login(t.app, 'erp', email).catch(() => null);
    expect(token).not.toBeNull();

    const locked = await t.app.inject({ method: 'PATCH', url: `/erp/v1/users/${userId}`, headers: auth(admin), payload: { status: 'LOCKED' } });
    expect(locked.statusCode).toBe(204);
    const relogin = await t.app.inject({ method: 'POST', url: '/erp/v1/auth/login', payload: { identifier: email, password: PASSWORD } });
    expect(relogin.statusCode).toBe(401);
  });

  it('refuse l’auto-modification et l’attribution d’un rôle plus puissant que soi', async () => {
    const self = await t.app.inject({ method: 'PATCH', url: `/erp/v1/users/${t.world.users.admin}`, headers: auth(admin), payload: { status: 'DISABLED' } });
    expect(self.statusCode).toBe(422);
    expect(self.json().code).toBe('SEGREGATION_OF_DUTIES');

    // Le responsable de magasin n'a pas users.manage : refus dès la route.
    const roles = (await t.app.inject({ method: 'GET', url: '/erp/v1/roles', headers: auth(admin) })).json() as Array<{ id: string; code: string }>;
    const superAdmin = roles.find((r) => r.code === 'SUPER_ADMIN')!;
    const escalate = await t.app.inject({
      method: 'POST',
      url: `/erp/v1/users/${t.world.users.cashierA}/assignments`,
      headers: auth(manager),
      payload: { roleId: superAdmin.id },
    });
    expect(escalate.statusCode).toBe(403);
  });

  it('un rôle système est en lecture seule ; un rôle copié se modifie, dans la limite de ses propres droits', async () => {
    const roles = (await t.app.inject({ method: 'GET', url: '/erp/v1/roles', headers: auth(admin) })).json() as Array<{ id: string; code: string; isSystem: boolean }>;
    const storeManager = roles.find((r) => r.code === 'STORE_MANAGER')!;
    const system = await t.app.inject({
      method: 'PUT',
      url: `/erp/v1/roles/${storeManager.id}/permissions`,
      headers: auth(admin),
      payload: { permissionCodes: ['sales.read'], reason: 'Essai' },
    });
    expect(system.statusCode).toBe(422);

    const copy = await t.app.inject({ method: 'POST', url: '/erp/v1/roles', headers: auth(admin), payload: { code: 'CHEF_RAYON', name: 'Chef de rayon', copyFromRoleId: storeManager.id } });
    expect(copy.statusCode).toBe(201);
    const roleId = copy.json().id as string;
    const updated = await t.app.inject({
      method: 'PUT',
      url: `/erp/v1/roles/${roleId}/permissions`,
      headers: auth(admin),
      payload: { permissionCodes: ['sales.read', 'stock.read'], reason: 'Rôle restreint à la consultation' },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json().permissionCodes).toEqual(['sales.read', 'stock.read']);
  });

  it('chaque changement est au journal d’audit, avec son motif', async () => {
    const logs = await t.app.inject({ method: 'GET', url: '/erp/v1/audit/logs?entityType=core.role_permissions&limit=20', headers: auth(admin) });
    expect(logs.statusCode).toBe(200);
    const items = logs.json().items as Array<{ reason: string | null; action: string }>;
    expect(items.some((i) => i.reason === 'Rôle restreint à la consultation')).toBe(true);

    const forbidden = await t.app.inject({ method: 'GET', url: '/erp/v1/audit/logs', headers: auth(manager) });
    expect(forbidden.statusCode).toBe(403);
  });
});
