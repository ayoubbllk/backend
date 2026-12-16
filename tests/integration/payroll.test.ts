import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { login, PASSWORD, setupWorld, type TestContext } from './support/fixture';

/**
 * Lot I — paie : jeu de règles versionné et approuvé par une autre personne (aucun taux
 * dans le code : les valeurs ci-dessous sont FICTIVES), éléments de salaire, lot calculé
 * (prorata, absences, heures supplémentaires, cotisations, impôt, avance), approbation,
 * clôture (bulletins figés, avance remboursée) et versement idempotent.
 */
describe('Paie', () => {
  let t: TestContext;
  let admin: string;
  let payroll: string;
  let direction: string;
  let accountant: string;
  let hrManager: string;
  let employeeId: string;
  let otherId: string;
  let advanceId: string;
  let runId: string;
  const auth = (token: string) => ({ authorization: `Bearer ${token}` });
  const suffix = Date.now().toString(36).toUpperCase();
  const today = new Date().toISOString().slice(0, 10);
  const period = today.slice(0, 7);
  const [y, m] = period.split('-').map(Number) as [number, number];
  const nextMonth = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 7);
  // Premier jour ouvré du mois (repos vendredi et samedi), au plus tard aujourd'hui.
  const workday = (() => {
    for (let d = 1; d <= 28; d++) {
      const date = `${period}-${String(d).padStart(2, '0')}`;
      const dow = new Date(`${date}T00:00:00Z`).getUTCDay();
      if (dow !== 5 && dow !== 6) return date;
    }
    return `${period}-01`;
  })();

  const params = {
    workingDaysPerMonth: '20',
    hoursPerMonth: '160',
    overtimeRates: { WEEKDAY: '0.50' },
    contributions: [
      { code: 'SS_SAL', name: 'Sécurité sociale salarié', payer: 'EMPLOYEE', rate: '0.10' },
      { code: 'SS_PAT', name: 'Sécurité sociale employeur', payer: 'EMPLOYER', rate: '0.20' },
    ],
    incomeTax: { brackets: [{ from: '0', rate: '0' }, { from: '10000', rate: '0.20' }, { from: '50000', rate: '0.30' }] },
  };

  const hire = async (lastName: string, branchId: string, baseSalary: string) => {
    const r = await t.app.inject({
      method: 'POST',
      url: '/erp/v1/hr/employees',
      headers: auth(admin),
      payload: { firstName: 'Test', lastName, hireDate: '2025-01-01', assignment: { branchId, position: 'Vendeur' }, contract: { type: 'CDI', baseSalary } },
    });
    expect(r.statusCode).toBe(201);
    const e = r.json();
    await t.app.inject({ method: 'POST', url: `/erp/v1/hr/employees/${e.id}/contracts/${e.contracts[0].id}/activate`, headers: auth(admin), payload: { reason: 'Contrat signé' } });
    return e.id as string;
  };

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
    payroll = await user('PAYROLL_MANAGER', 'paie-i');
    direction = await user('DIRECTION', 'dg-i');
    accountant = await user('ACCOUNTANT', 'compta-i');
    hrManager = await user('HR_MANAGER', 'rh-i');
    employeeId = await hire(`Paie${suffix}`, t.world.branchA, '40000.00');
    otherId = await hire(`Autre${suffix}`, t.world.branchB, '30000.00');
  });

  afterAll(async () => {
    await t?.close();
  });

  it('règles : aucune par défaut, approbation par une autre personne, versions datées', async () => {
    const none = await t.app.inject({ method: 'POST', url: '/erp/v1/payroll/runs', headers: auth(payroll), payload: { period, branchId: t.world.branchA } });
    expect([none.statusCode, none.json().code]).toEqual([422, 'CONFIG_MISSING']);
    const invalid = await t.app.inject({ method: 'POST', url: '/erp/v1/payroll/rule-sets', headers: auth(admin), payload: { code: 'PAIE', effectiveFrom: '2025-01-01', params: { ...params, incomeTax: { brackets: [{ from: '100', rate: '0.1' }] } } } });
    expect(invalid.statusCode).toBe(400);

    const created = await t.app.inject({ method: 'POST', url: '/erp/v1/payroll/rule-sets', headers: auth(admin), payload: { code: 'PAIE', effectiveFrom: '2025-01-01', params } });
    expect(created.statusCode).toBe(201);
    const v1 = created.json();
    expect([v1.version, v1.status]).toEqual([1, 'DRAFT']);
    expect((await t.app.inject({ method: 'POST', url: `/erp/v1/payroll/rule-sets/${v1.id}/approve`, headers: auth(admin), payload: { reason: 'Validé' } })).json().code).toBe('SEGREGATION_OF_DUTIES');
    expect((await t.app.inject({ method: 'POST', url: `/erp/v1/payroll/rule-sets/${v1.id}/approve`, headers: auth(payroll), payload: { reason: 'Validé' } })).statusCode).toBe(403);
    const approved = await t.app.inject({ method: 'POST', url: `/erp/v1/payroll/rule-sets/${v1.id}/approve`, headers: auth(direction), payload: { reason: 'Barème validé par le cabinet comptable' } });
    expect(approved.json().status).toBe('APPROVED');
    expect((await t.app.inject({ method: 'PATCH', url: `/erp/v1/payroll/rule-sets/${v1.id}`, headers: auth(payroll), payload: { params } })).statusCode).toBe(422);

    const early = await t.app.inject({ method: 'POST', url: '/erp/v1/payroll/rule-sets', headers: auth(payroll), payload: { code: 'PAIE', effectiveFrom: '2025-01-01', params } });
    expect(early.json().detail).toMatch(/date d’effet postérieure/);
    const v2 = await t.app.inject({ method: 'POST', url: '/erp/v1/payroll/rule-sets', headers: auth(payroll), payload: { code: 'PAIE', effectiveFrom: `${nextMonth}-01`, params: { ...params, workingDaysPerMonth: '22' } } });
    expect(v2.json().version).toBe(2);
    const sets = (await t.app.inject({ method: 'GET', url: '/erp/v1/payroll/rule-sets', headers: auth(payroll) })).json() as Array<{ version: number; effectiveTo: string | null }>;
    expect(sets.find((s) => s.version === 1)!.effectiveTo).toBe(new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10));
    const components = (await t.app.inject({ method: 'GET', url: '/erp/v1/payroll/components', headers: auth(payroll) })).json() as Array<{ code: string; system: boolean }>;
    expect(components.filter((c) => c.system).map((c) => c.code).sort()).toEqual(['ABS', 'AVANCE', 'BASE', 'HS', 'IRG', 'SS_PAT', 'SS_SAL']);
    expect((await t.app.inject({ method: 'GET', url: '/erp/v1/payroll/runs', headers: auth(hrManager) })).statusCode).toBe(403);
  });

  it('lot calculé : prorata, absence, heures, prime, cotisations, impôt et avance', async () => {
    const prime = await t.app.inject({ method: 'POST', url: '/erp/v1/payroll/components', headers: auth(payroll), payload: { code: 'PANIER', name: 'Prime de panier', type: 'EARNING', isTaxable: false, isContributable: false, calcMethod: 'FIXED' } });
    const primeId = (prime.json() as Array<{ id: string; code: string }>).find((c) => c.code === 'PANIER')!.id;
    expect((await t.app.inject({ method: 'POST', url: '/erp/v1/payroll/components', headers: auth(payroll), payload: { code: 'IRG', name: 'Impôt bis', type: 'DEDUCTION', isTaxable: false, isContributable: false, calcMethod: 'FIXED' } })).statusCode).toBe(422);
    const item = await t.app.inject({ method: 'POST', url: `/erp/v1/payroll/employees/${employeeId}/items`, headers: auth(payroll), payload: { componentId: primeId, amount: '1500.00', from: '2025-01-01' } });
    expect(item.statusCode).toBe(201);
    expect(item.json().items).toHaveLength(1);
    const overlap = await t.app.inject({ method: 'POST', url: `/erp/v1/payroll/employees/${employeeId}/items`, headers: auth(payroll), payload: { componentId: primeId, amount: '900.00', from: workday } });
    expect(overlap.json().detail).toMatch(/Chevauchement/);

    // Une absence injustifiée, 4 h supplémentaires validées, une avance versée de 6 000 en deux retenues.
    await t.admin.query(`INSERT INTO hr.attendance_records (employee_id, work_date, status) VALUES ($1, $2, 'ABSENT')`, [employeeId, workday]);
    await t.admin.query(`INSERT INTO hr.overtime_records (employee_id, work_date, hours, rate_type, approved_by) VALUES ($1, $2, 4, 'WEEKDAY', $3)`, [employeeId, workday, t.world.users.admin]);
    const plan = JSON.stringify([{ month: period, amount: '3000.00' }, { month: nextMonth, amount: '3000.00' }]);
    advanceId = (await t.admin.query<{ id: string }>(`INSERT INTO hr.employee_advances (employee_id, amount, granted_at, plan, remaining, status) VALUES ($1, 6000, $2, $3, 6000, 'PAID') RETURNING id`, [employeeId, workday, plan])).rows[0]!.id;

    const created = await t.app.inject({ method: 'POST', url: '/erp/v1/payroll/runs', headers: auth(payroll), payload: { period, branchId: t.world.branchA } });
    expect(created.statusCode).toBe(201);
    runId = created.json().id;
    expect([created.json().status, created.json().ruleSet.version]).toEqual(['DRAFT', 1]);
    expect((await t.app.inject({ method: 'POST', url: '/erp/v1/payroll/runs', headers: auth(payroll), payload: { period, branchId: t.world.branchA } })).statusCode).toBe(409);

    const calc = await t.app.inject({ method: 'POST', url: `/erp/v1/payroll/runs/${runId}/calculate`, headers: auth(payroll) });
    expect(calc.statusCode).toBe(200);
    const run = calc.json();
    expect([run.status, run.headcount]).toEqual(['CALCULATED', 1]);
    const slip = run.payslips[0];
    // Brut 40 000 − 2 000 (1 jour) + 1 500 (4 h × 250 × 1,5) + 1 500 (panier) = 41 000.
    // Cotisable 39 500 → 3 950 ; imposable 41 000 − 1 500 − 3 950 = 35 550 → (35 550 − 10 000) × 20 % = 5 110.
    expect([slip.gross, slip.employeeContrib, slip.incomeTax, slip.advance, slip.netPay, slip.employerCost]).toEqual(['41000.00', '3950.00', '5110.00', '3000.00', '28940.00', '48900.00']);

    const detail = (await t.app.inject({ method: 'GET', url: `/erp/v1/payroll/payslips/${slip.id}`, headers: auth(payroll) })).json();
    expect(detail.lines.map((l: { code: string; amount: string }) => `${l.code} ${l.amount}`)).toEqual([
      'BASE 40000.00',
      'ABS -2000.00',
      'HS 1500.00',
      'PANIER 1500.00',
      'SS_SAL 3950.00',
      'SS_PAT 7900.00',
      'IRG 5110.00',
      'AVANCE 3000.00',
    ]);
    expect(detail.inputs.unpaidDays).toBe('1');
    const lines = await t.admin.query(`SELECT 1 FROM hr.payslip_lines WHERE payslip_id = $1`, [slip.id]);
    expect(lines.rowCount).toBe(8);
  });

  it('règle manquante, séparation des tâches, renvoi motivé, clôture figée', async () => {
    // Heures de nuit sans majoration dans les règles : calcul refusé, rien n'est inventé.
    await t.admin.query(`INSERT INTO hr.overtime_records (employee_id, work_date, hours, rate_type, approved_by) VALUES ($1, $2, 2, 'NIGHT', $3)`, [otherId, workday, t.world.users.admin]);
    const runB = (await t.app.inject({ method: 'POST', url: '/erp/v1/payroll/runs', headers: auth(admin), payload: { period, branchId: t.world.branchB } })).json().id;
    const failed = await t.app.inject({ method: 'POST', url: `/erp/v1/payroll/runs/${runB}/calculate`, headers: auth(admin) });
    expect(failed.statusCode).toBe(422);
    expect(failed.json().detail).toMatch(/majoration des heures supplémentaires \(nuit\)/);
    await t.admin.query(`DELETE FROM hr.overtime_records WHERE employee_id = $1`, [otherId]);
    expect((await t.app.inject({ method: 'POST', url: `/erp/v1/payroll/runs/${runB}/calculate`, headers: auth(admin) })).json().headcount).toBe(1);
    await t.app.inject({ method: 'POST', url: `/erp/v1/payroll/runs/${runB}/submit`, headers: auth(admin), payload: {} });
    expect((await t.app.inject({ method: 'POST', url: `/erp/v1/payroll/runs/${runB}/approve`, headers: auth(admin), payload: {} })).json().code).toBe('SEGREGATION_OF_DUTIES');

    expect((await t.app.inject({ method: 'POST', url: `/erp/v1/payroll/runs/${runId}/approve`, headers: auth(direction), payload: {} })).statusCode).toBe(409);
    expect((await t.app.inject({ method: 'POST', url: `/erp/v1/payroll/runs/${runId}/submit`, headers: auth(payroll), payload: {} })).json().status).toBe('UNDER_REVIEW');
    expect((await t.app.inject({ method: 'POST', url: `/erp/v1/payroll/runs/${runId}/approve`, headers: auth(payroll), payload: {} })).statusCode).toBe(403);
    expect((await t.app.inject({ method: 'POST', url: `/erp/v1/payroll/runs/${runId}/return`, headers: auth(direction), payload: {} })).statusCode).toBe(400);
    const back = await t.app.inject({ method: 'POST', url: `/erp/v1/payroll/runs/${runId}/return`, headers: auth(direction), payload: { reason: 'Vérifier les heures' } });
    expect(back.json().status).toBe('CALCULATED');
    await t.app.inject({ method: 'POST', url: `/erp/v1/payroll/runs/${runId}/calculate`, headers: auth(payroll) });
    await t.app.inject({ method: 'POST', url: `/erp/v1/payroll/runs/${runId}/submit`, headers: auth(payroll), payload: {} });
    expect((await t.app.inject({ method: 'POST', url: `/erp/v1/payroll/runs/${runId}/approve`, headers: auth(direction), payload: {} })).json().status).toBe('APPROVED');
    const closed = await t.app.inject({ method: 'POST', url: `/erp/v1/payroll/runs/${runId}/close`, headers: auth(direction), payload: {} });
    expect(closed.json().status).toBe('CLOSED');
    expect(closed.json().payslips[0].status).toBe('FINAL');
    expect(closed.json().history.map((h: { action: string }) => h.action)).toEqual(['CREATED', 'CALCULATED', 'UNDER_REVIEW', 'CALCULATED', 'RECALCULATED', 'UNDER_REVIEW', 'APPROVED', 'CLOSED']);

    const advance = await t.admin.query<{ remaining: string; status: string }>(`SELECT remaining::text, status FROM hr.employee_advances WHERE id = $1`, [advanceId]);
    expect(advance.rows[0]).toEqual({ remaining: '3000.00', status: 'REPAYING' });
    await expect(t.admin.query(`UPDATE hr.payslips SET net_pay = net_pay + 1 WHERE run_id = $1`, [runId])).rejects.toThrow(/figé/);
    expect((await t.app.inject({ method: 'POST', url: `/erp/v1/payroll/runs/${runId}/calculate`, headers: auth(payroll) })).statusCode).toBe(409);
  });

  it('versement idempotent : un paiement par bulletin, affecté au bulletin', async () => {
    const bank = (
      await t.app.inject({ method: 'POST', url: '/erp/v1/treasury/accounts', headers: auth(admin), payload: { type: 'BANK', name: 'CPA Paie', branchId: t.world.branchA, bankName: 'CPA', accountRefMasked: '****7001' } })
    ).json().id;
    await t.app.inject({ method: 'POST', url: `/erp/v1/treasury/accounts/${bank}/opening`, headers: auth(admin), payload: { amount: '100000.00', reason: 'Reprise' } });
    expect((await t.app.inject({ method: 'POST', url: `/erp/v1/payroll/runs/${runId}/payment`, headers: { ...auth(payroll), 'idempotency-key': randomUUID() }, payload: { cashAccountId: bank, method: 'TRANSFER' } })).statusCode).toBe(403);
    const key = randomUUID();
    const pay = () => t.app.inject({ method: 'POST', url: `/erp/v1/payroll/runs/${runId}/payment`, headers: { ...auth(accountant), 'idempotency-key': key }, payload: { cashAccountId: bank, method: 'TRANSFER' } });
    const paid = await pay();
    expect(paid.statusCode).toBe(200);
    expect(paid.json().status).toBe('PAID');
    expect(paid.json().payslips[0].paymentNumber).toMatch(/^PAY-SAL-/);
    expect((await pay()).json().payslips[0].paymentNumber).toBe(paid.json().payslips[0].paymentNumber);
    const balance = await t.admin.query<{ b: string }>(`SELECT balance::text AS b FROM finance.cash_account_balances WHERE cash_account_id = $1`, [bank]);
    expect(balance.rows[0]!.b).toBe('71060.00');
    const alloc = await t.admin.query(`SELECT 1 FROM finance.payment_allocations WHERE payslip_id = $1`, [paid.json().payslips[0].id]);
    expect(alloc.rowCount).toBe(1);
    const runs = (await t.app.inject({ method: 'GET', url: `/erp/v1/payroll/runs?year=${y}`, headers: auth(accountant) })).json();
    expect(runs.items.map((r: { status: string }) => r.status)).toEqual(['PAID']);
  });
});
