import { Injectable } from '@nestjs/common';
import type { Hr } from '@erp/contracts';
import { AppError, Decimal, type RequestContext, requireUserId } from '@erp/kernel';
import { sql } from 'kysely';
import { assertAllowedInBranch, decodeCursor, encodeCursor, notFound, type TxContext, UnitOfWork } from '../../platform';
import { anyScope, calendarDays, HR, loadEmployee, today, userLabel, workingDays } from './shared';

type Db = Pick<TxContext, 'db'>['db'];

/**
 * Temps de travail et absences : plannings types, feuille de présence par agence et
 * par jour (correction tracée), heures supplémentaires (validées par une autre
 * personne ; leur majoration vient des règles de paie), types et soldes de congés,
 * demandes de congé (circuit DRAFT → SUBMITTED → APPROVED/REJECTED contrôlé par la
 * base, pas de chevauchement, solde vérifié à l'approbation, approbateur ≠ demandeur).
 */
@Injectable()
export class TimeOff {
  constructor(private readonly uow: UnitOfWork) {}

  // -------------------------------------------------------------- plannings

  schedules(ctx: RequestContext) {
    return this.uow.read(
      ctx,
      async (db) => {
        const r = await sql<{ id: string; name: string; rules: { weeklyHours?: string; workDays?: number[]; start?: string; end?: string } }>`
          SELECT id, name, rules FROM hr.work_schedules ORDER BY name`.execute(db);
        return r.rows.map((s) => ({ id: s.id, name: s.name, weeklyHours: s.rules.weeklyHours ?? '0', workDays: s.rules.workDays ?? [], start: s.rules.start ?? null, end: s.rules.end ?? null }));
      },
      HR,
    );
  }

  createSchedule(ctx: RequestContext, body: { name: string; weeklyHours: string; workDays: number[]; start?: string; end?: string }) {
    return this.uow
      .run(ctx, { ...HR, reason: `Planning ${body.name}` }, async (tx) => {
        if (ctx.grants.branchesFor('hr.manage') !== '*') throw new AppError('FORBIDDEN', 'Plannings types : droit RH société');
        if (body.start && body.end && body.end <= body.start) throw new AppError('BUSINESS_RULE_VIOLATED', 'La fin précède le début');
        const dup = await sql`SELECT 1 FROM hr.work_schedules WHERE company_id = ${ctx.companyId}::uuid AND name = ${body.name}`.execute(tx.db);
        if (dup.rows.length) throw new AppError('CONFLICT', 'Planning déjà défini', { field: 'name' });
        const rules = { weeklyHours: body.weeklyHours, workDays: [...new Set(body.workDays)].sort(), ...(body.start ? { start: body.start } : {}), ...(body.end ? { end: body.end } : {}) };
        await sql`INSERT INTO hr.work_schedules (company_id, name, rules) VALUES (${ctx.companyId}::uuid, ${body.name}, ${JSON.stringify(rules)}::jsonb)`.execute(tx.db);
      })
      .then(() => this.schedules(ctx));
  }

  // -------------------------------------------------------------- présences

  attendance(ctx: RequestContext, query: { date: string; branchId: string }): Promise<Hr.AttendanceRow[]> {
    return this.uow.read(
      ctx,
      async (db) => {
        if (!ctx.grants.allows('attendance.manage', { branchId: query.branchId })) assertAllowedInBranch(ctx, 'hr.read', query.branchId);
        return this.sheet(db, query.date, query.branchId);
      },
      HR,
    );
  }

