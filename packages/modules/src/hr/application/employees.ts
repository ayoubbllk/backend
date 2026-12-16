import { Injectable } from '@nestjs/common';
import type { Hr } from '@erp/contracts';
import { AppError, Decimal, Money, newId, type RequestContext } from '@erp/kernel';
import { sql } from 'kysely';
import { DistributionApi } from '../../distribution';
import { assertAllowed, assertAllowedInBranch, decodeCursor, encodeCursor, FieldCipher, likePattern, type TxContext, UnitOfWork } from '../../platform';
import { assertActive, branchFilter, employeeBranch, HR, loadEmployee, today, userLabel } from './shared';

type Db = Pick<TxContext, 'db'>['db'];
const NID = 'hr.employees.national_id_enc';
const SSN = 'hr.employees.social_security_enc';

/**
 * Dossier salarié (cadrage §5.8) : identité FR/AR, numéros d'identité et de sécurité
 * sociale chiffrés (AES-256-GCM, lecture réservée à hr.read_sensitive et tracée),
 * contrats sans chevauchement (contrainte d'exclusion), affectations datées
 * (agence, département, responsable, poste), sortie des effectifs, création du
 * distributeur. Tout passe par le pool hr_user.
 */
@Injectable()
export class Employees {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly cipher: FieldCipher,
    private readonly distribution: DistributionApi,
  ) {}

  list(ctx: RequestContext, query: Hr.EmployeeListQuery): Promise<{ items: Hr.EmployeeSummary[]; nextCursor: string | null }> {
    return this.uow.read(
      ctx,
      async (db) => {
        const scope = branchFilter(ctx, 'hr.read');
        if (scope === null) return { items: [], nextCursor: null };
        const after = decodeCursor(query.cursor, 2);
        const q = query.q ? likePattern(query.q) : null;
        const rows = await sql<{ id: string; k: string }>`
          SELECT e.id, e.last_name || ' ' || e.first_name AS k FROM hr.employees e
          WHERE true ${scope}
            ${query.status ? sql`AND e.status = ${query.status}` : sql`AND e.status <> 'EXITED'`}
            ${query.branchId ? sql`AND ${employeeBranch('e')} = ${query.branchId}::uuid` : sql``}
            ${q ? sql`AND (e.matricule ILIKE ${q} OR e.first_name ILIKE ${q} OR e.last_name ILIKE ${q} OR coalesce(e.phone, '') ILIKE ${q} OR coalesce(e.last_name_ar, '') ILIKE ${q})` : sql``}
            ${after ? sql`AND (e.last_name || ' ' || e.first_name, e.id) > (${after[0]}, ${after[1]}::uuid)` : sql``}
          ORDER BY 2, 1 LIMIT ${query.limit + 1}`.execute(db);
        const page = rows.rows.slice(0, query.limit);
        const items = await this.summaries(db, page.map((r) => r.id));
        const last = page[page.length - 1];
        return { items, nextCursor: rows.rows.length > query.limit && last ? encodeCursor([last.k, last.id]) : null };
      },
      HR,
    );
  }

  get(ctx: RequestContext, id: string): Promise<Hr.EmployeeDetail> {
    return this.uow.read(
      ctx,
      async (db) => {
        await loadEmployee(db, ctx, id, 'hr.read');
        return this.detail(db, id);
      },
      HR,
    );
  }

  create(ctx: RequestContext, body: Hr.CreateEmployeeBody): Promise<Hr.EmployeeDetail> {
    return this.uow.run(ctx, { ...HR, reason: `Embauche de ${body.firstName} ${body.lastName}` }, async (tx) => {
      assertAllowedInBranch(ctx, 'hr.manage', body.assignment.branchId);
      if (body.hireDate > addDays(today(), 90)) throw new AppError('BUSINESS_RULE_VIOLATED', 'Date d’embauche à plus de trois mois');
      await this.assertBranchRefs(tx.db, body.assignment);
      if (body.userId) await this.assertFreeUser(tx.db, body.userId, null);
      const matricule = body.matricule ?? (await this.nextMatricule(tx));
      const dup = await sql`SELECT 1 FROM hr.employees WHERE company_id = ${ctx.companyId}::uuid AND matricule = ${matricule}`.execute(tx.db);
      if (dup.rows.length) throw new AppError('CONFLICT', 'Matricule déjà attribué', { field: 'matricule' });
      const id = newId();
      await sql`
        INSERT INTO hr.employees (id, company_id, user_id, matricule, first_name, last_name, first_name_ar, last_name_ar, birth_date, phone, hire_date, national_id_enc, social_security_enc)
        VALUES (${id}::uuid, ${ctx.companyId}::uuid, ${body.userId ?? null}::uuid, ${matricule}, ${body.firstName}, ${body.lastName}, ${body.firstNameAr ?? null}, ${body.lastNameAr ?? null},
                ${body.birthDate ?? null}::date, ${body.phone ?? null}, ${body.hireDate}::date,
                ${body.nationalId ? this.cipher.encrypt(body.nationalId, `${NID}:${id}`) : null}, ${body.socialSecurityNo ? this.cipher.encrypt(body.socialSecurityNo, `${SSN}:${id}`) : null})`.execute(tx.db);
      await sql`
        INSERT INTO hr.employee_assignments (employee_id, branch_id, department_id, manager_id, position, validity)
        VALUES (${id}::uuid, ${body.assignment.branchId}::uuid, ${body.assignment.departmentId ?? null}::uuid, ${body.assignment.managerId ?? null}::uuid, ${body.assignment.position},
                daterange(${body.hireDate}::date, NULL, '[)'))`.execute(tx.db);
      if (body.contract) {
        if (['CDD', 'TRIAL', 'INTERNSHIP'].includes(body.contract.type) && !body.contract.endDate) {
          throw new AppError('VALIDATION_FAILED', undefined, { errors: [{ path: 'body.contract.endDate', message: 'Date de fin obligatoire pour ce type de contrat', code: 'invalid' }] });
        }
        await sql`
          INSERT INTO hr.employee_contracts (employee_id, type, start_date, end_date, position, category, base_salary)
          VALUES (${id}::uuid, ${body.contract.type}, ${body.hireDate}::date, ${body.contract.endDate ?? null}::date, ${body.assignment.position}, ${body.contract.category ?? null},
                  ${Money.of(body.contract.baseSalary).toString()}::numeric)`.execute(tx.db);
      }
      return this.detail(tx.db, id);
    });
  }

  update(ctx: RequestContext, id: string, body: Hr.UpdateEmployeeBody): Promise<Hr.EmployeeDetail> {
    return this.uow.run(ctx, { ...HR, reason: 'Mise à jour du dossier salarié' }, async (tx) => {
      const e = await loadEmployee(tx.db, ctx, id, 'hr.manage', true);
      const touchesSensitive = body.nationalId !== undefined || body.socialSecurityNo !== undefined;
      const sensitiveBranches = ctx.grants.branchesFor('hr.read_sensitive');
      if (touchesSensitive && sensitiveBranches !== '*' && !(e.branch_id && sensitiveBranches.includes(e.branch_id))) {
        throw new AppError('FORBIDDEN', 'Modification des numéros d’identité réservée aux droits sensibles');
      }
      if (body.userId) await this.assertFreeUser(tx.db, body.userId, id);
      const sets = [
        body.firstName !== undefined && sql`first_name = ${body.firstName}`,
        body.lastName !== undefined && sql`last_name = ${body.lastName}`,
        body.firstNameAr !== undefined && sql`first_name_ar = ${body.firstNameAr}`,
        body.lastNameAr !== undefined && sql`last_name_ar = ${body.lastNameAr}`,
        body.birthDate !== undefined && sql`birth_date = ${body.birthDate}::date`,
        body.phone !== undefined && sql`phone = ${body.phone}`,
        body.userId !== undefined && sql`user_id = ${body.userId}::uuid`,
        body.nationalId !== undefined && sql`national_id_enc = ${body.nationalId ? this.cipher.encrypt(body.nationalId, `${NID}:${id}`) : null}`,
        body.socialSecurityNo !== undefined && sql`social_security_enc = ${body.socialSecurityNo ? this.cipher.encrypt(body.socialSecurityNo, `${SSN}:${id}`) : null}`,
      ].filter((s): s is ReturnType<typeof sql> => !!s);
      if (sets.length) await sql`UPDATE hr.employees SET ${sql.join(sets)} WHERE id = ${id}::uuid`.execute(tx.db);
      if (touchesSensitive) await this.trace(tx, id, 'UPDATE', 'Numéros d’identité modifiés');
      return this.detail(tx.db, id);
    });
  }

  /** Suspension, réintégration ou sortie (date obligatoire ; contrats et affectation clos, distributeur suspendu). */
  setStatus(ctx: RequestContext, id: string, body: Hr.EmployeeStatusBody): Promise<Hr.EmployeeDetail> {
    return this.uow.run(ctx, { ...HR, reason: body.reason }, async (tx) => {
      const e = await loadEmployee(tx.db, ctx, id, 'hr.manage', true);
      if (e.status === 'EXITED') throw new AppError('INVALID_TRANSITION', 'Salarié déjà sorti', { status: e.status });
      if (body.status === e.status) throw new AppError('INVALID_TRANSITION', undefined, { status: e.status });
      if (body.status === 'EXITED') {
        const exit = body.exitDate!;
        if (exit < e.hire_date) throw new AppError('BUSINESS_RULE_VIOLATED', 'La sortie précède l’embauche');
        const pending = await sql<{ n: number }>`
          SELECT count(*)::int AS n FROM hr.employee_advances WHERE employee_id = ${id}::uuid AND status IN ('PAID', 'REPAYING') AND remaining > 0`.execute(tx.db);
        if (pending.rows[0]!.n) throw new AppError('BUSINESS_RULE_VIOLATED', 'Avance non soldée : à retenir sur le solde de tout compte');
        await sql`UPDATE hr.employee_contracts SET status = 'ENDED', end_date = least(coalesce(end_date, ${exit}::date), ${exit}::date)
                  WHERE employee_id = ${id}::uuid AND status = 'ACTIVE'`.execute(tx.db);
        await sql`UPDATE hr.employee_contracts SET status = 'TERMINATED' WHERE employee_id = ${id}::uuid AND status = 'DRAFT'`.execute(tx.db);
        await sql`UPDATE hr.employee_assignments SET validity = daterange(lower(validity), ${exit}::date + 1, '[)')
                  WHERE employee_id = ${id}::uuid AND (upper(validity) IS NULL OR upper(validity) > ${exit}::date + 1) AND lower(validity) <= ${exit}::date`.execute(tx.db);
        await sql`UPDATE hr.leave_requests SET status = 'CANCELLED' WHERE employee_id = ${id}::uuid AND status IN ('DRAFT', 'SUBMITTED') AND lower(period) > ${exit}::date`.execute(tx.db);
        await this.distribution.suspendDistributor(tx, id);
        await sql`UPDATE hr.employees SET status = 'EXITED', exit_date = ${exit}::date WHERE id = ${id}::uuid`.execute(tx.db);
      } else {
        await sql`UPDATE hr.employees SET status = ${body.status} WHERE id = ${id}::uuid`.execute(tx.db);
      }
      return this.detail(tx.db, id);
    });
  }

  /** Numéros d'identité en clair : hr.read_sensitive, chaque lecture tracée au journal d'audit. */
  sensitive(ctx: RequestContext, id: string): Promise<{ nationalId: string | null; socialSecurityNo: string | null }> {
    return this.uow.run(ctx, { ...HR, reason: 'Consultation des numéros d’identité' }, async (tx) => {
      await loadEmployee(tx.db, ctx, id, 'hr.read_sensitive');
      const r = await sql<{ nid: Buffer | null; ssn: Buffer | null }>`SELECT national_id_enc AS nid, social_security_enc AS ssn FROM hr.employees WHERE id = ${id}::uuid`.execute(tx.db);
      const row = r.rows[0]!;
      await this.trace(tx, id, 'READ_SENSITIVE', 'Numéros d’identité et de sécurité sociale');
      return {
        nationalId: row.nid ? this.cipher.decrypt(row.nid, `${NID}:${id}`) : null,
        socialSecurityNo: row.ssn ? this.cipher.decrypt(row.ssn, `${SSN}:${id}`) : null,
      };
    });
  }

  addContract(ctx: RequestContext, id: string, body: Hr.CreateContractBody): Promise<Hr.EmployeeDetail> {
    return this.uow.run(ctx, { ...HR, reason: `Contrat ${body.type}` }, async (tx) => {
      const e = await loadEmployee(tx.db, ctx, id, 'hr.manage', true);
      assertActive(e);
      if (body.startDate < e.hire_date) throw new AppError('BUSINESS_RULE_VIOLATED', 'Le contrat débute avant l’embauche');
      const overlap = await sql<{ type: string; start_date: string }>`
        SELECT type, start_date::text FROM hr.employee_contracts WHERE employee_id = ${id}::uuid AND status IN ('ACTIVE', 'DRAFT')
          AND daterange(start_date, end_date, '[]') && daterange(${body.startDate}::date, ${body.endDate ?? null}::date, '[]') LIMIT 1`.execute(tx.db);
      if (overlap.rows[0]) throw new AppError('BUSINESS_RULE_VIOLATED', `Chevauchement avec le contrat ${overlap.rows[0].type} du ${overlap.rows[0].start_date} : terminez-le d’abord`);
      await sql`
        INSERT INTO hr.employee_contracts (employee_id, type, start_date, end_date, position, category, base_salary)
        VALUES (${id}::uuid, ${body.type}, ${body.startDate}::date, ${body.endDate ?? null}::date, ${body.position}, ${body.category ?? null}, ${Money.of(body.baseSalary).toString()}::numeric)`.execute(tx.db);
      return this.detail(tx.db, id);
    });
  }

  /** Activation (un seul contrat actif : la base refuse les chevauchements), fin normale ou rupture. */
  contractAction(ctx: RequestContext, id: string, contractId: string, action: 'activate' | 'end' | 'terminate', body: { endDate?: string; reason: string }): Promise<Hr.EmployeeDetail> {
    return this.uow.run(ctx, { ...HR, reason: body.reason }, async (tx) => {
      const e = await loadEmployee(tx.db, ctx, id, 'hr.manage', true);
      const c = (
        await sql<{ status: string; start_date: string; end_date: string | null }>`
          SELECT status, start_date::text, end_date::text FROM hr.employee_contracts WHERE id = ${contractId}::uuid AND employee_id = ${id}::uuid FOR UPDATE`.execute(tx.db)
      ).rows[0];
      if (!c) throw new AppError('NOT_FOUND', undefined, { entity: 'contract' });
      if (action === 'activate') {
        assertActive(e);
        if (c.status !== 'DRAFT') throw new AppError('INVALID_TRANSITION', undefined, { status: c.status });
        await sql`UPDATE hr.employee_contracts SET status = 'ACTIVE' WHERE id = ${contractId}::uuid`.execute(tx.db);
      } else {
        if (c.status !== 'ACTIVE' && !(action === 'terminate' && c.status === 'DRAFT')) throw new AppError('INVALID_TRANSITION', undefined, { status: c.status });
        const end = body.endDate ?? c.end_date ?? today();
        if (end < c.start_date) throw new AppError('BUSINESS_RULE_VIOLATED', 'La fin précède le début du contrat');
        await sql`UPDATE hr.employee_contracts SET status = ${action === 'end' ? 'ENDED' : 'TERMINATED'}, end_date = ${end}::date WHERE id = ${contractId}::uuid`.execute(tx.db);
      }
      return this.detail(tx.db, id);
    });
  }

  /** Nouvelle affectation datée : la précédente se termine la veille (pas de chevauchement). */
  addAssignment(ctx: RequestContext, id: string, body: Hr.CreateAssignmentBody): Promise<Hr.EmployeeDetail> {
    return this.uow.run(ctx, { ...HR, reason: `Affectation : ${body.position}` }, async (tx) => {
      const e = await loadEmployee(tx.db, ctx, id, 'hr.manage', true);
      assertActive(e);
      assertAllowedInBranch(ctx, 'hr.manage', body.branchId);
      await this.assertBranchRefs(tx.db, body);
      if (body.managerId === id) throw new AppError('BUSINESS_RULE_VIOLATED', 'Un salarié ne peut pas être son propre responsable');
      if (body.from < e.hire_date) throw new AppError('BUSINESS_RULE_VIOLATED', 'L’affectation débute avant l’embauche');
      const later = await sql`SELECT 1 FROM hr.employee_assignments WHERE employee_id = ${id}::uuid AND lower(validity) >= ${body.from}::date`.execute(tx.db);
      if (later.rows.length) throw new AppError('BUSINESS_RULE_VIOLATED', 'Une affectation débute déjà à cette date ou après');
      await sql`UPDATE hr.employee_assignments SET validity = daterange(lower(validity), ${body.from}::date, '[)')
                WHERE employee_id = ${id}::uuid AND validity @> ${body.from}::date`.execute(tx.db);
      await sql`
        INSERT INTO hr.employee_assignments (employee_id, branch_id, department_id, manager_id, position, validity)
        VALUES (${id}::uuid, ${body.branchId}::uuid, ${body.departmentId ?? null}::uuid, ${body.managerId ?? null}::uuid, ${body.position}, daterange(${body.from}::date, NULL, '[)'))`.execute(tx.db);
      return this.detail(tx.db, id);
    });
  }

  /** Le salarié devient distributeur : compte de connexion obligatoire, portefeuille créé par la base. */
  makeDistributor(ctx: RequestContext, id: string, body: { branchId: string; maxCreditPerSale: string }): Promise<Hr.EmployeeDetail> {
    return this.uow.run(ctx, { ...HR, reason: 'Création du distributeur' }, async (tx) => {
      const e = await loadEmployee(tx.db, ctx, id, 'hr.read', true);
      assertAllowed(ctx, 'distribution.plan', { branchId: body.branchId });
      if (e.status !== 'ACTIVE') throw new AppError('BUSINESS_RULE_VIOLATED', 'Salarié non actif');
      if (!e.user_id) throw new AppError('BUSINESS_RULE_VIOLATED', 'Associez d’abord un compte de connexion au salarié (application du distributeur)');
      await this.distribution.createDistributor(tx, { employeeId: id, branchId: body.branchId, maxCreditPerSale: Money.of(body.maxCreditPerSale) });
      return this.detail(tx.db, id);
    });
  }

  summary(ctx: RequestContext): Promise<Hr.HrSummary> {
    return this.uow.read(
      ctx,
      async (db) => {
        const scope = branchFilter(ctx, 'hr.read');
        if (scope === null) return { active: 0, onLeaveToday: 0, pendingLeaves: 0, pendingOvertime: 0, pendingAdvances: 0, contractsEnding: [] };
        const counts = await sql<{ active: number; on_leave: number; leaves: number; overtime: number; advances: number }>`
          SELECT
            (SELECT count(*)::int FROM hr.employees e WHERE e.status <> 'EXITED' ${scope}) AS active,
            (SELECT count(*)::int FROM hr.leave_requests l JOIN hr.employees e ON e.id = l.employee_id WHERE l.status = 'APPROVED' AND l.period @> current_date ${scope}) AS on_leave,
            (SELECT count(*)::int FROM hr.leave_requests l JOIN hr.employees e ON e.id = l.employee_id WHERE l.status = 'SUBMITTED' ${scope}) AS leaves,
            (SELECT count(*)::int FROM hr.overtime_records o JOIN hr.employees e ON e.id = o.employee_id WHERE o.approved_by IS NULL ${scope}) AS overtime,
            (SELECT count(*)::int FROM hr.employee_advances a JOIN hr.employees e ON e.id = a.employee_id WHERE a.status IN ('REQUESTED', 'APPROVED') ${scope}) AS advances`.execute(db);
        const ending = await sql<{ employee_id: string; name: string; type: Hr.EmployeeSummary['contractType'] & string; end_date: string }>`
          SELECT c.employee_id, e.first_name || ' ' || e.last_name AS name, c.type, c.end_date::text
          FROM hr.employee_contracts c JOIN hr.employees e ON e.id = c.employee_id
          WHERE c.status = 'ACTIVE' AND c.end_date BETWEEN current_date AND current_date + 45 ${scope}
          ORDER BY c.end_date LIMIT 20`.execute(db);
        const c = counts.rows[0]!;
        return {
          active: c.active,
          onLeaveToday: c.on_leave,
          pendingLeaves: c.leaves,
          pendingOvertime: c.overtime,
          pendingAdvances: c.advances,
          contractsEnding: ending.rows.map((r) => ({ employeeId: r.employee_id, name: r.name, type: r.type, endDate: r.end_date })),
        };
      },
      HR,
    );
  }

  private async trace(tx: TxContext, id: string, action: 'READ_SENSITIVE' | 'UPDATE', what: string) {
    await sql`
      INSERT INTO audit.audit_logs (occurred_at, company_id, user_id, action, entity_type, entity_id, new_values, reason, request_id)
      VALUES (now(), ${tx.ctx.companyId}::uuid, ${tx.ctx.actor.kind === 'user' ? tx.ctx.actor.userId : null}::uuid, ${action}, 'hr.employees', ${id}::uuid,
              ${JSON.stringify({ fields: what })}::jsonb, ${what}, ${tx.ctx.requestId}::uuid)`.execute(tx.db);
  }

  private async nextMatricule(tx: TxContext): Promise<string> {
    await sql`SELECT pg_advisory_xact_lock(hashtext('hr.matricule:' || ${tx.ctx.companyId}))`.execute(tx.db);
    const r = await sql<{ n: number }>`
      SELECT coalesce(max(substring(matricule FROM '^E(\\d+)$')::int), 0) + 1 AS n FROM hr.employees WHERE company_id = ${tx.ctx.companyId}::uuid`.execute(tx.db);
    return `E${String(r.rows[0]!.n).padStart(5, '0')}`;
  }

  private async assertBranchRefs(db: Db, a: { branchId: string; departmentId?: string; managerId?: string }) {
    const b = await db.selectFrom('core.branches').select('id').where('id', '=', a.branchId).executeTakeFirst();
    if (!b) throw new AppError('INVALID_REFERENCE', undefined, { field: 'branchId' });
    if (a.departmentId) {
      const d = await db.selectFrom('core.departments').select(['id', 'branch_id']).where('id', '=', a.departmentId).executeTakeFirst();
      if (!d || (d.branch_id && d.branch_id !== a.branchId)) throw new AppError('INVALID_REFERENCE', 'Département d’une autre agence', { field: 'departmentId' });
    }
    if (a.managerId) {
      const m = await sql`SELECT 1 FROM hr.employees WHERE id = ${a.managerId}::uuid AND status <> 'EXITED'`.execute(db);
      if (!m.rows.length) throw new AppError('INVALID_REFERENCE', undefined, { field: 'managerId' });
    }
  }

  private async assertFreeUser(db: Db, userId: string, employeeId: string | null) {
    const u = await db.selectFrom('core.users').select('id').where('id', '=', userId).executeTakeFirst();
    if (!u) throw new AppError('INVALID_REFERENCE', undefined, { field: 'userId' });
    const taken = await sql`SELECT 1 FROM hr.employees WHERE user_id = ${userId}::uuid AND id IS DISTINCT FROM ${employeeId}::uuid`.execute(db);
    if (taken.rows.length) throw new AppError('CONFLICT', 'Compte déjà associé à un autre salarié', { field: 'userId' });
  }

  private async summaries(db: Db, ids: string[]): Promise<Hr.EmployeeSummary[]> {
    if (!ids.length) return [];
    const rows = await sql<SummaryRow>`
      SELECT e.id, e.matricule, e.first_name, e.last_name, e.first_name_ar, e.last_name_ar, e.phone, e.status, e.hire_date::text, e.exit_date::text,
             a.position, a.branch_id, b.name AS branch_name, d.name AS department_name,
             (SELECT c.type FROM hr.employee_contracts c WHERE c.employee_id = e.id AND c.status = 'ACTIVE' ORDER BY c.start_date DESC LIMIT 1) AS contract_type,
             ${userLabel('e.user_id')} AS user_label,
             EXISTS (SELECT 1 FROM distribution.distributors x WHERE x.employee_id = e.id AND x.status <> 'ARCHIVED') AS is_distributor
      FROM hr.employees e
      LEFT JOIN LATERAL (SELECT * FROM hr.employee_assignments a WHERE a.employee_id = e.id ORDER BY (a.validity @> current_date) DESC, lower(a.validity) DESC LIMIT 1) a ON true
      LEFT JOIN core.branches b ON b.id = a.branch_id
      LEFT JOIN core.departments d ON d.id = a.department_id
      WHERE e.id = ANY(${ids}::uuid[])`.execute(db);
    const order = new Map(ids.map((id, i) => [id, i]));
    return rows.rows.sort((a, b) => order.get(a.id)! - order.get(b.id)!).map(toSummary);
  }

  async detail(db: Db, id: string): Promise<Hr.EmployeeDetail> {
    const [summary] = await this.summaries(db, [id]);
    const extra = (
      await sql<{ birth_date: string | null; user_id: string | null; has_nid: boolean; has_ssn: boolean; updated_at: Date }>`
        SELECT birth_date::text, user_id, national_id_enc IS NOT NULL AS has_nid, social_security_enc IS NOT NULL AS has_ssn, updated_at FROM hr.employees WHERE id = ${id}::uuid`.execute(db)
    ).rows[0]!;
    const year = new Date().getUTCFullYear();
    const [contracts, assignments, balances, month, distributor] = await Promise.all([
      sql<{ id: string; type: Hr.EmployeeDetail['contracts'][number]['type']; status: Hr.EmployeeDetail['contracts'][number]['status']; start_date: string; end_date: string | null; position: string; category: string | null; base_salary: string }>`
        SELECT id, type, status, start_date::text, end_date::text, position, category, base_salary::text FROM hr.employee_contracts WHERE employee_id = ${id}::uuid ORDER BY start_date DESC`.execute(db),
      sql<{ id: string; branch_id: string; branch_name: string; department_id: string | null; department_name: string | null; manager_id: string | null; manager_name: string | null; position: string; from: string; to: string | null; current: boolean }>`
        SELECT a.id, a.branch_id, b.name AS branch_name, a.department_id, d.name AS department_name, a.manager_id, m.first_name || ' ' || m.last_name AS manager_name, a.position,
               lower(a.validity)::text AS from, (upper(a.validity) - 1)::text AS to, a.validity @> current_date AS current
        FROM hr.employee_assignments a JOIN core.branches b ON b.id = a.branch_id LEFT JOIN core.departments d ON d.id = a.department_id LEFT JOIN hr.employees m ON m.id = a.manager_id
        WHERE a.employee_id = ${id}::uuid ORDER BY lower(a.validity) DESC`.execute(db),
      leaveBalances(db, id, year),
      sql<{ present: number; late: number; absent: number; leave: number; overtime: string }>`
        SELECT count(*) FILTER (WHERE status = 'PRESENT')::int AS present, count(*) FILTER (WHERE status = 'LATE')::int AS late,
               count(*) FILTER (WHERE status = 'ABSENT')::int AS absent, count(*) FILTER (WHERE status = 'LEAVE')::int AS leave,
               (SELECT coalesce(sum(hours), 0)::text FROM hr.overtime_records o WHERE o.employee_id = ${id}::uuid AND o.approved_by IS NOT NULL AND o.work_date >= date_trunc('month', current_date)) AS overtime
        FROM hr.attendance_records WHERE employee_id = ${id}::uuid AND work_date >= date_trunc('month', current_date)`.execute(db),
      this.distribution.distributorOf({ db }, id),
    ]);
    const m = month.rows[0]!;
    return {
      ...summary!,
      birthDate: extra.birth_date,
      userId: extra.user_id,
      hasNationalId: extra.has_nid,
      hasSocialSecurity: extra.has_ssn,
      contracts: contracts.rows.map((c) => ({ id: c.id, type: c.type, status: c.status, startDate: c.start_date, endDate: c.end_date, position: c.position, category: c.category, baseSalary: Money.of(c.base_salary).toString() })),
      assignments: assignments.rows.map((a) => ({
        id: a.id,
        branchId: a.branch_id,
        branchName: a.branch_name,
        departmentId: a.department_id,
        departmentName: a.department_name,
        managerId: a.manager_id,
        managerName: a.manager_name,
        position: a.position,
        from: a.from,
        to: a.to,
        current: a.current,
      })),
      leaveBalances: balances,
      distributor,
      month: { present: m.present, late: m.late, absent: m.absent, leave: m.leave, overtimeHours: new Decimal(m.overtime).toFixed(2) },
      updatedAt: extra.updated_at.toISOString(),
    };
  }
}

