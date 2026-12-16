import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { login, PASSWORD, setupWorld, type TestContext } from './support/fixture';

/**
 * Lot H — RH sur le pool hr_user : embauche (numéros chiffrés, lecture sensible
 * tracée), contrats sans chevauchement, congés (solde, approbation par une autre
 * personne), présences corrigées, heures supplémentaires, avance (approbation puis
 * versement), sortie des effectifs, création d'un distributeur.
 */
describe('Ressources humaines', () => {
  let t: TestContext;
  let admin: string;
  let director: string;
  let hrManager: string;
  let direction: string;
  let employeeId: string;
  let secondId: string;
  let leaveTypeId: string;
  const auth = (token: string) => ({ authorization: `Bearer ${token}` });
  const suffix = Date.now().toString(36).toUpperCase();
  const year = new Date().getUTCFullYear();
  const today = new Date().toISOString().slice(0, 10);
  const nextYear = `${year + 1}`;
  const month = today.slice(0, 7);

  beforeAll(async () => {
    t = await setupWorld({ stockA: 0, terminalsA: 0, creditLimit: '0' });
    admin = await login(t.app, 'erp', t.world.emails.admin);
    const roles = (await t.app.inject({ method: 'GET', url: '/erp/v1/roles', headers: auth(admin) })).json() as Array<{ id: string; code: string }>;
    const user = async (code: string, prefix: string) => {
      const email = `${prefix}-${suffix}@test.local`.toLowerCase();
      const r = await t.app.inject({ method: 'POST', url: '/erp/v1/users', headers: auth(admin), payload: { email, password: PASSWORD, roleId: roles.find((x) => x.code === code)!.id, branchId: t.world.branchA } });
      expect(r.statusCode).toBe(201);
      return login(t.app, 'erp', email);
    };
    director = await user('BRANCH_MANAGER', 'dir-h');
    hrManager = await user('HR_MANAGER', 'rh-h');
    direction = await user('DIRECTION', 'dg-h');
  });

  afterAll(async () => {
    await t?.close();
  });

  it('embauche : matricule, numéros chiffrés, lecture sensible tracée, contrats sans chevauchement', async () => {
    const created = await t.app.inject({
      method: 'POST',
      url: '/erp/v1/hr/employees',
      headers: auth(admin),
      payload: {
        firstName: 'Samir',
        lastName: 'Benali',
        lastNameAr: 'بن علي',
        hireDate: '2025-03-01',
        nationalId: '109990123456789012',
        socialSecurityNo: '85012345678',
        userId: t.world.users.cashierB,
        assignment: { branchId: t.world.branchA, position: 'Vendeur' },
        contract: { type: 'CDI', baseSalary: '45000.00' },
      },
    });
    expect(created.statusCode).toBe(201);
    const e = created.json();
    employeeId = e.id;
    expect(e.matricule).toMatch(/^E\d{5}$/);
    expect([e.hasNationalId, e.hasSocialSecurity, e.branchName, e.position]).toEqual([true, true, expect.any(String), 'Vendeur']);
    const raw = await t.admin.query<{ nid: Buffer }>(`SELECT national_id_enc AS nid FROM hr.employees WHERE id = $1`, [employeeId]);
    expect(raw.rows[0]!.nid.toString('utf8')).not.toContain('109990123456789012');

    const sensitive = await t.app.inject({ method: 'GET', url: `/erp/v1/hr/employees/${employeeId}/sensitive`, headers: auth(admin) });
    expect(sensitive.json()).toEqual({ nationalId: '109990123456789012', socialSecurityNo: '85012345678' });
    const traced = await t.admin.query(`SELECT 1 FROM audit.audit_logs WHERE entity_id = $1 AND action = 'READ_SENSITIVE'`, [employeeId]);
    expect(traced.rowCount).toBe(1);
    expect((await t.app.inject({ method: 'GET', url: `/erp/v1/hr/employees/${employeeId}/sensitive`, headers: auth(director) })).statusCode).toBe(403);
    expect((await t.app.inject({ method: 'GET', url: '/erp/v1/hr/employees', headers: auth(director) })).statusCode).toBe(403);
    const priv = await t.admin.query<{ ok: boolean }>(`SELECT has_table_privilege('api_user', 'hr.employees', 'SELECT') AS ok`);
    expect(priv.rows[0]!.ok).toBe(false);

    const contractId = e.contracts[0].id;
    const activated = await t.app.inject({ method: 'POST', url: `/erp/v1/hr/employees/${employeeId}/contracts/${contractId}/activate`, headers: auth(admin), payload: { reason: 'Contrat signé' } });
    expect(activated.json().contractType).toBe('CDI');
    const overlap = await t.app.inject({
      method: 'POST',
      url: `/erp/v1/hr/employees/${employeeId}/contracts`,
      headers: auth(admin),
      payload: { type: 'CDD', startDate: '2026-01-01', endDate: '2026-06-30', position: 'Vendeur', baseSalary: '40000.00' },
    });
    expect(overlap.statusCode).toBe(422);
    expect(overlap.json().detail).toMatch(/Chevauchement/);

    const second = await t.app.inject({
      method: 'POST',
      url: '/erp/v1/hr/employees',
      headers: auth(hrManager),
      payload: { firstName: 'Nadia', lastName: 'Kaci', hireDate: '2025-06-01', assignment: { branchId: t.world.branchA, position: 'Magasinière' }, contract: { type: 'CDD', endDate: `${nextYear}-05-31`, baseSalary: '38000.00' } },
    });
    expect(second.statusCode).toBe(201);
    secondId = second.json().id;
    const list = (await t.app.inject({ method: 'GET', url: '/erp/v1/hr/employees?q=kaci', headers: auth(hrManager) })).json();
    expect(list.items.map((x: { id: string }) => x.id)).toEqual([secondId]);
  });

  it('congés : solde, approbation par une autre personne, chevauchement et dépassement refusés', async () => {
    const types = await t.app.inject({ method: 'POST', url: '/erp/v1/hr/leave-types', headers: auth(admin), payload: { code: `CA_${suffix.slice(-4).replace(/\d/g, 'X')}`, name: 'Congé annuel', isPaid: true } });
    expect(types.statusCode).toBe(201);
    leaveTypeId = (types.json() as Array<{ id: string; name: string }>).find((x) => x.name === 'Congé annuel')!.id;
    const bal = await t.app.inject({ method: 'PUT', url: `/erp/v1/hr/employees/${employeeId}/leave-balances`, headers: auth(admin), payload: { leaveTypeId, year: year + 1, entitled: '30', reason: 'Droits annuels' } });
    expect(bal.statusCode).toBe(200);

    // Du premier lundi de février de l'année suivante, sur 12 jours : 9 jours ouvrés (repos vendredi et samedi).
    const from = firstMonday(year + 1, 1);
    const leave = await t.app.inject({ method: 'POST', url: '/erp/v1/hr/leave-requests', headers: auth(admin), payload: { employeeId, leaveTypeId, from, to: plusDays(from, 11) } });
    expect(leave.statusCode).toBe(201);
    expect([leave.json().status, leave.json().days]).toEqual(['SUBMITTED', '9.0']);
    const self = await t.app.inject({ method: 'POST', url: `/erp/v1/hr/leave-requests/${leave.json().id}/approve`, headers: auth(admin), payload: {} });
    expect(self.json().code).toBe('SEGREGATION_OF_DUTIES');
    const approved = await t.app.inject({ method: 'POST', url: `/erp/v1/hr/leave-requests/${leave.json().id}/approve`, headers: auth(director), payload: {} });
    expect(approved.json().status).toBe('APPROVED');
    expect(approved.json().remainingBefore).toBe('21.0');

    const overlap = await t.app.inject({ method: 'POST', url: '/erp/v1/hr/leave-requests', headers: auth(admin), payload: { employeeId, leaveTypeId, from: plusDays(from, 3), to: plusDays(from, 5) } });
    expect(overlap.json().detail).toMatch(/Chevauchement/);
    const tooLong = await t.app.inject({ method: 'POST', url: '/erp/v1/hr/leave-requests', headers: auth(admin), payload: { employeeId, leaveTypeId, from: plusDays(from, 60), to: plusDays(from, 100) } });
    const refused = await t.app.inject({ method: 'POST', url: `/erp/v1/hr/leave-requests/${tooLong.json().id}/approve`, headers: auth(director), payload: {} });
    expect(refused.statusCode).toBe(422);
    expect(refused.json().detail).toMatch(/Solde insuffisant/);
    const cancelled = await t.app.inject({ method: 'POST', url: `/erp/v1/hr/leave-requests/${leave.json().id}/cancel`, headers: auth(admin), payload: { reason: 'Report du congé' } });
    expect(cancelled.json().remainingBefore).toBe('30.0');
  });

  it('présences corrigées et heures supplémentaires validées par une autre personne', async () => {
    const first = await t.app.inject({
      method: 'PUT',
      url: '/erp/v1/hr/attendance',
      headers: auth(admin),
      payload: { date: today, branchId: t.world.branchA, rows: [{ employeeId, status: 'PRESENT', checkIn: '08:00', checkOut: '17:00' }, { employeeId: secondId, status: 'ABSENT' }] },
    });
        expect(first.statusCode).toBe(200);
    const fixed = await t.app.inject({ method: 'PUT', url: '/erp/v1/hr/attendance', headers: auth(hrManager), payload: { date: today, branchId: t.world.branchA, rows: [{ employeeId, status: 'LATE', checkIn: '08:40', checkOut: '17:00' }] } });
    const row = (fixed.json() as Array<{ employeeId: string; status: string; checkIn: string; corrected: boolean }>).find((r) => r.employeeId === employeeId)!;
    expect([row.status, row.checkIn, row.corrected]).toEqual(['LATE', '08:40', true]);
    const future = await t.app.inject({ method: 'PUT', url: '/erp/v1/hr/attendance', headers: auth(admin), payload: { date: `${nextYear}-01-05`, branchId: t.world.branchA, rows: [{ employeeId, status: 'PRESENT' }] } });
    expect(future.statusCode).toBe(422);

    const ot = await t.app.inject({ method: 'POST', url: '/erp/v1/hr/overtime', headers: auth(admin), payload: { employeeId, workDate: today, hours: '2.5', rateType: 'WEEKDAY' } });
    expect(ot.statusCode).toBe(201);
    const otId = (ot.json() as Array<{ id: string }>)[0]!.id;
    expect((await t.app.inject({ method: 'POST', url: `/erp/v1/hr/overtime/${otId}/decision`, headers: auth(admin), payload: { decision: 'APPROVE', reason: 'Inventaire' } })).json().code).toBe('SEGREGATION_OF_DUTIES');
    const ok = await t.app.inject({ method: 'POST', url: `/erp/v1/hr/overtime/${otId}/decision`, headers: auth(hrManager), payload: { decision: 'APPROVE', reason: 'Inventaire du soir' } });
    expect((ok.json() as Array<{ approvedByName: string | null }>)[0]!.approvedByName).not.toBeNull();
    const detail = (await t.app.inject({ method: 'GET', url: `/erp/v1/hr/employees/${employeeId}`, headers: auth(hrManager) })).json();
    expect([detail.month.late, detail.month.overtimeHours]).toEqual([1, '2.50']);
    expect((await t.app.inject({ method: 'GET', url: `/erp/v1/hr/overtime?month=${month}&status=APPROVED`, headers: auth(admin) })).json()).toHaveLength(1);
  });

  it('avance : échéancier, approbation par la direction, versement, sortie refusée tant qu’elle n’est pas soldée', async () => {
    const created = await t.app.inject({ method: 'POST', url: '/erp/v1/hr/advances', headers: auth(hrManager), payload: { employeeId, amount: '30000.00', installments: 4, firstMonth: `${nextYear}-01`, reason: 'Frais médicaux' } });
    expect(created.statusCode).toBe(201);
    const advance = created.json();
    expect(advance.plan).toEqual([
      { month: `${nextYear}-01`, amount: '7500.00' },
      { month: `${nextYear}-02`, amount: '7500.00' },
      { month: `${nextYear}-03`, amount: '7500.00' },
      { month: `${nextYear}-04`, amount: '7500.00' },
    ]);
    expect((await t.app.inject({ method: 'POST', url: `/erp/v1/hr/advances/${advance.id}/decision`, headers: auth(hrManager), payload: { decision: 'APPROVE', reason: 'OK' } })).statusCode).toBe(403);
    const approved = await t.app.inject({ method: 'POST', url: `/erp/v1/hr/advances/${advance.id}/decision`, headers: auth(direction), payload: { decision: 'APPROVE', reason: 'Accordée' } });
    expect(approved.json().status).toBe('APPROVED');

    const bank = (
      await t.app.inject({ method: 'POST', url: '/erp/v1/treasury/accounts', headers: auth(admin), payload: { type: 'BANK', name: 'CPA RH', branchId: t.world.branchA, bankName: 'CPA', accountRefMasked: '****9001' } })
    ).json().id;
    await t.app.inject({ method: 'POST', url: `/erp/v1/treasury/accounts/${bank}/opening`, headers: auth(admin), payload: { amount: '100000.00', reason: 'Reprise' } });
    const key = randomUUID();
    const pay = () =>
      t.app.inject({ method: 'POST', url: `/erp/v1/hr/advances/${advance.id}/payment`, headers: { ...auth(admin), 'idempotency-key': key }, payload: { cashAccountId: bank, method: 'TRANSFER' } });
    const paid = await pay();
    expect(paid.statusCode).toBe(200);
    expect(paid.json().status).toBe('PAID');
    expect(paid.json().paymentNumber).toMatch(/^PAY-SAL-/);
    expect((await pay()).json().paymentNumber).toBe(paid.json().paymentNumber);
    const balance = await t.admin.query<{ b: string }>(`SELECT balance::text AS b FROM finance.cash_account_balances WHERE cash_account_id = $1`, [bank]);
    expect(balance.rows[0]!.b).toBe('70000.00');

    const exit = await t.app.inject({ method: 'POST', url: `/erp/v1/hr/employees/${employeeId}/status`, headers: auth(admin), payload: { status: 'EXITED', exitDate: today, reason: 'Démission' } });
    expect(exit.statusCode).toBe(422);
  });

  it('distributeur créé depuis le dossier, sortie des effectifs d’un autre salarié', async () => {
    const noUser = await t.app.inject({ method: 'POST', url: `/erp/v1/hr/employees/${secondId}/distributor`, headers: auth(admin), payload: { branchId: t.world.branchA } });
        expect(noUser.statusCode).toBe(422);
    const made = await t.app.inject({ method: 'POST', url: `/erp/v1/hr/employees/${employeeId}/distributor`, headers: auth(admin), payload: { branchId: t.world.branchA, maxCreditPerSale: '5000.00' } });
    expect(made.statusCode).toBe(201);
    expect(made.json().isDistributor).toBe(true);
    expect(made.json().distributor.walletBalance).toBe('0.00');
    const distributors = (await t.app.inject({ method: 'GET', url: '/erp/v1/distributors', headers: auth(admin) })).json() as Array<{ name: string }>;
    expect(distributors.map((d) => d.name)).toContain('Samir Benali');

    const exited = await t.app.inject({ method: 'POST', url: `/erp/v1/hr/employees/${secondId}/status`, headers: auth(hrManager), payload: { status: 'EXITED', exitDate: today, reason: 'Fin de période d’essai' } });
    expect(exited.statusCode).toBe(200);
    const e = exited.json();
    expect([e.status, e.exitDate, e.contracts[0].status]).toEqual(['EXITED', today, 'TERMINATED']);
    expect(e.assignments[0].to).toBe(today);
    const summary = (await t.app.inject({ method: 'GET', url: '/erp/v1/hr/summary', headers: auth(hrManager) })).json();
    expect(summary.active).toBe(1);
  });
});

function firstMonday(y: number, monthIndex: number): string {
  const d = new Date(Date.UTC(y, monthIndex, 1));
  while (d.getUTCDay() !== 1) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

function plusDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