  saveAttendance(ctx: RequestContext, body: Hr.SaveAttendanceBody): Promise<Hr.AttendanceRow[]> {
    const userId = requireUserId(ctx);
    return this.uow.run(ctx, { ...HR, reason: `Présences du ${body.date}` }, async (tx) => {
      assertAllowedInBranch(ctx, 'attendance.manage', body.branchId);
      if (body.date > today()) throw new AppError('BUSINESS_RULE_VIOLATED', 'Pas de pointage pour une date future');
      const staff = new Set((await this.sheet(tx.db, body.date, body.branchId)).map((r) => r.employeeId));
      for (const row of body.rows) {
        if (!staff.has(row.employeeId)) throw new AppError('INVALID_REFERENCE', 'Salarié absent des effectifs de l’agence ce jour-là', { field: 'employeeId' });
        const present = row.status === 'PRESENT' || row.status === 'LATE';
        if (!present && (row.checkIn || row.checkOut)) throw new AppError('BUSINESS_RULE_VIOLATED', 'Heures de pointage réservées aux présents');
        if (row.checkIn && row.checkOut && row.checkOut <= row.checkIn) throw new AppError('BUSINESS_RULE_VIOLATED', 'La sortie précède l’entrée');
        const at = (t?: string) => (t ? sql`(${body.date}::date + ${t}::time) AT TIME ZONE 'Africa/Algiers'` : sql`NULL::timestamptz`);
        await sql`
          INSERT INTO hr.attendance_records AS r (employee_id, work_date, check_in, check_out, source, status)
          VALUES (${row.employeeId}::uuid, ${body.date}::date, ${at(row.checkIn)}, ${at(row.checkOut)}, 'MANUAL', ${row.status})
          ON CONFLICT (employee_id, work_date) DO UPDATE
            SET check_in = EXCLUDED.check_in, check_out = EXCLUDED.check_out, status = EXCLUDED.status,
                corrected_by = CASE WHEN (r.status, r.check_in, r.check_out) IS DISTINCT FROM (EXCLUDED.status, EXCLUDED.check_in, EXCLUDED.check_out)
                                    THEN ${userId}::uuid ELSE r.corrected_by END`.execute(tx.db);
      }
      return this.sheet(tx.db, body.date, body.branchId);
    });
  }

  private async sheet(db: Db, date: string, branchId: string): Promise<Hr.AttendanceRow[]> {
    const r = await sql<{
      id: string; matricule: string; name: string; position: string; record_id: string | null; status: Hr.AttendanceRow['status']; check_in: string | null; check_out: string | null;
      source: string | null; corrected: boolean; on_leave: boolean;
    }>`
      SELECT e.id, e.matricule, e.last_name || ' ' || e.first_name AS name, a.position, r.id AS record_id, r.status,
             to_char(r.check_in AT TIME ZONE 'Africa/Algiers', 'HH24:MI') AS check_in, to_char(r.check_out AT TIME ZONE 'Africa/Algiers', 'HH24:MI') AS check_out,
             r.source, r.corrected_by IS NOT NULL AS corrected,
             EXISTS (SELECT 1 FROM hr.leave_requests l WHERE l.employee_id = e.id AND l.status = 'APPROVED' AND l.period @> ${date}::date) AS on_leave
      FROM hr.employees e
      JOIN hr.employee_assignments a ON a.employee_id = e.id AND a.validity @> ${date}::date AND a.branch_id = ${branchId}::uuid
      LEFT JOIN hr.attendance_records r ON r.employee_id = e.id AND r.work_date = ${date}::date
      WHERE e.hire_date <= ${date}::date AND (e.exit_date IS NULL OR e.exit_date >= ${date}::date)
      ORDER BY 3`.execute(db);
    return r.rows.map((x) => ({
      employeeId: x.id,
      matricule: x.matricule,
      name: x.name,
      position: x.position,
      recordId: x.record_id,
      status: x.status,
      checkIn: x.check_in,
      checkOut: x.check_out,
      source: x.source,
      corrected: x.corrected,
      onApprovedLeave: x.on_leave,
    }));
  }

  // -------------------------------------------------------------- heures supplémentaires

