import type { Payroll } from '@erp/contracts';
import { AppError, Decimal, Money } from '@erp/kernel';

/**
 * Moteur de paie : fonction pure, sans aucun taux. Tout paramètre réglementaire
 * (jours et heures de référence, majorations, cotisations, barème de l'impôt) vient
 * du jeu de règles ; un paramètre absent arrête le calcul avec un message clair.
 */

export type ComponentType = 'EARNING' | 'DEDUCTION' | 'EMPLOYER_CHARGE';
export type OvertimeKind = 'WEEKDAY' | 'REST_DAY' | 'HOLIDAY' | 'NIGHT';

export interface PayItem {
  code: string;
  name: string;
  type: ComponentType;
  isTaxable: boolean;
  isContributable: boolean;
  amount: string | null;
  rate: string | null;
}

export interface PayInput {
  /** Salaire de base mensuel du contrat. */
  baseSalary: Money;
  /** Jours ouvrés couverts par le contrat dans le mois / jours ouvrés du mois. */
  workedDays: number;
  periodDays: number;
  /** Absences injustifiées et congés non payés (jours ouvrés). */
  unpaidDays: Decimal;
  overtime: Array<{ kind: OvertimeKind; hours: Decimal }>;
  items: PayItem[];
  /** Retenue d'avance prévue ce mois-ci (bornée au net disponible). */
  advance: Money;
}

export interface PayLine {
  code: string;
  name: string;
  type: ComponentType;
  isTaxable: boolean;
  isContributable: boolean;
  base: Money | null;
  rate: Decimal | null;
  amount: Money;
}

export interface PayResult {
  lines: PayLine[];
  gross: Money;
  contributableBase: Money;
  taxableBase: Money;
  employeeContrib: Money;
  incomeTax: Money;
  otherDeductions: Money;
  advance: Money;
  netPay: Money;
  employerCost: Money;
  warnings: string[];
}

const KIND_LABEL: Record<OvertimeKind, string> = { WEEKDAY: 'jour ouvré', REST_DAY: 'jour de repos', HOLIDAY: 'jour férié', NIGHT: 'nuit' };
const zero = Money.zero();

function missing(what: string): never {
  throw new AppError('BUSINESS_RULE_VIOLATED', `Règles de paie incomplètes : ${what}`);
}

