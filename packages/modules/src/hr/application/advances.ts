import { Injectable } from '@nestjs/common';
import type { Hr } from '@erp/contracts';
import { AppError, Money, type RequestContext, requireUserId } from '@erp/kernel';
import { sql } from 'kysely';
import { FinanceApi } from '../../finance';
import { assertAllowedInBranch, decodeCursor, encodeCursor, notFound, type TxContext, UnitOfWork } from '../../platform';
import { anyScope, HR, loadEmployee, today, userLabel } from './shared';

type Db = Pick<TxContext, 'db'>['db'];

/**
 * Avances sur salaire : demandées par les RH avec un échéancier de retenues,
 * approuvées par une autre personne (payroll.approve), versées par la trésorerie
 * (payroll.pay : paiement sortant au salarié, solde du compte contrôlé). Les
 * retenues (REPAYING → SETTLED) seront passées par les lots de paie (lot I).
 */
@Injectable()
export class Advances {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly finance: FinanceApi,
  ) {}

  list(ctx: RequestContext, query: { status?: Hr.Advance['status']; employeeId?: string; cursor?: string; limit: number }): Promise<{ items: Hr.Advance[]; nextCursor: string | null }> {
    return this.uow.read(
      ctx,
      async (db) => {
        const scope = anyScope(ctx, ['hr.read', 'payroll.approve', 'payroll.pay']);
        if (scope === null) return { items: [], nextCursor: null };
        const after = decodeCursor(query.cursor, 2);
        const rows = await sql<AdvanceRow & { k: string }>`
          SELECT ${columns}, a.created_at::text AS k FROM hr.employee_advances a JOIN hr.employees e ON e.id = a.employee_id
          WHERE true ${scope}
            ${query.status ? sql`AND a.status = ${query.status}` : sql``}
            ${query.employeeId ? sql`AND a.employee_id = ${query.employeeId}::uuid` : sql``}
            ${after ? sql`AND (a.created_at, a.id) < (${after[0]}::timestamptz, ${after[1]}::uuid)` : sql``}
          ORDER BY a.created_at DESC, a.id DESC LIMIT ${query.limit + 1}`.execute(db);
        const page = rows.rows.slice(0, query.limit);
        const last = page[page.length - 1];
        return { items: page.map(toAdvance), nextCursor: rows.rows.length > query.limit && last ? encodeCursor([last.k, last.id]) : null };
      },
      HR,
    );
  }

  create(ctx: RequestContext, body: { employeeId: string; amount: string; installments: number; firstMonth: string; reason: string }): Promise<Hr.Advance> {
    return this.uow.run(ctx, { ...HR, reason: body.reason }, async (tx) => {
      const e = await loadEmployee(tx.db, ctx, body.employeeId, 'hr.manage');
      if (e.status !== 'ACTIVE') throw new AppError('BUSINESS_RULE_VIOLATED', 'Salarié non actif');
      if (body.firstMonth < today().slice(0, 7)) throw new AppError('BUSINESS_RULE_VIOLATED', 'Première retenue dans un mois passé');
      const open = await sql`SELECT 1 FROM hr.employee_advances WHERE employee_id = ${body.employeeId}::uuid AND status IN ('REQUESTED', 'APPROVED', 'PAID', 'REPAYING')`.execute(tx.db);
      if (open.rows.length) throw new AppError('BUSINESS_RULE_VIOLATED', 'Une avance est déjà en cours pour ce salarié');
      const salary = (await sql<{ s: string | null }>`
        SELECT base_salary::text AS s FROM hr.employee_contracts WHERE employee_id = ${body.employeeId}::uuid AND status = 'ACTIVE' ORDER BY start_date DESC LIMIT 1`.execute(tx.db)).rows[0]?.s;
      if (!salary) throw new AppError('BUSINESS_RULE_VIOLATED', 'Aucun contrat actif : avance impossible');
      const amount = Money.of(body.amount);
      if (!amount.isPositive()) throw new AppError('BUSINESS_RULE_VIOLATED', 'Montant nul');
      const plan = installmentPlan(amount, body.installments, body.firstMonth);
      if (Money.of(plan[0]!.amount).gt(Money.of(salary))) throw new AppError('BUSINESS_RULE_VIOLATED', 'Retenue mensuelle supérieure au salaire de base');
      const r = await sql<{ id: string }>`
        INSERT INTO hr.employee_advances (employee_id, amount, granted_at, plan, remaining, status)
        VALUES (${body.employeeId}::uuid, ${amount.toString()}::numeric, current_date, ${JSON.stringify(plan)}::jsonb, ${amount.toString()}::numeric, 'REQUESTED') RETURNING id`.execute(tx.db);
      return this.one(tx.db, r.rows[0]!.id);
    });
  }

  decide(ctx: RequestContext, id: string, body: { decision: 'APPROVE' | 'REJECT'; reason: string }): Promise<Hr.Advance> {
    const userId = requireUserId(ctx);
    return this.uow.run(ctx, { ...HR, reason: body.reason }, async (tx) => {
      const a = await this.lock(tx.db, id);
      await loadEmployee(tx.db, ctx, a.employee_id, 'payroll.approve');
      if (a.status !== 'REQUESTED') throw new AppError('INVALID_TRANSITION', undefined, { status: a.status });
      if (a.created_by === userId) throw new AppError('SEGREGATION_OF_DUTIES');
      await sql`UPDATE hr.employee_advances SET status = ${body.decision === 'APPROVE' ? 'APPROVED' : 'REJECTED'} WHERE id = ${id}::uuid`.execute(tx.db);
      return this.one(tx.db, id);
    });
  }

  /** Versement : paiement sortant au salarié depuis un compte de trésorerie de son agence. */
  pay(ctx: RequestContext, id: string, body: { cashAccountId: string; method: 'CASH' | 'CHEQUE' | 'TRANSFER'; reference?: string }, idempotencyKey: string): Promise<Hr.Advance> {
    return this.uow.run(ctx, { ...HR, reason: 'Versement d’une avance sur salaire', idempotency: { key: idempotencyKey, scope: 'hr.advance.pay', request: { id, body } } }, async (tx) => {
      const a = await this.lock(tx.db, id);
      const e = await loadEmployee(tx.db, ctx, a.employee_id, 'payroll.pay');
      if (a.status !== 'APPROVED') throw new AppError('INVALID_TRANSITION', undefined, { status: a.status });
      const account = await this.finance.account(tx, body.cashAccountId);
      if (!account) throw new AppError('INVALID_REFERENCE', undefined, { field: 'cashAccountId' });
      assertAllowedInBranch(ctx, 'payroll.pay', account.branch_id);
      if (body.method === 'CASH' && account.type === 'BANK') throw new AppError('BUSINESS_RULE_VIOLATED', 'Espèces : choisir un coffre');
      if (body.method !== 'CASH' && account.type !== 'BANK') throw new AppError('BUSINESS_RULE_VIOLATED', 'Chèque ou virement : choisir un compte bancaire');
      const payment = await this.finance.recordEmployeePayment(tx, {
        employeeId: a.employee_id,
        cashAccountId: account.id,
        method: body.method,
        reference: body.reference ?? `Avance ${e.matricule} ${e.name}`,
        amount: Money.of(a.amount),
        idempotencyKey: `advance:${id}:${idempotencyKey}`,
      });
      await sql`UPDATE hr.employee_advances SET status = 'PAID', granted_at = current_date WHERE id = ${id}::uuid`.execute(tx.db);
      await sql`
        INSERT INTO audit.audit_logs (occurred_at, company_id, user_id, action, entity_type, entity_id, new_values, reason, request_id)
        VALUES (now(), ${ctx.companyId}::uuid, ${requireUserId(ctx)}::uuid, 'CUSTOM', 'hr.employee_advances', ${id}::uuid,
                ${JSON.stringify({ paymentId: payment.id, paymentNumber: payment.number })}::jsonb, 'Avance versée', ${ctx.requestId}::uuid)`.execute(tx.db);
      return this.one(tx.db, id);
    });
  }

  private async lock(db: Db, id: string) {
    const a = (
      await sql<{ employee_id: string; status: Hr.Advance['status']; amount: string; created_by: string | null }>`
        SELECT employee_id, status, amount::text, created_by FROM hr.employee_advances WHERE id = ${id}::uuid FOR UPDATE`.execute(db)
    ).rows[0];
    if (!a) throw notFound('advance');
    return a;
  }

  private async one(db: Db, id: string): Promise<Hr.Advance> {
    const r = await sql<AdvanceRow>`SELECT ${columns} FROM hr.employee_advances a JOIN hr.employees e ON e.id = a.employee_id WHERE a.id = ${id}::uuid`.execute(db);
    return toAdvance(r.rows[0]!);
  }
}