  overtime(ctx: RequestContext, query: { month: string; status?: 'PENDING' | 'APPROVED' }) {
    return this.uow.read(
      ctx,
      async (db) => {
        const scope = anyScope(ctx, ['hr.read', 'attendance.manage']);
        if (scope === null) return [];
        const r = await sql<{
          id: string; employee_id: string; name: string; matricule: string; work_date: string; hours: string; rate_type: Hr.Overtime['rateType']; created_by: string | null;
          created_name: string | null; approved_name: string | null;
        }>`
          SELECT o.id, o.employee_id, e.last_name || ' ' || e.first_name AS name, e.matricule, o.work_date::text, o.hours::text, o.rate_type, o.created_by,
                 ${userLabel('o.created_by')} AS created_name, ${userLabel('o.approved_by')} AS approved_name
          FROM hr.overtime_records o JOIN hr.employees e ON e.id = o.employee_id
          WHERE o.work_date >= ${`${query.month}-01`}::date AND o.work_date < (${`${query.month}-01`}::date + interval '1 month') ${scope}
            ${query.status === 'PENDING' ? sql`AND o.approved_by IS NULL` : query.status === 'APPROVED' ? sql`AND o.approved_by IS NOT NULL` : sql``}
          ORDER BY o.work_date DESC, 3`.execute(db);
        return r.rows.map((o) => ({
          id: o.id,
          employeeId: o.employee_id,
          employeeName: o.name,
          matricule: o.matricule,
          workDate: o.work_date,
          hours: new Decimal(o.hours).toFixed(2),
          rateType: o.rate_type,
          createdBy: o.created_by,
          createdByName: o.created_name,
          approvedByName: o.approved_name,
        }));
      },
      HR,
    );
  }

  recordOvertime(ctx: RequestContext, body: { employeeId: string; workDate: string; hours: string; rateType: Hr.Overtime['rateType'] }) {
    return this.uow
      .run(ctx, { ...HR, reason: 'Heures supplémentaires déclarées' }, async (tx) => {
        const e = await loadEmployee(tx.db, ctx, body.employeeId, 'attendance.manage');
        if (e.status === 'EXITED') throw new AppError('BUSINESS_RULE_VIOLATED', 'Salarié sorti des effectifs');
        if (body.workDate > today() || body.workDate < e.hire_date) throw new AppError('BUSINESS_RULE_VIOLATED', 'Date hors de la période d’emploi ou future');
        const total = await sql<{ h: string }>`SELECT coalesce(sum(hours), 0)::text AS h FROM hr.overtime_records WHERE employee_id = ${body.employeeId}::uuid AND work_date = ${body.workDate}::date`.execute(tx.db);
        if (new Decimal(total.rows[0]!.h).plus(body.hours).gt(24)) throw new AppError('BUSINESS_RULE_VIOLATED', 'Plus de 24 heures déclarées ce jour-là');
        await sql`INSERT INTO hr.overtime_records (employee_id, work_date, hours, rate_type) VALUES (${body.employeeId}::uuid, ${body.workDate}::date, ${body.hours}::numeric, ${body.rateType})`.execute(tx.db);
      })
      .then(() => this.overtime(ctx, { month: body.workDate.slice(0, 7) }));
  }

  /** Validation (hr.manage, autre personne que le déclarant) ou rejet (suppression de la déclaration non validée). */
  decideOvertime(ctx: RequestContext, id: string, decision: 'APPROVE' | 'REJECT', reason: string) {
    const userId = requireUserId(ctx);
    return this.uow.run(ctx, { ...HR, reason }, async (tx) => {
      const o = (
        await sql<{ employee_id: string; approved_by: string | null; created_by: string | null; work_date: string }>`
          SELECT employee_id, approved_by, created_by, work_date::text FROM hr.overtime_records WHERE id = ${id}::uuid FOR UPDATE`.execute(tx.db)
      ).rows[0];
      if (!o) throw notFound('overtime');
      await loadEmployee(tx.db, ctx, o.employee_id, 'hr.manage');
      if (o.approved_by) throw new AppError('INVALID_TRANSITION', 'Heures déjà validées', { status: 'APPROVED' });
      if (o.created_by === userId) throw new AppError('SEGREGATION_OF_DUTIES');
      if (decision === 'APPROVE') await sql`UPDATE hr.overtime_records SET approved_by = ${userId}::uuid WHERE id = ${id}::uuid`.execute(tx.db);
      else await sql`DELETE FROM hr.overtime_records WHERE id = ${id}::uuid`.execute(tx.db);
      return o.work_date.slice(0, 7);
    }).then((month) => this.overtime(ctx, { month }));
  }

  // -------------------------------------------------------------- congés

  leaveTypes(ctx: RequestContext) {
    return this.uow.read(
      ctx,
      async (db) => {
        const r = await sql<{ id: string; code: string; name: string; is_paid: boolean }>`SELECT id, code, name, is_paid FROM hr.leave_types ORDER BY name`.execute(db);
        return r.rows.map((t) => ({ id: t.id, code: t.code, name: t.name, isPaid: t.is_paid }));
      },
      HR,
    );
  }

