import { AppError, type RequestContext } from '@erp/kernel';
import { type RawBuilder, sql } from 'kysely';
import { assertAllowedInBranch, notFound, type TxContext } from '../../platform';

/** Toutes les opérations RH passent par le pool hr_user (seul rôle autorisé sur le schéma hr). */
export const HR = { pool: 'hr' } as const;

type Db = Pick<TxContext, 'db'>['db'];

/** Agence de rattachement d'un salarié : affectation en cours, sinon la plus récente. */
export const employeeBranch = (alias: string): RawBuilder<string | null> => sql<string | null>`(
  SELECT a.branch_id FROM hr.employee_assignments a
  WHERE a.employee_id = ${sql.ref(`${alias}.id`)}
  ORDER BY (a.validity @> current_date) DESC, lower(a.validity) DESC LIMIT 1)`;

/** Filtre de périmètre d'une liste : agences où la permission s'exerce. */
export function branchFilter(ctx: RequestContext, permission: string, alias = 'e'): RawBuilder<unknown> | null {
  const branches = ctx.grants.branchesFor(permission);
  if (branches === '*') return sql``;
  if (!branches.length) return null;
  return sql`AND ${employeeBranch(alias)} = ANY(${branches}::uuid[])`;
}

/** Filtre « l'une des permissions » sur l'agence du salarié (alias e). */
export function anyScope(ctx: RequestContext, permissions: string[]): RawBuilder<unknown> | null {
  const sets = permissions.map((p) => ctx.grants.branchesFor(p));
  if (sets.includes('*')) return sql``;
  const branches = [...new Set(sets.flatMap((s) => s as readonly string[]))];
  if (!branches.length) return null;
  return sql`AND ${employeeBranch('e')} = ANY(${branches}::uuid[])`;
}

export interface EmployeeRow {
  id: string;
  status: 'ACTIVE' | 'SUSPENDED' | 'ON_LEAVE' | 'EXITED';
  branch_id: string | null;
  user_id: string | null;
  hire_date: string;
  name: string;
  matricule: string;
}

/** Charge un salarié de la société et vérifie la permission sur son agence (404 sinon). */
export async function loadEmployee(db: Db, ctx: RequestContext, id: string, permission: string, lock = false): Promise<EmployeeRow> {
  const r = await sql<EmployeeRow>`
    SELECT e.id, e.status, ${employeeBranch('e')} AS branch_id, e.user_id, e.hire_date::text, e.first_name || ' ' || e.last_name AS name, e.matricule
    FROM hr.employees e WHERE e.id = ${id}::uuid ${lock ? sql`FOR UPDATE` : sql``}`.execute(db);
  const row = r.rows[0];
  if (!row) throw notFound('employee');
  assertAllowedInBranch(ctx, permission, row.branch_id);
  return row;
}

export function assertActive(e: EmployeeRow) {
  if (e.status === 'EXITED') throw new AppError('BUSINESS_RULE_VIOLATED', 'Salarié sorti des effectifs');
}

export const userLabel = (col: string): RawBuilder<string | null> => sql<string | null>`(SELECT coalesce(u.email::text, u.phone) FROM core.users u WHERE u.id = ${sql.ref(col)})`;

/** Jours ouvrés d'une période (repos hebdomadaire vendredi et samedi). */
export function workingDays(from: string, to: string): number {
  let n = 0;
  for (let d = new Date(`${from}T00:00:00Z`); d <= new Date(`${to}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 1)) {
    const day = d.getUTCDay();
    if (day !== 5 && day !== 6) n++;
  }
  return n;
}

export function calendarDays(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
}

export const today = () => new Date().toISOString().slice(0, 10);

/** Permissions de lecture de la paie : l'une suffit (préparation, calcul, approbation, versement). */
export const PAYROLL_READ = ['payroll.prepare', 'payroll.calculate', 'payroll.approve', 'payroll.pay'];

/** Vérifie que l'une des permissions s'exerce sur l'agence (null : toute la société). */
export function assertAnyInBranch(ctx: RequestContext, permissions: readonly string[], branchId: string | null): void {
  const allowed = permissions.some((p) => {
    const branches = ctx.grants.branchesFor(p);
    return branches === '*' || (branchId !== null && branches.includes(branchId));
  });
  if (!allowed) throw notFound('payroll');
}