/** Échéancier : mensualités égales, l'arrondi sur la dernière. */
export function installmentPlan(amount: Money, installments: number, firstMonth: string): Array<{ month: string; amount: string }> {
  const cents = BigInt(amount.toString().replace('.', ''));
  const base = cents / BigInt(installments);
  const [y, m] = firstMonth.split('-').map(Number) as [number, number];
  return Array.from({ length: installments }, (_, i) => {
    const part = i === installments - 1 ? cents - base * BigInt(installments - 1) : base;
    const month = new Date(Date.UTC(y, m - 1 + i, 1)).toISOString().slice(0, 7);
    const s = part.toString().padStart(3, '0');
    return { month, amount: `${s.slice(0, -2)}.${s.slice(-2)}` };
  });
}

const columns = sql`
  a.id, a.employee_id, e.last_name || ' ' || e.first_name AS employee_name, e.matricule, a.amount::text, a.remaining::text, a.granted_at::text, a.plan, a.status, a.created_by,
  ${userLabel('a.created_by')} AS created_name,
  (SELECT p.number FROM finance.payments p WHERE p.employee_id = a.employee_id AND p.direction = 'OUT' AND p.idempotency_key LIKE 'advance:' || a.id || ':%' LIMIT 1) AS payment_number`;

interface AdvanceRow {
  id: string; employee_id: string; employee_name: string; matricule: string; amount: string; remaining: string; granted_at: string; plan: Array<{ month: string; amount: string }>;
  status: Hr.Advance['status']; created_by: string | null; created_name: string | null; payment_number: string | null;
}

const toAdvance = (a: AdvanceRow): Hr.Advance => ({
  id: a.id,
  employeeId: a.employee_id,
  employeeName: a.employee_name,
  matricule: a.matricule,
  amount: Money.of(a.amount).toString(),
  remaining: Money.of(a.remaining).toString(),
  grantedAt: a.granted_at,
  plan: a.plan,
  status: a.status,
  createdBy: a.created_by,
  createdByName: a.created_name,
  paymentNumber: a.payment_number,
});