  createLeaveType(ctx: RequestContext, body: { code: string; name: string; isPaid: boolean }) {
    return this.uow
      .run(ctx, { ...HR, reason: `Type de congé ${body.code}` }, async (tx) => {
        if (ctx.grants.branchesFor('hr.manage') !== '*') throw new AppError('FORBIDDEN', 'Types de congé : droit RH société');
        const dup = await sql`SELECT 1 FROM hr.leave_types WHERE company_id = ${ctx.companyId}::uuid AND code = ${body.code}`.execute(tx.db);
        if (dup.rows.length) throw new AppError('CONFLICT', 'Code déjà utilisé', { field: 'code' });
        await sql`INSERT INTO hr.leave_types (company_id, code, name, is_paid) VALUES (${ctx.companyId}::uuid, ${body.code}, ${body.name}, ${body.isPaid})`.execute(tx.db);
      })
      .then(() => this.leaveTypes(ctx));
  }

  /** Droits de l'année : jamais inférieurs aux jours déjà pris. */
  setBalance(ctx: RequestContext, employeeId: string, body: { leaveTypeId: string; year: number; entitled: string; reason: string }) {
    return this.uow.run(ctx, { ...HR, reason: body.reason }, async (tx) => {
      await loadEmployee(tx.db, ctx, employeeId, 'hr.manage');
      const t = (await sql<{ is_paid: boolean }>`SELECT is_paid FROM hr.leave_types WHERE id = ${body.leaveTypeId}::uuid`.execute(tx.db)).rows[0];
      if (!t) throw new AppError('INVALID_REFERENCE', undefined, { field: 'leaveTypeId' });
      const cur = (await sql<{ taken: string }>`
        SELECT taken::text FROM hr.leave_balances WHERE employee_id = ${employeeId}::uuid AND leave_type_id = ${body.leaveTypeId}::uuid AND year = ${body.year} FOR UPDATE`.execute(tx.db)).rows[0];
      if (cur && new Decimal(body.entitled).lt(cur.taken)) throw new AppError('BUSINESS_RULE_VIOLATED', `Droits inférieurs aux ${cur.taken} jours déjà pris`);
      await sql`
        INSERT INTO hr.leave_balances (employee_id, leave_type_id, year, entitled) VALUES (${employeeId}::uuid, ${body.leaveTypeId}::uuid, ${body.year}, ${body.entitled}::numeric)
        ON CONFLICT (employee_id, leave_type_id, year) DO UPDATE SET entitled = EXCLUDED.entitled`.execute(tx.db);
    });
  }

  leaves(ctx: RequestContext, query: { status?: Hr.LeaveRequest['status']; employeeId?: string; cursor?: string; limit: number }): Promise<{ items: Hr.LeaveRequest[]; nextCursor: string | null }> {
    return this.uow.read(
      ctx,
      async (db) => {
        const scope = anyScope(ctx, ['hr.read', 'leave.approve']);
        if (scope === null) return { items: [], nextCursor: null };
        const after = decodeCursor(query.cursor, 2);
        const rows = await sql<LeaveRow & { k: string }>`
          SELECT ${leaveColumns}, l.created_at::text AS k
          FROM hr.leave_requests l JOIN hr.employees e ON e.id = l.employee_id JOIN hr.leave_types t ON t.id = l.leave_type_id
          WHERE true ${scope}
            ${query.status ? sql`AND l.status = ${query.status}` : sql``}
            ${query.employeeId ? sql`AND l.employee_id = ${query.employeeId}::uuid` : sql``}
            ${after ? sql`AND (l.created_at, l.id) < (${after[0]}::timestamptz, ${after[1]}::uuid)` : sql``}
          ORDER BY l.created_at DESC, l.id DESC LIMIT ${query.limit + 1}`.execute(db);
        const page = rows.rows.slice(0, query.limit);
        const last = page[page.length - 1];
        return { items: page.map(toLeave), nextCursor: rows.rows.length > query.limit && last ? encodeCursor([last.k, last.id]) : null };
      },
      HR,
    );
  }

