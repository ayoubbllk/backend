import { Injectable } from '@nestjs/common';
import { Payroll } from '@erp/contracts';
import { AppError, Money, type RequestContext, requireUserId } from '@erp/kernel';
import { sql } from 'kysely';
import { notFound, type TxContext, UnitOfWork } from '../../platform';
import { assertAnyInBranch, employeeBranch, HR, loadEmployee, PAYROLL_READ, userLabel } from './shared';

type Db = Pick<TxContext, 'db'>['db'];

/**
 * Paramétrage de la paie : jeux de règles versionnés (aucun taux codé en dur, approbation
 * par une autre personne), rubriques et éléments de salaire datés de chaque salarié.
 */
@Injectable()
export class PayrollRules {
  constructor(private readonly uow: UnitOfWork) {}

  // ------------------------------------------------------------ jeux de règles

  ruleSets(ctx: RequestContext): Promise<Payroll.RuleSet[]> {
    return this.uow.read(ctx, async (db) => (await sql<RuleSetRow>`SELECT ${ruleSetColumns} FROM hr.payroll_rule_sets r ORDER BY r.code, r.version DESC`.execute(db)).rows.map(toRuleSet), HR);
  }

  createRuleSet(ctx: RequestContext, body: { code: string; effectiveFrom: string; params: Payroll.RuleSetParams }): Promise<Payroll.RuleSet> {
    return this.uow.run(ctx, { ...HR, reason: `Règles de paie ${body.code}` }, async (tx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtext('hr.rule_set:' || ${ctx.companyId} || ${body.code}))`.execute(tx.db);
      const prev = (
        await sql<{ id: string; version: number; effective_from: string; effective_to: string | null; approved_by: string | null }>`
          SELECT id, version, effective_from::text, effective_to::text, approved_by FROM hr.payroll_rule_sets
          WHERE company_id = ${ctx.companyId}::uuid AND code = ${body.code} ORDER BY version DESC LIMIT 1`.execute(tx.db)
      ).rows[0];
      if (prev && !prev.approved_by) throw new AppError('BUSINESS_RULE_VIOLATED', `La version ${prev.version} attend son approbation : modifiez-la plutôt`);
      if (prev && prev.effective_from >= body.effectiveFrom) throw new AppError('BUSINESS_RULE_VIOLATED', `La version ${prev.version} s’applique depuis le ${prev.effective_from} : choisir une date d’effet postérieure`);
      await ensureComponents(tx.db, ctx, body.params);
      // La version précédente s'arrête la veille de la nouvelle.
      if (prev && (prev.effective_to === null || prev.effective_to >= body.effectiveFrom)) {
        await sql`UPDATE hr.payroll_rule_sets SET effective_to = ${body.effectiveFrom}::date - 1 WHERE id = ${prev.id}::uuid`.execute(tx.db);
      }
      const r = await sql<{ id: string }>`
        INSERT INTO hr.payroll_rule_sets (company_id, code, version, effective_from, params)
        VALUES (${ctx.companyId}::uuid, ${body.code}, ${(prev?.version ?? 0) + 1}, ${body.effectiveFrom}::date, ${JSON.stringify(body.params)}::jsonb) RETURNING id`.execute(tx.db);
      return this.ruleSet(tx.db, r.rows[0]!.id);
    });
  }

  updateRuleSet(ctx: RequestContext, id: string, body: { effectiveFrom?: string; params: Payroll.RuleSetParams }): Promise<Payroll.RuleSet> {
    return this.uow.run(ctx, { ...HR, reason: 'Modification des règles de paie' }, async (tx) => {
      const r = await lockRuleSet(tx.db, id);
      if (r.approved_by) throw new AppError('BUSINESS_RULE_VIOLATED', 'Règles approuvées : créer une nouvelle version');
      await ensureComponents(tx.db, ctx, body.params);
      await sql`
        UPDATE hr.payroll_rule_sets SET params = ${JSON.stringify(body.params)}::jsonb
          ${body.effectiveFrom ? sql`, effective_from = ${body.effectiveFrom}::date` : sql``}
        WHERE id = ${id}::uuid`.execute(tx.db);
      return this.ruleSet(tx.db, id);
    });
  }

  approveRuleSet(ctx: RequestContext, id: string, reason: string): Promise<Payroll.RuleSet> {
    const userId = requireUserId(ctx);
    return this.uow.run(ctx, { ...HR, reason }, async (tx) => {
      const r = await lockRuleSet(tx.db, id);
      if (r.approved_by) throw new AppError('INVALID_TRANSITION', 'Règles déjà approuvées', { status: 'APPROVED' });
      if (r.created_by === userId) throw new AppError('SEGREGATION_OF_DUTIES');
      await sql`UPDATE hr.payroll_rule_sets SET approved_by = ${userId}::uuid WHERE id = ${id}::uuid`.execute(tx.db);
      return this.ruleSet(tx.db, id);
    });
  }

  private async ruleSet(db: Db, id: string): Promise<Payroll.RuleSet> {
    const r = (await sql<RuleSetRow>`SELECT ${ruleSetColumns} FROM hr.payroll_rule_sets r WHERE r.id = ${id}::uuid`.execute(db)).rows[0];
    if (!r) throw notFound('rule_set');
    return toRuleSet(r);
  }

  // ------------------------------------------------------------ rubriques

  components(ctx: RequestContext): Promise<Payroll.SalaryComponent[]> {
    return this.uow.read(ctx, async (db) => listComponents(db), HR);
  }

  createComponent(ctx: RequestContext, body: { code: string; name: string; type: Payroll.SalaryComponent['type']; isTaxable: boolean; isContributable: boolean; calcMethod: 'FIXED' | 'RATE' }): Promise<Payroll.SalaryComponent[]> {
    if ((Payroll.SYSTEM_COMPONENTS as readonly string[]).includes(body.code)) throw new AppError('BUSINESS_RULE_VIOLATED', 'Code réservé au moteur de paie');
    return this.uow.run(ctx, { ...HR, reason: `Rubrique ${body.code}` }, async (tx) => {
      const exists = await sql`SELECT 1 FROM hr.salary_components WHERE company_id = ${ctx.companyId}::uuid AND code = ${body.code}`.execute(tx.db);
      if (exists.rows.length) throw new AppError('CONFLICT', `La rubrique ${body.code} existe déjà`);
      const earning = body.type === 'EARNING';
      await sql`
        INSERT INTO hr.salary_components (company_id, code, name, type, is_taxable, is_contributable, calc_method)
        VALUES (${ctx.companyId}::uuid, ${body.code}, ${body.name}, ${body.type}, ${earning && body.isTaxable}, ${earning && body.isContributable}, ${body.calcMethod})`.execute(tx.db);
      return listComponents(tx.db);
    });
  }

  // ------------------------------------------------------------ éléments de salaire

  items(ctx: RequestContext, employeeId: string): Promise<Payroll.EmployeeItems> {
    return this.uow.read(ctx, async (db) => this.employeeItems(db, ctx, employeeId), HR);
  }

  addItem(ctx: RequestContext, employeeId: string, body: { componentId: string; amount?: string; rate?: string; from: string; to?: string }): Promise<Payroll.EmployeeItems> {
    return this.uow.run(ctx, { ...HR, reason: 'Élément de salaire' }, async (tx) => {
      await loadEmployee(tx.db, ctx, employeeId, 'payroll.prepare', true);
      const c = (await sql<{ calc_method: string; code: string }>`SELECT calc_method, code FROM hr.salary_components WHERE id = ${body.componentId}::uuid AND company_id = ${ctx.companyId}::uuid`.execute(tx.db)).rows[0];
      if (!c) throw new AppError('INVALID_REFERENCE', undefined, { field: 'componentId' });
      if (c.calc_method !== 'FIXED' && c.calc_method !== 'RATE') throw new AppError('BUSINESS_RULE_VIOLATED', 'Rubrique calculée par le moteur : pas d’élément individuel');
      if (c.calc_method === 'FIXED' && body.amount === undefined) throw new AppError('BUSINESS_RULE_VIOLATED', `${c.code} : montant attendu`);
      if (c.calc_method === 'RATE' && body.rate === undefined) throw new AppError('BUSINESS_RULE_VIOLATED', `${c.code} : taux attendu`);
      const range = sql`daterange(${body.from}::date, ${body.to ?? null}::date, '[]')`;
      const overlap = await sql`
        SELECT 1 FROM hr.employee_salary_items WHERE employee_id = ${employeeId}::uuid AND component_id = ${body.componentId}::uuid AND validity && ${range}`.execute(tx.db);
      if (overlap.rows.length) throw new AppError('BUSINESS_RULE_VIOLATED', `Chevauchement : ${c.code} est déjà en vigueur sur cette période`);
      await sql`
        INSERT INTO hr.employee_salary_items (employee_id, component_id, amount, rate, validity)
        VALUES (${employeeId}::uuid, ${body.componentId}::uuid, ${body.amount ?? null}::numeric, ${body.rate ?? null}::numeric, ${range})`.execute(tx.db);
      return this.employeeItems(tx.db, ctx, employeeId);
    });
  }

  endItem(ctx: RequestContext, employeeId: string, itemId: string, to: string): Promise<Payroll.EmployeeItems> {
    return this.uow.run(ctx, { ...HR, reason: 'Fin d’un élément de salaire' }, async (tx) => {
      await loadEmployee(tx.db, ctx, employeeId, 'payroll.prepare', true);
      const i = (await sql<{ from: string }>`SELECT lower(validity)::text AS from FROM hr.employee_salary_items WHERE id = ${itemId}::uuid AND employee_id = ${employeeId}::uuid FOR UPDATE`.execute(tx.db)).rows[0];
      if (!i) throw notFound('salary_item');
      if (to < i.from) throw new AppError('BUSINESS_RULE_VIOLATED', 'La fin précède le début');
      await sql`UPDATE hr.employee_salary_items SET validity = daterange(lower(validity), ${to}::date, '[]') WHERE id = ${itemId}::uuid`.execute(tx.db);
      return this.employeeItems(tx.db, ctx, employeeId);
    });
  }

  private async employeeItems(db: Db, ctx: RequestContext, employeeId: string): Promise<Payroll.EmployeeItems> {
    const e = (
      await sql<{ name: string; matricule: string; branch_id: string | null; base: string | null }>`
        SELECT e.last_name || ' ' || e.first_name AS name, e.matricule, ${employeeBranch('e')} AS branch_id,
          (SELECT base_salary::text FROM hr.employee_contracts c WHERE c.employee_id = e.id AND c.status = 'ACTIVE' ORDER BY start_date DESC LIMIT 1) AS base
        FROM hr.employees e WHERE e.id = ${employeeId}::uuid`.execute(db)
    ).rows[0];
    if (!e) throw notFound('employee');
    assertAnyInBranch(ctx, PAYROLL_READ, e.branch_id);
    const rows = await sql<{ id: string; component_id: string; code: string; name: string; type: Payroll.SalaryComponent['type']; calc_method: Payroll.SalaryComponent['calcMethod']; amount: string | null; rate: string | null; from: string; to: string | null }>`
      SELECT i.id, i.component_id, c.code, c.name, c.type, c.calc_method, i.amount::text, i.rate::text,
             lower(i.validity)::text AS from, (upper(i.validity) - 1)::text AS to
      FROM hr.employee_salary_items i JOIN hr.salary_components c ON c.id = i.component_id
      WHERE i.employee_id = ${employeeId}::uuid ORDER BY lower(i.validity) DESC, c.code`.execute(db);
    return {
      employeeId,
      name: e.name,
      matricule: e.matricule,
      baseSalary: e.base ? Money.of(e.base).toString() : null,
      items: rows.rows.map((i) => ({
        id: i.id,
        componentId: i.component_id,
        code: i.code,
        name: i.name,
        type: i.type,
        calcMethod: i.calc_method,
        amount: i.amount === null ? null : Money.of(i.amount).toString(),
        rate: i.rate,
        from: i.from,
        to: i.to,
      })),
    };
  }
}

/**
 * Rubriques du moteur (base, absences, heures supplémentaires, impôt, avance) et rubriques
 * de cotisation du jeu de règles : créées à la volée, sans aucun taux.
 */
export async function ensureComponents(db: Db, ctx: RequestContext, params: Payroll.RuleSetParams): Promise<void> {
  const wanted: Array<[string, string, Payroll.SalaryComponent['type'], boolean, boolean, Payroll.SalaryComponent['calcMethod']]> = [
    ['BASE', 'Salaire de base', 'EARNING', true, true, 'FIXED'],
    ['ABS', 'Absences non rémunérées', 'EARNING', true, true, 'RULE_SET'],
    ['HS', 'Heures supplémentaires', 'EARNING', true, true, 'RULE_SET'],
    ['IRG', 'Impôt sur le revenu', 'DEDUCTION', false, false, 'RULE_SET'],
    ['AVANCE', 'Remboursement d’avance', 'DEDUCTION', false, false, 'FIXED'],
    ...params.contributions.map((c) => [c.code, c.name, c.payer === 'EMPLOYEE' ? 'DEDUCTION' : 'EMPLOYER_CHARGE', false, false, 'RULE_SET'] as [string, string, Payroll.SalaryComponent['type'], boolean, boolean, Payroll.SalaryComponent['calcMethod']]),
  ];
  for (const [code, name, type, taxable, contributable, method] of wanted) {
    await sql`
      INSERT INTO hr.salary_components (company_id, code, name, type, is_taxable, is_contributable, calc_method)
      VALUES (${ctx.companyId}::uuid, ${code}, ${name}, ${type}, ${taxable}, ${contributable}, ${method})
      ON CONFLICT (company_id, code) DO NOTHING`.execute(db);
  }
  const clash = await sql<{ code: string }>`
    SELECT code FROM hr.salary_components
    WHERE company_id = ${ctx.companyId}::uuid AND code = ANY(${params.contributions.map((c) => c.code)}::text[]) AND calc_method <> 'RULE_SET'`.execute(db);
  if (clash.rows.length) throw new AppError('BUSINESS_RULE_VIOLATED', `Code de cotisation déjà pris par une rubrique saisie : ${clash.rows.map((r) => r.code).join(', ')}`);
}

async function listComponents(db: Db): Promise<Payroll.SalaryComponent[]> {
  const rows = await sql<{ id: string; code: string; name: string; type: Payroll.SalaryComponent['type']; is_taxable: boolean; is_contributable: boolean; calc_method: Payroll.SalaryComponent['calcMethod'] }>`
    SELECT id, code, name, type, is_taxable, is_contributable, calc_method FROM hr.salary_components ORDER BY type, code`.execute(db);
  return rows.rows.map((c) => ({
    id: c.id,
    code: c.code,
    name: c.name,
    type: c.type,
    isTaxable: c.is_taxable,
    isContributable: c.is_contributable,
    calcMethod: c.calc_method,
    system: c.calc_method === 'RULE_SET' || (Payroll.SYSTEM_COMPONENTS as readonly string[]).includes(c.code),
  }));
}

async function lockRuleSet(db: Db, id: string) {
  const r = (await sql<{ approved_by: string | null; created_by: string | null }>`SELECT approved_by, created_by FROM hr.payroll_rule_sets WHERE id = ${id}::uuid FOR UPDATE`.execute(db)).rows[0];
  if (!r) throw notFound('rule_set');
  return r;
}

const ruleSetColumns = sql`
  r.id, r.code, r.version, r.effective_from::text, r.effective_to::text, r.params, r.approved_by, r.created_by, r.created_at,
  ${userLabel('r.approved_by')} AS approved_name, ${userLabel('r.created_by')} AS created_name,
  (SELECT count(*)::int FROM hr.payroll_runs x WHERE x.rule_set_id = r.id) AS runs`;

interface RuleSetRow {
  id: string; code: string; version: number; effective_from: string; effective_to: string | null; params: Payroll.RuleSetParams;
  approved_by: string | null; created_by: string | null; created_at: Date; approved_name: string | null; created_name: string | null; runs: number;
}

const toRuleSet = (r: RuleSetRow): Payroll.RuleSet => ({
  id: r.id,
  code: r.code,
  version: r.version,
  effectiveFrom: r.effective_from,
  effectiveTo: r.effective_to,
  params: r.params,
  status: r.approved_by ? 'APPROVED' : 'DRAFT',
  approvedByName: r.approved_name,
  createdBy: r.created_by,
  createdByName: r.created_name,
  createdAt: new Date(r.created_at).toISOString(),
  runs: r.runs,
});