export function computePayslip(params: Payroll.RuleSetParams, input: PayInput): PayResult {
  const lines: PayLine[] = [];
  const warnings: string[] = [];
  const earning = (code: string, name: string, amount: Money, base: Money | null = null, rate: Decimal | null = null, taxable = true, contributable = true) =>
    lines.push({ code, name, type: 'EARNING', isTaxable: taxable, isContributable: contributable, base, rate, amount: amount.round() });

  // Salaire de base, au prorata des jours ouvrés couverts par le contrat.
  const prorated = input.workedDays >= input.periodDays || input.periodDays === 0 ? input.baseSalary : input.baseSalary.mul(input.workedDays).div(input.periodDays);
  earning('BASE', 'Salaire de base', prorated.round(), input.baseSalary, input.periodDays ? new Decimal(input.workedDays).div(input.periodDays).toDecimalPlaces(4) : null);

  // Absences non rémunérées : valeur d'un jour = base / jours de référence, bornée au salaire du mois.
  if (input.unpaidDays.greaterThan(0)) {
    const day = input.baseSalary.div(params.workingDaysPerMonth);
    const value = day.mul(input.unpaidDays).round().min(prorated.round());
    earning('ABS', 'Absences non rémunérées', Money.zero().sub(value), day.round(), input.unpaidDays);
  }

  // Heures supplémentaires : taux horaire = base / heures de référence, majoré selon la nature.
  if (input.overtime.length) {
    const hourly = input.baseSalary.div(params.hoursPerMonth);
    for (const o of input.overtime) {
      const majoration = params.overtimeRates[o.kind];
      if (majoration === undefined) missing(`majoration des heures supplémentaires (${KIND_LABEL[o.kind]}) non définie`);
      const factor = new Decimal(1).plus(majoration);
      const base = hourly.mul(o.hours);
      earning('HS', `Heures supplémentaires ${KIND_LABEL[o.kind]} (${o.hours.toString()} h)`, base.mul(factor), base.round(), factor);
    }
  }

  // Rubriques fixes du salarié : montant, ou taux du salaire de base du mois.
  const itemValue = (i: PayItem) => (i.amount !== null ? Money.of(i.amount) : prorated.mul(i.rate ?? '0'));
  for (const i of input.items.filter((x) => x.type === 'EARNING')) {
    lines.push({ code: i.code, name: i.name, type: 'EARNING', isTaxable: i.isTaxable, isContributable: i.isContributable, base: i.rate !== null ? prorated.round() : null, rate: i.rate !== null ? new Decimal(i.rate) : null, amount: itemValue(i).round() });
  }

  const earnings = lines.filter((l) => l.type === 'EARNING');
  const gross = Money.sum(earnings.map((l) => l.amount));
  const contributableBase = Money.sum(earnings.filter((l) => l.isContributable).map((l) => l.amount));
  const taxableEarnings = Money.sum(earnings.filter((l) => l.isTaxable).map((l) => l.amount));

  // Cotisations salariales et patronales : assiette cotisable, plafonnée si le jeu de règles le prévoit.
  for (const c of params.contributions) {
    const base = c.ceiling ? contributableBase.min(Money.of(c.ceiling)) : contributableBase;
    if (base.isNegative() || base.isZero()) continue;
    lines.push({ code: c.code, name: c.name, type: c.payer === 'EMPLOYEE' ? 'DEDUCTION' : 'EMPLOYER_CHARGE', isTaxable: false, isContributable: false, base, rate: new Decimal(c.rate), amount: base.mul(c.rate).round() });
  }
  const employeeContrib = Money.sum(lines.filter((l) => l.type === 'DEDUCTION').map((l) => l.amount));

  // Impôt sur le revenu : assiette imposable nette des cotisations salariales, barème progressif.
  let taxableBase = taxableEarnings.sub(employeeContrib);
  if (taxableBase.isNegative()) taxableBase = zero;
  const incomeTax = incomeTaxOf(params.incomeTax, taxableBase);
  if (incomeTax.base.isPositive() || incomeTax.amount.isPositive()) {
    lines.push({ code: 'IRG', name: 'Impôt sur le revenu', type: 'DEDUCTION', isTaxable: false, isContributable: false, base: incomeTax.base, rate: null, amount: incomeTax.amount });
  }

  // Autres retenues du salarié (après impôt).
  const others: PayLine[] = input.items
    .filter((i) => i.type === 'DEDUCTION')
    .map((i) => ({ code: i.code, name: i.name, type: 'DEDUCTION', isTaxable: false, isContributable: false, base: i.rate !== null ? prorated.round() : null, rate: i.rate !== null ? new Decimal(i.rate) : null, amount: itemValue(i).round() }));
  lines.push(...others);
  const otherDeductions = Money.sum(others.map((l) => l.amount));

  // Charges patronales propres au salarié.
  for (const i of input.items.filter((x) => x.type === 'EMPLOYER_CHARGE')) {
    lines.push({ code: i.code, name: i.name, type: 'EMPLOYER_CHARGE', isTaxable: false, isContributable: false, base: i.rate !== null ? prorated.round() : null, rate: i.rate !== null ? new Decimal(i.rate) : null, amount: itemValue(i).round() });
  }

  const beforeAdvance = gross.sub(employeeContrib).sub(incomeTax.amount).sub(otherDeductions);
  if (beforeAdvance.isNegative()) {
    throw new AppError('BUSINESS_RULE_VIOLATED', 'Net à payer négatif : les retenues dépassent le salaire du mois');
  }
  let advance = input.advance;
  if (advance.gt(beforeAdvance)) {
    warnings.push(`Retenue d’avance limitée au net disponible (${beforeAdvance.toString()} au lieu de ${advance.toString()})`);
    advance = beforeAdvance;
  }
  if (advance.isPositive()) {
    lines.push({ code: 'AVANCE', name: 'Remboursement d’avance', type: 'DEDUCTION', isTaxable: false, isContributable: false, base: null, rate: null, amount: advance.round() });
  }

  const employerCharges = Money.sum(lines.filter((l) => l.type === 'EMPLOYER_CHARGE').map((l) => l.amount));
  if (input.unpaidDays.greaterThan(0)) warnings.push(`${input.unpaidDays.toString()} jour(s) non rémunéré(s)`);
  if (input.workedDays < input.periodDays) warnings.push(`Mois incomplet : ${input.workedDays}/${input.periodDays} jours ouvrés`);

  return {
    lines,
    gross: gross.isNegative() ? zero : gross,
    contributableBase,
    taxableBase,
    employeeContrib,
    incomeTax: incomeTax.amount,
    otherDeductions,
    advance: advance.round(),
    netPay: beforeAdvance.sub(advance).round(),
    employerCost: gross.add(employerCharges).round(),
    warnings,
  };
}

/** Barème progressif, exonération, puis abattement borné ; tout vient des règles. */
export function incomeTaxOf(rules: Payroll.RuleSetParams['incomeTax'], taxable: Money): { base: Money; amount: Money } {
  let base = taxable;
  if (rules.roundBaseDownTo && Money.of(rules.roundBaseDownTo).isPositive()) {
    const step = new Decimal(rules.roundBaseDownTo);
    base = Money.of(taxable.amount.div(step).floor().times(step));
  }
  if (rules.exemptUpTo && base.lte(Money.of(rules.exemptUpTo))) return { base, amount: zero };
  let tax = zero;
  rules.brackets.forEach((b, i) => {
    const from = Money.of(b.from);
    const next = rules.brackets[i + 1];
    if (base.lte(from)) return;
    const upper = next ? base.min(Money.of(next.from)) : base;
    tax = tax.add(upper.sub(from).mul(b.rate));
  });
  if (rules.abatement) {
    let reduction = tax.mul(rules.abatement.rate);
    if (rules.abatement.min && reduction.lt(Money.of(rules.abatement.min))) reduction = Money.of(rules.abatement.min);
    if (rules.abatement.max && reduction.gt(Money.of(rules.abatement.max))) reduction = Money.of(rules.abatement.max);
    tax = reduction.gte(tax) ? zero : tax.sub(reduction);
  }
  return { base, amount: tax.round() };
}

/** Retenue d'avance du mois : l'échéance du mois, ou tout le reste une fois l'échéancier dépassé. */
export function advanceInstallment(plan: Array<{ month: string; amount: string }>, remaining: Money, period: string): Money {
  if (!remaining.isPositive()) return zero;
  const due = plan.find((p) => p.month === period);
  const last = plan.reduce((m, p) => (p.month > m ? p.month : m), '');
  const amount = due ? Money.of(due.amount) : period > last ? remaining : zero;
  return amount.min(remaining);
}