  createLeave(ctx: RequestContext, body: Hr.CreateLeaveBody): Promise<Hr.LeaveRequest> {
    return this.uow.run(ctx, { ...HR, reason: 'Demande de congé' }, async (tx) => {
      const e = await loadEmployee(tx.db, ctx, body.employeeId, 'hr.manage');
      if (e.status === 'EXITED') throw new AppError('BUSINESS_RULE_VIOLATED', 'Salarié sorti des effectifs');
      if (body.from < e.hire_date) throw new AppError('BUSINESS_RULE_VIOLATED', 'Congé avant l’embauche');
      const type = (await sql<{ id: string }>`SELECT id FROM hr.leave_types WHERE id = ${body.leaveTypeId}::uuid`.execute(tx.db)).rows[0];
      if (!type) throw new AppError('INVALID_REFERENCE', undefined, { field: 'leaveTypeId' });
      const days = body.days ?? String(workingDays(body.from, body.to));
      if (Number(days) <= 0) throw new AppError('BUSINESS_RULE_VIOLATED', 'Aucun jour ouvré sur cette période');
      if (Number(days) > calendarDays(body.from, body.to)) throw new AppError('BUSINESS_RULE_VIOLATED', 'Plus de jours que la période n’en compte');
      if (body.submit) await this.assertNoOverlap(tx.db, body.employeeId, body.from, body.to, null);
      const r = await sql<{ id: string }>`
        INSERT INTO hr.leave_requests (employee_id, leave_type_id, period, days, status)
        VALUES (${body.employeeId}::uuid, ${body.leaveTypeId}::uuid, daterange(${body.from}::date, ${body.to}::date, '[]'), ${days}::numeric, 'DRAFT') RETURNING id`.execute(tx.db);
      const id = r.rows[0]!.id;
      if (body.submit) await sql`UPDATE hr.leave_requests SET status = 'SUBMITTED' WHERE id = ${id}::uuid`.execute(tx.db);
      return this.leave(tx.db, id);
    });
  }

  leaveAction(ctx: RequestContext, id: string, action: 'submit' | 'approve' | 'reject' | 'cancel', reason?: string): Promise<Hr.LeaveRequest> {
    const userId = requireUserId(ctx);
    return this.uow.run(ctx, { ...HR, reason: reason ?? `Congé : ${action}` }, async (tx) => {
      const l = (
        await sql<{ employee_id: string; leave_type_id: string; status: Hr.LeaveRequest['status']; days: string; year: number; created_by: string | null; is_paid: boolean }>`
          SELECT l.employee_id, l.leave_type_id, l.status, l.days::text, extract(year FROM lower(l.period))::int AS year, l.created_by, t.is_paid
          FROM hr.leave_requests l JOIN hr.leave_types t ON t.id = l.leave_type_id WHERE l.id = ${id}::uuid FOR UPDATE OF l`.execute(tx.db)
      ).rows[0];
      if (!l) throw notFound('leave_request');
      const needsReason = action === 'reject' || (action === 'cancel' && l.status === 'APPROVED');
      if (needsReason && !reason) throw new AppError('VALIDATION_FAILED', undefined, { errors: [{ path: 'body.reason', message: 'Motif obligatoire', code: 'invalid' }] });
      if (action === 'approve' || action === 'reject') {
        await loadEmployee(tx.db, ctx, l.employee_id, 'leave.approve');
        if (l.created_by === userId) throw new AppError('SEGREGATION_OF_DUTIES');
        if (action === 'approve' && l.is_paid) {
          const bal = (await sql<{ entitled: string; taken: string }>`
            SELECT entitled::text, taken::text FROM hr.leave_balances WHERE employee_id = ${l.employee_id}::uuid AND leave_type_id = ${l.leave_type_id}::uuid AND year = ${l.year} FOR UPDATE`.execute(tx.db)).rows[0];
          const remaining = bal ? new Decimal(bal.entitled).minus(bal.taken) : new Decimal(0);
          if (remaining.lt(l.days)) throw new AppError('BUSINESS_RULE_VIOLATED', `Solde insuffisant : ${remaining.toFixed(1)} jour(s) restant(s) pour ${new Decimal(l.days).toFixed(1)} demandé(s)`);
          await sql`UPDATE hr.leave_balances SET taken = taken + ${l.days}::numeric WHERE employee_id = ${l.employee_id}::uuid AND leave_type_id = ${l.leave_type_id}::uuid AND year = ${l.year}`.execute(tx.db);
        }
        await sql`UPDATE hr.leave_requests SET status = ${action === 'approve' ? 'APPROVED' : 'REJECTED'}, approved_by = ${userId}::uuid WHERE id = ${id}::uuid`.execute(tx.db);
      } else {
        await loadEmployee(tx.db, ctx, l.employee_id, 'hr.manage');
        if (action === 'submit') {
          const p = (await sql<{ from: string; to: string }>`SELECT lower(period)::text AS from, (upper(period) - 1)::text AS to FROM hr.leave_requests WHERE id = ${id}::uuid`.execute(tx.db)).rows[0]!;
          await this.assertNoOverlap(tx.db, l.employee_id, p.from, p.to, id);
        }
        if (action === 'cancel' && l.status === 'APPROVED' && l.is_paid) {
          await sql`UPDATE hr.leave_balances SET taken = greatest(taken - ${l.days}::numeric, 0) WHERE employee_id = ${l.employee_id}::uuid AND leave_type_id = ${l.leave_type_id}::uuid AND year = ${l.year}`.execute(tx.db);
        }
        await sql`UPDATE hr.leave_requests SET status = ${action === 'submit' ? 'SUBMITTED' : 'CANCELLED'} WHERE id = ${id}::uuid`.execute(tx.db);
      }
      return this.leave(tx.db, id);
    });
  }

