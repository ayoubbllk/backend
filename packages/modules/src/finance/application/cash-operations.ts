import { Injectable } from '@nestjs/common';
import type { Finance } from '@erp/contracts';
import { AppError, Money, type RequestContext } from '@erp/kernel';
import { assertAllowed, notFound, UnitOfWork } from '../../platform';
import { FinanceApi } from './finance-api';

/** Opérations de trésorerie de l'ERP : transferts motivés, soldes. */
@Injectable()
export class CashOperations {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly finance: FinanceApi,
  ) {}

  transfer(ctx: RequestContext, body: Finance.CashTransferBody, idempotencyKey: string): Promise<Finance.CashTransferResult> {
    return this.uow.run(ctx, { idempotency: { key: idempotencyKey, scope: 'finance.transfer', request: body }, reason: body.reason }, async (tx) => {
      const [from, to] = await Promise.all([this.finance.account(tx, body.fromAccountId), this.finance.account(tx, body.toAccountId)]);
      if (!from) throw notFound('cash_account');
      if (!to) throw notFound('cash_account');
      assertAllowed(ctx, 'cash.transfer', { branchId: from.branch_id });
      if (from.status !== 'ACTIVE' || to.status !== 'ACTIVE') throw new AppError('INVALID_REFERENCE', 'Compte inactif');

      const groupId = await this.finance.transfer(tx, {
        from: from.id,
        to: to.id,
        amount: Money.of(body.amount),
        sourceType: 'TRANSFER',
        sourceId: ctx.requestId,
      });
      const [fromBalance, toBalance] = await Promise.all([this.finance.balance(tx, from.id), this.finance.balance(tx, to.id)]);
      return { transferGroupId: groupId, fromBalance: fromBalance.toString(), toBalance: toBalance.toString() };
    });
  }

  balances(ctx: RequestContext): Promise<Finance.CashAccountBalance[]> {
    const branches = ctx.grants.branchesFor('finance.read');
    return this.uow.read(ctx, async (db) => {
      let q = db
        .selectFrom('finance.cash_accounts as a')
        .innerJoin('finance.cash_account_balances as b', 'b.cash_account_id', 'a.id')
        .select(['a.id as cashAccountId', 'a.type', 'a.name', 'a.branch_id as branchId', 'b.balance'])
        .where('a.status', '<>', 'CLOSED')
        .orderBy('a.type')
        .orderBy('a.name');
      if (branches !== '*') {
        if (branches.length === 0) return [];
        q = q.where('a.branch_id', 'in', branches);
      }
      const rows = await q.execute();
      return rows.map((r) => ({ ...r, type: r.type as Finance.CashAccountBalance['type'], balance: Money.of(r.balance).toString() }));
    });
  }
}
