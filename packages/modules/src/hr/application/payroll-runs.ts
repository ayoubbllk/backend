import { Injectable } from '@nestjs/common';
import type { Payroll } from '@erp/contracts';
import { AppError, Decimal, Money, type RequestContext, requireUserId } from '@erp/kernel';
import { sql } from 'kysely';
import { FinanceApi } from '../../finance';
import { assertAllowedInBranch, decodeCursor, encodeCursor, notFound, type TxContext, UnitOfWork } from '../../platform';
import { advanceInstallment, computePayslip, type OvertimeKind, type PayItem } from '../domain/payroll-engine';
import { ensureComponents } from './payroll-rules';
import { assertAnyInBranch, HR, PAYROLL_READ, userLabel, workingDays } from './shared';

type Db = Pick<TxContext, 'db'>['db'];
type RunStatus = Payroll.RunSummary['status'];

/**
 * Lots de paie : DRAFT → CALCULATED → UNDER_REVIEW → APPROVED → CLOSED → PAID (transitions
 * contrôlées par la base). Préparation et calcul par la paie, approbation et clôture par une
 * autre personne (payroll.approve), versement par la trésorerie (payroll.pay). À la clôture,
 * les bulletins sont figés (snapshot, trigger de la base) et les avances sont remboursées.
 */