interface SummaryRow {
  id: string; matricule: string; first_name: string; last_name: string; first_name_ar: string | null; last_name_ar: string | null; phone: string | null;
  status: Hr.EmployeeSummary['status']; hire_date: string; exit_date: string | null; position: string | null; branch_id: string | null; branch_name: string | null;
  department_name: string | null; contract_type: Hr.EmployeeSummary['contractType']; user_label: string | null; is_distributor: boolean;
}

const toSummary = (r: SummaryRow): Hr.EmployeeSummary => ({
  id: r.id,
  matricule: r.matricule,
  firstName: r.first_name,
  lastName: r.last_name,
  firstNameAr: r.first_name_ar,
  lastNameAr: r.last_name_ar,
  phone: r.phone,
  status: r.status,
  hireDate: r.hire_date,
  exitDate: r.exit_date,
  position: r.position,
  branchId: r.branch_id,
  branchName: r.branch_name,
  departmentName: r.department_name,
  contractType: r.contract_type,
  userLabel: r.user_label,
  isDistributor: r.is_distributor,
});

/** Soldes de congés de l'année (types payés : droits − pris). */
export async function leaveBalances(db: Db, employeeId: string, year: number): Promise<Hr.LeaveBalance[]> {
  const r = await sql<{ id: string; code: string; name: string; is_paid: boolean; entitled: string; taken: string }>`
    SELECT t.id, t.code, t.name, t.is_paid, coalesce(b.entitled, 0)::text AS entitled, coalesce(b.taken, 0)::text AS taken
    FROM hr.leave_types t LEFT JOIN hr.leave_balances b ON b.leave_type_id = t.id AND b.employee_id = ${employeeId}::uuid AND b.year = ${year}
    WHERE t.is_paid OR b.employee_id IS NOT NULL ORDER BY t.name`.execute(db);
  return r.rows.map((b) => ({
    leaveTypeId: b.id,
    code: b.code,
    name: b.name,
    isPaid: b.is_paid,
    year,
    entitled: new Decimal(b.entitled).toFixed(1),
    taken: new Decimal(b.taken).toFixed(1),
    remaining: new Decimal(b.entitled).minus(b.taken).toFixed(1),
  }));
}

function addDays(date: string, n: number) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