  private async assertNoOverlap(db: Db, employeeId: string, from: string, to: string, exceptId: string | null) {
    const r = await sql<{ from: string }>`
      SELECT lower(period)::text AS from FROM hr.leave_requests WHERE employee_id = ${employeeId}::uuid AND status IN ('SUBMITTED', 'APPROVED')
        AND period && daterange(${from}::date, ${to}::date, '[]') AND id IS DISTINCT FROM ${exceptId}::uuid LIMIT 1`.execute(db);
    if (r.rows[0]) throw new AppError('BUSINESS_RULE_VIOLATED', `Chevauchement avec un congé débutant le ${r.rows[0].from}`);
  }

  private async leave(db: Db, id: string): Promise<Hr.LeaveRequest> {
    const r = await sql<LeaveRow>`
      SELECT ${leaveColumns} FROM hr.leave_requests l JOIN hr.employees e ON e.id = l.employee_id JOIN hr.leave_types t ON t.id = l.leave_type_id WHERE l.id = ${id}::uuid`.execute(db);
    return toLeave(r.rows[0]!);
  }
}

const leaveColumns = sql`
  l.id, l.employee_id, e.last_name || ' ' || e.first_name AS employee_name, e.matricule, l.leave_type_id, t.name AS type_name, t.is_paid,
  lower(l.period)::text AS from, (upper(l.period) - 1)::text AS to, l.days::text, l.status, l.created_by, l.created_at,
  ${userLabel('l.created_by')} AS created_name, ${userLabel('l.approved_by')} AS approved_name,
  (SELECT (b.entitled - b.taken)::text FROM hr.leave_balances b WHERE b.employee_id = l.employee_id AND b.leave_type_id = l.leave_type_id AND b.year = extract(year FROM lower(l.period))) AS remaining`;

interface LeaveRow {
  id: string; employee_id: string; employee_name: string; matricule: string; leave_type_id: string; type_name: string; is_paid: boolean; from: string; to: string; days: string;
  status: Hr.LeaveRequest['status']; created_by: string | null; created_at: Date; created_name: string | null; approved_name: string | null; remaining: string | null;
}

const toLeave = (l: LeaveRow): Hr.LeaveRequest => ({
  id: l.id,
  employeeId: l.employee_id,
  employeeName: l.employee_name,
  matricule: l.matricule,
  leaveTypeId: l.leave_type_id,
  leaveTypeName: l.type_name,
  isPaid: l.is_paid,
  from: l.from,
  to: l.to,
  days: new Decimal(l.days).toFixed(1),
  status: l.status,
  createdBy: l.created_by,
  createdByName: l.created_name,
  approvedByName: l.approved_name,
  remainingBefore: l.remaining === null ? null : new Decimal(l.remaining).toFixed(1),
  createdAt: new Date(l.created_at).toISOString(),
});