@Injectable()
export class PayrollRuns {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly finance: FinanceApi,
  ) {}

  list(ctx: RequestContext, query: { year?: number; status?: RunStatus; cursor?: string; limit: number }): Promise<{ items: Payroll.RunSummary[]; nextCursor: string | null }> {
    return this.uow.read(
      ctx,
      async (db) => {
        const sets = PAYROLL_READ.map((p) => ctx.grants.branchesFor(p));
        const all = sets.includes('*');
        const branches = all ? [] : [...new Set(sets.flatMap((s) => s as readonly string[]))];
        if (!all && !branches.length) return { items: [], nextCursor: null };
        const after = decodeCursor(query.cursor, 2);
        const rows = await sql<RunRow & { k: string }>`
          SELECT ${runColumns}, r.created_at::text AS k
          FROM hr.payroll_runs r JOIN hr.payroll_periods p ON p.id = r.period_id JOIN hr.payroll_rule_sets rs ON rs.id = r.rule_set_id
          WHERE true ${all ? sql`` : sql`AND r.branch_id = ANY(${branches}::uuid[])`}
            ${query.year ? sql`AND p.year = ${query.year}` : sql``}
            ${query.status ? sql`AND r.status = ${query.status}` : sql``}
            ${after ? sql`AND (r.created_at, r.id) < (${after[0]}::timestamptz, ${after[1]}::uuid)` : sql``}
          ORDER BY p.year DESC, p.month DESC, r.created_at DESC, r.id DESC LIMIT ${query.limit + 1}`.execute(db);
        const page = rows.rows.slice(0, query.limit);
        const last = page[page.length - 1];
        return { items: page.map(toSummary), nextCursor: rows.rows.length > query.limit && last ? encodeCursor([last.k, last.id]) : null };
      },
      HR,
    );
  }

  get(ctx: RequestContext, id: string): Promise<Payroll.RunDetail> {
    return this.uow.read(ctx, (db) => this.detail(db, ctx, id), HR);
  }

  create(ctx: RequestContext, body: { period: string; branchId: string | null; ruleSetId?: string }): Promise<Payroll.RunDetail> {
    const userId = requireUserId(ctx);
    return this.uow.run(ctx, { ...HR, reason: `Lot de paie ${body.period}` }, async (tx) => {
      assertAllowedInBranch(ctx, 'payroll.prepare', body.branchId);
      const [year, month] = body.period.split('-').map(Number) as [number, number];
      const first = `${body.period}-01`;
      if (body.period > new Date().toISOString().slice(0, 7)) throw new AppError('BUSINESS_RULE_VIOLATED', 'Période future : la paie se prépare au plus tôt le mois même');
      const ruleSetId = await this.pickRuleSet(tx.db, ctx, first, body.ruleSetId);
      await sql`INSERT INTO hr.payroll_periods (company_id, year, month) VALUES (${ctx.companyId}::uuid, ${year}, ${month}) ON CONFLICT (company_id, year, month) DO NOTHING`.execute(tx.db);
      const period = (await sql<{ id: string; status: string }>`SELECT id, status FROM hr.payroll_periods WHERE company_id = ${ctx.companyId}::uuid AND year = ${year} AND month = ${month}`.execute(tx.db)).rows[0]!;
      if (period.status !== 'OPEN') throw new AppError('BUSINESS_RULE_VIOLATED', 'Période de paie fermée');
      const dup = await sql`SELECT 1 FROM hr.payroll_runs WHERE period_id = ${period.id}::uuid AND branch_id IS NOT DISTINCT FROM ${body.branchId}::uuid`.execute(tx.db);
      if (dup.rows.length) throw new AppError('CONFLICT', 'Un lot existe déjà pour cette période et ce périmètre');
      const r = await sql<{ id: string }>`
        INSERT INTO hr.payroll_runs (period_id, branch_id, rule_set_id, prepared_by)
        VALUES (${period.id}::uuid, ${body.branchId}::uuid, ${ruleSetId}::uuid, ${userId}::uuid) RETURNING id`.execute(tx.db);
      return this.detail(tx.db, ctx, r.rows[0]!.id);
    });
  }

  remove(ctx: RequestContext, id: string): Promise<void> {
    return this.uow.run(ctx, { ...HR, reason: 'Suppression d’un lot de paie non soumis' }, async (tx) => {
      const run = await this.lock(tx.db, ctx, id, ['payroll.prepare']);
      if (run.status !== 'DRAFT' && run.status !== 'CALCULATED') throw new AppError('INVALID_TRANSITION', 'Seul un lot non soumis se supprime', { status: run.status });
      await sql`DELETE FROM hr.payslips WHERE run_id = ${id}::uuid`.execute(tx.db);
      await sql`DELETE FROM hr.payroll_runs WHERE id = ${id}::uuid`.execute(tx.db);
    });
  }

  /** Calcul (ou recalcul) de tous les bulletins du lot. */
  calculate(ctx: RequestContext, id: string): Promise<Payroll.RunDetail> {
    return this.uow.run(ctx, { ...HR, reason: 'Calcul de la paie' }, async (tx) => {
      const run = await this.lock(tx.db, ctx, id, ['payroll.calculate']);
      if (run.status !== 'DRAFT' && run.status !== 'CALCULATED') throw new AppError('INVALID_TRANSITION', 'Lot soumis : le renvoyer en calcul d’abord', { status: run.status });
      const rules = (await sql<{ params: Payroll.RuleSetParams; approved_by: string | null; code: string; version: number }>`
        SELECT params, approved_by, code, version FROM hr.payroll_rule_sets WHERE id = ${run.rule_set_id}::uuid`.execute(tx.db)).rows[0]!;
      if (!rules.approved_by) throw new AppError('BUSINESS_RULE_VIOLATED', 'Jeu de règles non approuvé');
      await ensureComponents(tx.db, ctx, rules.params);
      const componentIds = new Map(
        (await sql<{ id: string; code: string }>`SELECT id, code FROM hr.salary_components WHERE company_id = ${ctx.companyId}::uuid`.execute(tx.db)).rows.map((c) => [c.code, c.id]),
      );

      const ps = `${run.period}-01`;
      const pe = lastDay(run.period);
      const periodDays = workingDays(ps, pe);
      const staff = (
        await sql<StaffRow>`
          SELECT e.id, e.matricule, e.last_name || ' ' || e.first_name AS name, e.hire_date::text, c.base_salary::text AS base, c.position,
                 greatest(w.c_from, ${ps}::date)::text AS w_from, least(w.c_to, ${pe}::date)::text AS w_to, asg.branch_id, b.name AS branch_name
          FROM hr.employees e
          JOIN LATERAL (
            SELECT base_salary, position FROM hr.employee_contracts x
            WHERE x.employee_id = e.id AND x.status <> 'DRAFT' AND x.start_date <= ${pe}::date AND coalesce(x.end_date, ${pe}::date) >= ${ps}::date
            ORDER BY x.start_date DESC LIMIT 1) c ON true
          JOIN LATERAL (
            SELECT min(x.start_date) AS c_from, max(coalesce(x.end_date, ${pe}::date)) AS c_to FROM hr.employee_contracts x
            WHERE x.employee_id = e.id AND x.status <> 'DRAFT' AND x.start_date <= ${pe}::date AND coalesce(x.end_date, ${pe}::date) >= ${ps}::date) w ON true
          LEFT JOIN LATERAL (
            SELECT a.branch_id FROM hr.employee_assignments a
            WHERE a.employee_id = e.id AND a.validity && daterange(${ps}::date, ${pe}::date, '[]')
            ORDER BY lower(a.validity) DESC LIMIT 1) asg ON true
          LEFT JOIN core.branches b ON b.id = asg.branch_id
          WHERE e.company_id = ${ctx.companyId}::uuid
            ${run.branch_id ? sql`AND asg.branch_id = ${run.branch_id}::uuid` : sql``}
            AND NOT EXISTS (
              SELECT 1 FROM hr.payslips s JOIN hr.payroll_runs o ON o.id = s.run_id
              WHERE s.employee_id = e.id AND o.period_id = ${run.period_id}::uuid AND o.id <> ${id}::uuid)
          ORDER BY e.last_name, e.first_name`.execute(tx.db)
      ).rows;
      const ids = staff.map((s) => s.id);

      const absences = await sql<{ employee_id: string; work_date: string }>`
        SELECT a.employee_id, a.work_date::text FROM hr.attendance_records a
        WHERE a.employee_id = ANY(${ids}::uuid[]) AND a.status = 'ABSENT' AND a.work_date BETWEEN ${ps}::date AND ${pe}::date
          AND extract(isodow FROM a.work_date) NOT IN (5, 6)
          AND NOT EXISTS (SELECT 1 FROM hr.leave_requests l WHERE l.employee_id = a.employee_id AND l.status = 'APPROVED' AND l.period @> a.work_date)`.execute(tx.db);
      const unpaidLeaves = await sql<{ employee_id: string; from: string; to: string; days: string }>`
        SELECT l.employee_id, lower(l.period)::text AS from, (upper(l.period) - 1)::text AS to, l.days::text
        FROM hr.leave_requests l JOIN hr.leave_types t ON t.id = l.leave_type_id
        WHERE l.employee_id = ANY(${ids}::uuid[]) AND l.status = 'APPROVED' AND NOT t.is_paid AND l.period && daterange(${ps}::date, ${pe}::date, '[]')`.execute(tx.db);
      const overtime = await sql<{ employee_id: string; rate_type: OvertimeKind; hours: string }>`
        SELECT employee_id, rate_type, sum(hours)::text AS hours FROM hr.overtime_records
        WHERE employee_id = ANY(${ids}::uuid[]) AND approved_by IS NOT NULL AND work_date BETWEEN ${ps}::date AND ${pe}::date
        GROUP BY employee_id, rate_type ORDER BY rate_type`.execute(tx.db);
      const items = await sql<{ employee_id: string; code: string; name: string; type: PayItem['type']; is_taxable: boolean; is_contributable: boolean; amount: string | null; rate: string | null }>`
        SELECT i.employee_id, c.code, c.name, c.type, c.is_taxable, c.is_contributable, i.amount::text, i.rate::text
        FROM hr.employee_salary_items i JOIN hr.salary_components c ON c.id = i.component_id
        WHERE i.employee_id = ANY(${ids}::uuid[]) AND i.validity && daterange(${ps}::date, ${pe}::date, '[]') ORDER BY c.code`.execute(tx.db);
      const advances = await sql<{ id: string; employee_id: string; plan: Array<{ month: string; amount: string }>; remaining: string }>`
        SELECT id, employee_id, plan, remaining::text FROM hr.employee_advances
        WHERE employee_id = ANY(${ids}::uuid[]) AND status IN ('PAID', 'REPAYING') AND remaining > 0 ORDER BY granted_at`.execute(tx.db);

      await sql`DELETE FROM hr.payslips WHERE run_id = ${id}::uuid`.execute(tx.db);
      const failures: string[] = [];
      for (const s of staff) {
        const unpaid = new Decimal(absences.rows.filter((a) => a.employee_id === s.id && a.work_date >= s.w_from && a.work_date <= s.w_to).length).plus(
          unpaidLeaves.rows
            .filter((l) => l.employee_id === s.id)
            .reduce((n, l) => {
              const from = l.from > s.w_from ? l.from : s.w_from;
              const to = l.to < s.w_to ? l.to : s.w_to;
              if (from > to) return n;
              return n.plus(l.from >= ps && l.to <= pe ? l.days : workingDays(from, to));
            }, new Decimal(0)),
        );
        const due = advances.rows.filter((a) => a.employee_id === s.id).map((a) => ({ id: a.id, amount: advanceInstallment(a.plan, Money.of(a.remaining), run.period) }));
        let result;
        try {
          result = computePayslip(rules.params, {
            baseSalary: Money.of(s.base),
            workedDays: workingDays(s.w_from, s.w_to),
            periodDays,
            unpaidDays: unpaid,
            overtime: overtime.rows.filter((o) => o.employee_id === s.id).map((o) => ({ kind: o.rate_type, hours: new Decimal(o.hours) })),
            items: items.rows.filter((i) => i.employee_id === s.id).map((i) => ({ code: i.code, name: i.name, type: i.type, isTaxable: i.is_taxable, isContributable: i.is_contributable, amount: i.amount, rate: i.rate })),
            advance: Money.sum(due.map((d) => d.amount)),
          });
        } catch (error) {
          if (error instanceof AppError) {
            failures.push(`${s.matricule} ${s.name} : ${error.message}`);
            continue;
          }
          throw error;
        }
        // La retenue (éventuellement bornée au net) se répartit sur les avances dans l'ordre d'octroi.
        let left = result.advance;
        const applied = due.map((d) => {
          const amount = d.amount.min(left);
          left = left.sub(amount);
          return { id: d.id, amount: amount.toString() };
        }).filter((d) => Money.of(d.amount).isPositive());
        const overtimeHours = overtime.rows.filter((o) => o.employee_id === s.id).reduce((n, o) => n.plus(o.hours), new Decimal(0));
        const snapshot = {
          employee: { id: s.id, matricule: s.matricule, name: s.name, position: s.position, branchName: s.branch_name, hireDate: s.hire_date },
          period: run.period,
          ruleSet: { code: rules.code, version: rules.version },
          inputs: { baseSalary: Money.of(s.base).toString(), workedDays: workingDays(s.w_from, s.w_to), periodDays, unpaidDays: unpaid.toString(), overtimeHours: overtimeHours.toString() },
          lines: result.lines.map((l) => ({ code: l.code, name: l.name, type: l.type, base: l.base?.toString() ?? null, rate: l.rate?.toString() ?? null, amount: l.amount.toString() })),
          totals: {
            gross: result.gross.toString(),
            taxableBase: result.taxableBase.toString(),
            employeeContrib: result.employeeContrib.toString(),
            incomeTax: result.incomeTax.toString(),
            otherDeductions: result.otherDeductions.toString(),
            advance: result.advance.toString(),
            netPay: result.netPay.toString(),
            employerCost: result.employerCost.toString(),
          },
          advances: applied,
          warnings: result.warnings,
        };
        const slip = await sql<{ id: string }>`
          INSERT INTO hr.payslips (run_id, employee_id, gross, taxable_base, employee_contrib, income_tax, net_pay, employer_cost, snapshot, status)
          VALUES (${id}::uuid, ${s.id}::uuid, ${result.gross.toString()}::numeric, ${result.taxableBase.toString()}::numeric, ${result.employeeContrib.toString()}::numeric,
                  ${result.incomeTax.toString()}::numeric, ${result.netPay.toString()}::numeric, ${result.employerCost.toString()}::numeric, ${JSON.stringify(snapshot)}::jsonb, 'CALCULATED')
          RETURNING id`.execute(tx.db);
        for (const [sort, l] of result.lines.entries()) {
          const componentId = componentIds.get(l.code);
          if (!componentId) throw new AppError('CONFIG_MISSING', `Rubrique ${l.code} absente`);
          await sql`
            INSERT INTO hr.payslip_lines (payslip_id, component_id, base, rate, amount, sort)
            VALUES (${slip.rows[0]!.id}::uuid, ${componentId}::uuid, ${l.base?.toString() ?? null}::numeric, ${l.rate?.toDecimalPlaces(4).toString() ?? null}::numeric, ${l.amount.toString()}::numeric, ${sort})`.execute(tx.db);
        }
      }
      if (failures.length) throw new AppError('BUSINESS_RULE_VIOLATED', `Calcul impossible : ${failures.join(' ; ')}`);
      if (!staff.length) throw new AppError('BUSINESS_RULE_VIOLATED', 'Aucun salarié sous contrat sur la période et le périmètre du lot');
      if (run.status === 'DRAFT') await sql`UPDATE hr.payroll_runs SET status = 'CALCULATED' WHERE id = ${id}::uuid`.execute(tx.db);
      else await this.trace(tx, id, 'RECALCULATED', null, { headcount: staff.length });
      return this.detail(tx.db, ctx, id);
    });
  }

  action(ctx: RequestContext, id: string, action: 'submit' | 'return' | 'approve' | 'reopen' | 'close', reason?: string): Promise<Payroll.RunDetail> {
    const userId = requireUserId(ctx);
    const spec = ACTIONS[action];
    // La route admet plusieurs permissions : chaque action exige la sienne (403 si absente partout).
    const owned = spec.permissions.some((p) => {
      const branches = ctx.grants.branchesFor(p);
      return branches === '*' || branches.length > 0;
    });
    if (!owned) throw new AppError('FORBIDDEN');
    if (spec.reasonRequired && !reason) throw new AppError('VALIDATION_FAILED', 'Motif obligatoire', { field: 'reason' });
    return this.uow.run(ctx, { ...HR, reason: reason ?? spec.label }, async (tx) => {
      const run = await this.lock(tx.db, ctx, id, spec.permissions);
      if (run.status !== spec.from) throw new AppError('INVALID_TRANSITION', undefined, { status: run.status });
      if (action === 'approve') {
        // Séparation des tâches : ni le préparateur ni celui qui a calculé n'approuvent.
        const calculated = await sql`SELECT 1 FROM hr.payslips WHERE run_id = ${id}::uuid AND created_by = ${userId}::uuid LIMIT 1`.execute(tx.db);
        if (run.prepared_by === userId || calculated.rows.length) throw new AppError('SEGREGATION_OF_DUTIES');
        await sql`UPDATE hr.payroll_runs SET status = 'APPROVED', approved_by = ${userId}::uuid WHERE id = ${id}::uuid`.execute(tx.db);
      } else if (action === 'reopen') {
        await sql`UPDATE hr.payroll_runs SET status = 'UNDER_REVIEW', approved_by = NULL WHERE id = ${id}::uuid`.execute(tx.db);
      } else if (action === 'close') {
        await this.close(tx, id);
      } else {
        await sql`UPDATE hr.payroll_runs SET status = ${spec.to} WHERE id = ${id}::uuid`.execute(tx.db);
      }
      return this.detail(tx.db, ctx, id);
    });
  }

  /** Clôture : bulletins figés, avances remboursées (REPAYING, SETTLED une fois soldées). */
  private async close(tx: TxContext, id: string) {
    const slips = await sql<{ id: string; advances: Array<{ id: string; amount: string }> | null }>`
      SELECT id, snapshot->'advances' AS advances FROM hr.payslips WHERE run_id = ${id}::uuid`.execute(tx.db);
    if (!slips.rows.length) throw new AppError('BUSINESS_RULE_VIOLATED', 'Lot sans bulletin');
    for (const s of slips.rows) {
      for (const a of s.advances ?? []) {
        const r = await sql<{ remaining: string }>`
          UPDATE hr.employee_advances SET remaining = remaining - ${a.amount}::numeric,
            status = CASE WHEN remaining - ${a.amount}::numeric = 0 THEN 'SETTLED' ELSE 'REPAYING' END
          WHERE id = ${a.id}::uuid AND status IN ('PAID', 'REPAYING') AND remaining >= ${a.amount}::numeric RETURNING remaining::text`.execute(tx.db);
        if (!r.rows.length) throw new AppError('CONFLICT', 'Une avance a changé depuis le calcul : renvoyer le lot en calcul');
      }
    }
    await sql`UPDATE hr.payslips SET status = 'FINAL' WHERE run_id = ${id}::uuid`.execute(tx.db);
    await sql`UPDATE hr.payroll_runs SET status = 'CLOSED', closed_at = now() WHERE id = ${id}::uuid`.execute(tx.db);
  }

  /** Versement des salaires : un paiement par bulletin (net positif), affecté au bulletin. */
  pay(ctx: RequestContext, id: string, body: { cashAccountId: string; method: 'CASH' | 'CHEQUE' | 'TRANSFER' }, idempotencyKey: string): Promise<Payroll.RunDetail> {
    return this.uow.run(ctx, { ...HR, reason: 'Versement des salaires', idempotency: { key: idempotencyKey, scope: 'hr.payroll.pay', request: { id, body } } }, async (tx) => {
      const run = await this.lock(tx.db, ctx, id, ['payroll.pay']);
      if (run.status !== 'CLOSED') throw new AppError('INVALID_TRANSITION', 'Seul un lot clôturé se verse', { status: run.status });
      const account = await this.finance.account(tx, body.cashAccountId);
      if (!account) throw new AppError('INVALID_REFERENCE', undefined, { field: 'cashAccountId' });
      assertAllowedInBranch(ctx, 'payroll.pay', account.branch_id);
      if (body.method === 'CASH' && account.type === 'BANK') throw new AppError('BUSINESS_RULE_VIOLATED', 'Espèces : choisir un coffre');
      if (body.method !== 'CASH' && account.type !== 'BANK') throw new AppError('BUSINESS_RULE_VIOLATED', 'Chèque ou virement : choisir un compte bancaire');
      const slips = await sql<{ id: string; employee_id: string; net_pay: string; matricule: string }>`
        SELECT s.id, s.employee_id, s.net_pay::text, e.matricule FROM hr.payslips s JOIN hr.employees e ON e.id = s.employee_id
        WHERE s.run_id = ${id}::uuid AND s.status = 'FINAL' ORDER BY e.matricule`.execute(tx.db);
      let total = Money.zero();
      for (const s of slips.rows) {
        const net = Money.of(s.net_pay);
        if (net.isPositive()) {
          await this.finance.recordEmployeePayment(tx, {
            employeeId: s.employee_id,
            cashAccountId: account.id,
            method: body.method,
            reference: `Paie ${run.period} ${s.matricule}`,
            amount: net,
            idempotencyKey: `payslip:${s.id}`,
            payslipId: s.id,
          });
          total = total.add(net);
        }
        await sql`UPDATE hr.payslips SET status = 'PAID' WHERE id = ${s.id}::uuid`.execute(tx.db);
      }
      await sql`UPDATE hr.payroll_runs SET status = 'PAID' WHERE id = ${id}::uuid`.execute(tx.db);
      await this.trace(tx, id, 'PAID_OUT', 'Salaires versés', { total: total.toString(), payslips: slips.rows.length, cashAccountId: account.id });
      return this.detail(tx.db, ctx, id);
    });
  }

  payslip(ctx: RequestContext, id: string): Promise<Payroll.PayslipDetail> {
    return this.uow.read(
      ctx,
      async (db) => {
        const s = (
          await sql<{ id: string; run_id: string; status: Payroll.PayslipDetail['status']; run_status: RunStatus; branch_id: string | null; snapshot: Snapshot; payment_number: string | null }>`
            SELECT s.id, s.run_id, s.status, r.status AS run_status, r.branch_id, s.snapshot,
                   (SELECT p.number FROM finance.payment_allocations a JOIN finance.payments p ON p.id = a.payment_id WHERE a.payslip_id = s.id LIMIT 1) AS payment_number
            FROM hr.payslips s JOIN hr.payroll_runs r ON r.id = s.run_id WHERE s.id = ${id}::uuid`.execute(db)
        ).rows[0];
        if (!s) throw notFound('payslip');
        assertAnyInBranch(ctx, PAYROLL_READ, s.branch_id);
        const snap = s.snapshot;
        return {
          id: s.id,
          runId: s.run_id,
          period: snap.period,
          status: s.status,
          runStatus: s.run_status,
          ruleSet: snap.ruleSet,
          employee: snap.employee,
          inputs: snap.inputs,
          lines: snap.lines,
          ...snap.totals,
          warnings: snap.warnings,
          paymentNumber: s.payment_number,
        };
      },
      HR,
    );
  }

  // ------------------------------------------------------------ interne

  private async pickRuleSet(db: Db, ctx: RequestContext, first: string, ruleSetId?: string): Promise<string> {
    const rows = await sql<{ id: string; code: string }>`
      SELECT id, code FROM hr.payroll_rule_sets
      WHERE company_id = ${ctx.companyId}::uuid AND approved_by IS NOT NULL
        AND effective_from <= ${first}::date AND (effective_to IS NULL OR effective_to >= ${first}::date)
        ${ruleSetId ? sql`AND id = ${ruleSetId}::uuid` : sql``}`.execute(db);
    if (ruleSetId && !rows.rows.length) throw new AppError('BUSINESS_RULE_VIOLATED', 'Jeu de règles non approuvé ou hors de sa période de validité');
    if (!rows.rows.length) throw new AppError('CONFIG_MISSING', `Aucun jeu de règles de paie approuvé en vigueur au ${first}`);
    if (rows.rows.length > 1) throw new AppError('BUSINESS_RULE_VIOLATED', `Plusieurs jeux de règles en vigueur (${rows.rows.map((r) => r.code).join(', ')}) : en choisir un`);
    return rows.rows[0]!.id;
  }

  private async lock(db: Db, ctx: RequestContext, id: string, permissions: readonly string[]) {
    const r = (
      await sql<{ id: string; status: RunStatus; branch_id: string | null; prepared_by: string; rule_set_id: string; period_id: string; period: string }>`
        SELECT r.id, r.status, r.branch_id, r.prepared_by, r.rule_set_id, r.period_id, p.year || '-' || lpad(p.month::text, 2, '0') AS period
        FROM hr.payroll_runs r JOIN hr.payroll_periods p ON p.id = r.period_id WHERE r.id = ${id}::uuid FOR UPDATE OF r`.execute(db)
    ).rows[0];
    if (!r) throw notFound('payroll_run');
    assertAnyInBranch(ctx, permissions, r.branch_id);
    return r;
  }

  private async trace(tx: TxContext, id: string, event: string, reason: string | null, values: Record<string, unknown>) {
    await sql`
      INSERT INTO audit.audit_logs (occurred_at, company_id, user_id, action, entity_type, entity_id, new_values, reason, request_id)
      VALUES (now(), ${tx.ctx.companyId}::uuid, ${requireUserId(tx.ctx)}::uuid, 'CUSTOM', 'hr.payroll_runs', ${id}::uuid,
              ${JSON.stringify({ event, ...values })}::jsonb, ${reason}, ${tx.ctx.requestId}::uuid)`.execute(tx.db);
  }

  private async detail(db: Db, ctx: RequestContext, id: string): Promise<Payroll.RunDetail> {
    const run = (
      await sql<RunRow>`
        SELECT ${runColumns} FROM hr.payroll_runs r JOIN hr.payroll_periods p ON p.id = r.period_id JOIN hr.payroll_rule_sets rs ON rs.id = r.rule_set_id
        WHERE r.id = ${id}::uuid`.execute(db)
    ).rows[0];
    if (!run) throw notFound('payroll_run');
    assertAnyInBranch(ctx, PAYROLL_READ, run.branch_id);
    const slips = await sql<{ id: string; employee_id: string; matricule: string; name: string; status: Payroll.PayslipRow['status']; snapshot: Snapshot; payment_number: string | null }>`
      SELECT s.id, s.employee_id, e.matricule, e.last_name || ' ' || e.first_name AS name, s.status, s.snapshot,
             (SELECT p.number FROM finance.payment_allocations a JOIN finance.payments p ON p.id = a.payment_id WHERE a.payslip_id = s.id LIMIT 1) AS payment_number
      FROM hr.payslips s JOIN hr.employees e ON e.id = s.employee_id WHERE s.run_id = ${id}::uuid ORDER BY e.last_name, e.first_name`.execute(db);
    const history = await sql<{ at: Date; user: string | null; action: string; status: string | null; event: string | null; reason: string | null }>`
      SELECT l.occurred_at AS at, ${userLabel('l.user_id')} AS user, l.action, l.new_values->>'status' AS status, l.new_values->>'event' AS event, l.reason
      FROM audit.audit_logs l
      WHERE l.entity_type = 'hr.payroll_runs' AND l.entity_id = ${id}::uuid
        AND (l.action = 'INSERT' OR l.action = 'CUSTOM' OR l.new_values ? 'status')
      ORDER BY l.occurred_at, l.id`.execute(db);
    const payslips: Payroll.PayslipRow[] = slips.rows.map((s) => ({
      id: s.id,
      employeeId: s.employee_id,
      matricule: s.matricule,
      name: s.name,
      position: s.snapshot.employee.position,
      gross: s.snapshot.totals.gross,
      employeeContrib: s.snapshot.totals.employeeContrib,
      incomeTax: s.snapshot.totals.incomeTax,
      advance: s.snapshot.totals.advance,
      netPay: s.snapshot.totals.netPay,
      employerCost: s.snapshot.totals.employerCost,
      status: s.status,
      warnings: s.snapshot.warnings,
      paymentNumber: s.payment_number,
    }));
    const sum = (k: keyof Snapshot['totals']) => Money.sum(slips.rows.map((s) => Money.of(s.snapshot.totals[k]))).toString();
    return {
      ...toSummary(run),
      totals: { gross: sum('gross'), employeeContrib: sum('employeeContrib'), incomeTax: sum('incomeTax'), advances: sum('advance'), netPay: sum('netPay'), employerCost: sum('employerCost') },
      payslips,
      history: history.rows.map((h) => ({
        at: new Date(h.at).toISOString(),
        user: h.user,
        action: h.action === 'INSERT' ? 'CREATED' : (h.event ?? h.status ?? h.action),
        reason: h.reason && !SYSTEM_REASONS.has(h.reason) && !h.reason.startsWith('Lot de paie ') ? h.reason : null,
      })),
    };
  }
}

