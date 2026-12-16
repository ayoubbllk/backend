import type { Payroll } from '@erp/contracts';
import { AppError, Decimal, Money } from '@erp/kernel';
import { describe, expect, it } from 'vitest';
import { advanceInstallment, computePayslip, incomeTaxOf, type PayInput } from './payroll-engine';

// Valeurs FICTIVES, choisies pour des calculs lisibles : elles ne sont pas un barème réel.
const params: Payroll.RuleSetParams = {
  workingDaysPerMonth: '20',
  hoursPerMonth: '160',
  overtimeRates: { WEEKDAY: '0.50' },
  contributions: [
    { code: 'SS_SAL', name: 'Sécurité sociale salarié', payer: 'EMPLOYEE', rate: '0.10' },
    { code: 'SS_PAT', name: 'Sécurité sociale employeur', payer: 'EMPLOYER', rate: '0.20', ceiling: '100000' },
  ],
  incomeTax: { brackets: [{ from: '0', rate: '0' }, { from: '10000', rate: '0.20' }, { from: '50000', rate: '0.30' }] },
};

const input = (over: Partial<PayInput> = {}): PayInput => ({
  baseSalary: Money.of('40000'),
  workedDays: 22,
  periodDays: 22,
  unpaidDays: new Decimal(0),
  overtime: [],
  items: [],
  advance: Money.zero(),
  ...over,
});

const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    return error instanceof AppError ? `${error.code} ${error.message}` : 'OTHER';
  }
  return 'NONE';
};

describe('computePayslip', () => {
  it('mois complet : base, cotisations, impôt progressif, coût employeur', () => {
    const r = computePayslip(params, input());
    expect(r.gross.toString()).toBe('40000.00');
    expect(r.employeeContrib.toString()).toBe('4000.00');
    expect(r.taxableBase.toString()).toBe('36000.00');
    // (36000 - 10000) × 20 %
    expect(r.incomeTax.toString()).toBe('5200.00');
    expect(r.netPay.toString()).toBe('30800.00');
    expect(r.employerCost.toString()).toBe('48000.00');
    expect(r.lines.map((l) => l.code)).toEqual(['BASE', 'SS_SAL', 'SS_PAT', 'IRG']);
  });

  it('prorata d’entrée, absences, heures supplémentaires et prime imposable', () => {
    const r = computePayslip(
      params,
      input({
        workedDays: 11,
        unpaidDays: new Decimal(1),
        overtime: [{ kind: 'WEEKDAY', hours: new Decimal(4) }],
        items: [{ code: 'PRIME_PANIER', name: 'Prime de panier', type: 'EARNING', isTaxable: false, isContributable: false, amount: '1500', rate: null }],
      }),
    );
    const amount = (c: string) => r.lines.find((l) => l.code === c)!.amount.toString();
    expect(amount('BASE')).toBe('20000.00');
    expect(amount('ABS')).toBe('-2000.00');
    // 40000 / 160 × 4 h × 1,5
    expect(amount('HS')).toBe('1500.00');
    expect(r.gross.toString()).toBe('21000.00');
    // la prime non cotisable sort de l'assiette : 19500 × 10 %
    expect(r.employeeContrib.toString()).toBe('1950.00');
    expect(r.warnings.join(' ')).toContain('Mois incomplet');
  });

  it('assiette plafonnée, retenue fixe et avance bornée au net', () => {
    const r = computePayslip(
      params,
      input({
        baseSalary: Money.of('150000'),
        items: [{ code: 'MUTUELLE', name: 'Mutuelle', type: 'DEDUCTION', isTaxable: false, isContributable: false, amount: '1000', rate: null }],
        advance: Money.of('500000'),
      }),
    );
    expect(r.lines.find((l) => l.code === 'SS_PAT')!.amount.toString()).toBe('20000.00');
    expect(r.netPay.toString()).toBe('0.00');
    expect(r.warnings[0]).toContain('Retenue d’avance limitée');
  });

  it('refuse une majoration absente des règles : aucun taux par défaut', () => {
    expect(code(() => computePayslip(params, input({ overtime: [{ kind: 'NIGHT', hours: new Decimal(2) }] })))).toContain('majoration');
  });

  it('refuse un net négatif', () => {
    const items = [{ code: 'PRET', name: 'Prêt', type: 'DEDUCTION' as const, isTaxable: false, isContributable: false, amount: '90000', rate: null }];
    expect(code(() => computePayslip(params, input({ items })))).toContain('Net à payer négatif');
  });
});

describe('incomeTaxOf', () => {
  it('arrondi de l’assiette, exonération et abattement borné', () => {
    const rules = { ...params.incomeTax, roundBaseDownTo: '10', exemptUpTo: '20000', abatement: { rate: '0.40', min: '1000', max: '1500' } };
    expect(incomeTaxOf(rules, Money.of('19999.99')).amount.toString()).toBe('0.00');
    const r = incomeTaxOf(rules, Money.of('30005'));
    expect(r.base.toString()).toBe('30000.00');
    // 4000 - min(max(1600, 1000), 1500)
    expect(r.amount.toString()).toBe('2500.00');
    expect(incomeTaxOf(rules, Money.of('60000')).amount.toString()).toBe('9500.00');
  });
});

describe('advanceInstallment', () => {
  const plan = [
    { month: '2027-01', amount: '7500.00' },
    { month: '2027-02', amount: '7500.00' },
  ];
  it('échéance du mois, rien avant, le reste après l’échéancier', () => {
    expect(advanceInstallment(plan, Money.of('15000'), '2026-12').toString()).toBe('0.00');
    expect(advanceInstallment(plan, Money.of('15000'), '2027-01').toString()).toBe('7500.00');
    expect(advanceInstallment(plan, Money.of('4000'), '2027-02').toString()).toBe('4000.00');
    expect(advanceInstallment(plan, Money.of('7500'), '2027-04').toString()).toBe('7500.00');
  });
});