const ACTIONS: Record<'submit' | 'return' | 'approve' | 'reopen' | 'close', { from: RunStatus; to: RunStatus; permissions: string[]; reasonRequired: boolean; label: string }> = {
  submit: { from: 'CALCULATED', to: 'UNDER_REVIEW', permissions: ['payroll.prepare', 'payroll.calculate'], reasonRequired: false, label: 'Lot soumis à approbation' },
  return: { from: 'UNDER_REVIEW', to: 'CALCULATED', permissions: ['payroll.approve'], reasonRequired: true, label: 'Lot renvoyé en calcul' },
  approve: { from: 'UNDER_REVIEW', to: 'APPROVED', permissions: ['payroll.approve'], reasonRequired: false, label: 'Lot approuvé' },
  reopen: { from: 'APPROVED', to: 'UNDER_REVIEW', permissions: ['payroll.approve'], reasonRequired: true, label: 'Approbation retirée' },
  close: { from: 'APPROVED', to: 'CLOSED', permissions: ['payroll.approve'], reasonRequired: false, label: 'Lot clôturé, bulletins figés' },
};

/** Motifs posés par le système : l'historique n'affiche que ceux saisis par une personne. */
const SYSTEM_REASONS = new Set([...Object.values(ACTIONS).map((a) => a.label), 'Calcul de la paie', 'Versement des salaires', 'Salaires versés']);

const lastDay = (period: string) => {
  const [y, m] = period.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
};

interface StaffRow {
  id: string; matricule: string; name: string; hire_date: string; base: string; position: string | null; w_from: string; w_to: string; branch_id: string | null; branch_name: string | null;
}

interface Snapshot {
  employee: Payroll.PayslipDetail['employee'];
  period: string;
  ruleSet: { code: string; version: number };
  inputs: Payroll.PayslipDetail['inputs'];
  lines: Payroll.PayslipDetail['lines'];
  totals: { gross: string; taxableBase: string; employeeContrib: string; incomeTax: string; otherDeductions: string; advance: string; netPay: string; employerCost: string };
  advances: Array<{ id: string; amount: string }>;
  warnings: string[];
}

const runColumns = sql`
  r.id, p.year, p.month, r.branch_id, (SELECT b.name FROM core.branches b WHERE b.id = r.branch_id) AS branch_name, r.status,
  rs.id AS rule_set_id, rs.code AS rule_set_code, rs.version AS rule_set_version,
  r.prepared_by, ${userLabel('r.prepared_by')} AS prepared_name, ${userLabel('r.approved_by')} AS approved_name, r.closed_at, r.created_at,
  (SELECT count(*)::int FROM hr.payslips s WHERE s.run_id = r.id) AS headcount,
  (SELECT coalesce(sum(s.gross), 0)::text FROM hr.payslips s WHERE s.run_id = r.id) AS gross,
  (SELECT coalesce(sum(s.net_pay), 0)::text FROM hr.payslips s WHERE s.run_id = r.id) AS net_pay,
  (SELECT coalesce(sum(s.employer_cost), 0)::text FROM hr.payslips s WHERE s.run_id = r.id) AS employer_cost`;

interface RunRow {
  id: string; year: number; month: number; branch_id: string | null; branch_name: string | null; status: RunStatus;
  rule_set_id: string; rule_set_code: string; rule_set_version: number; prepared_by: string; prepared_name: string | null; approved_name: string | null;
  closed_at: Date | null; created_at: Date; headcount: number; gross: string; net_pay: string; employer_cost: string;
}

const toSummary = (r: RunRow): Payroll.RunSummary => ({
  id: r.id,
  period: `${r.year}-${String(r.month).padStart(2, '0')}`,
  branchId: r.branch_id,
  branchName: r.branch_name,
  status: r.status,
  ruleSet: { id: r.rule_set_id, code: r.rule_set_code, version: r.rule_set_version },
  preparedBy: r.prepared_by,
  preparedByName: r.prepared_name,
  approvedByName: r.approved_name,
  closedAt: r.closed_at ? new Date(r.closed_at).toISOString() : null,
  createdAt: new Date(r.created_at).toISOString(),
  headcount: r.headcount,
  gross: Money.of(r.gross).toString(),
  netPay: Money.of(r.net_pay).toString(),
  employerCost: Money.of(r.employer_cost).toString(),
});
