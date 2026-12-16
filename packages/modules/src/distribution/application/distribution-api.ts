import { Injectable } from '@nestjs/common';
import { AppError, Decimal, Money } from '@erp/kernel';
import { sql } from 'kysely';
import type { TxContext } from '../../platform';

/** API publique de la distribution pour les autres modules (RH : création des distributeurs). */
@Injectable()
export class DistributionApi {
  /**
   * Fait d'un salarié un distributeur : portefeuille d'espèces créé par la base
   * (distribution.create_distributor). La transaction doit être sur le pool RH,
   * la fonction lisant hr.employees.
   */
  async createDistributor(tx: TxContext, params: { employeeId: string; branchId: string; maxCreditPerSale: Money }): Promise<string> {
    const exists = await tx.db.selectFrom('distribution.distributors').select('id').where('employee_id', '=', params.employeeId).executeTakeFirst();
    if (exists) throw new AppError('CONFLICT', 'Ce salarié est déjà distributeur');
    const r = await sql<{ id: string }>`
      SELECT distribution.create_distributor(${params.employeeId}::uuid, ${params.branchId}::uuid, ${params.maxCreditPerSale.toString()}::numeric) AS id`.execute(tx.db);
    return r.rows[0]!.id;
  }

  async distributorOf(tx: Pick<TxContext, 'db'>, employeeId: string): Promise<{ id: string; status: string; walletBalance: string; maxCreditPerSale: string } | null> {
    const r = await sql<{ id: string; status: string; balance: string; max_credit: string }>`
      SELECT d.id, d.status, coalesce(b.balance, 0)::text AS balance, d.max_credit_per_sale::text AS max_credit
      FROM distribution.distributors d LEFT JOIN finance.cash_account_balances b ON b.cash_account_id = d.wallet_account_id
      WHERE d.employee_id = ${employeeId}::uuid`.execute(tx.db);
    const d = r.rows[0];
    return d ? { id: d.id, status: d.status, walletBalance: new Decimal(d.balance).toFixed(2), maxCreditPerSale: Money.of(d.max_credit).toString() } : null;
  }

  /** Un distributeur sorti des effectifs est suspendu (son portefeuille reste à solder). */
  async suspendDistributor(tx: TxContext, employeeId: string): Promise<void> {
    await tx.db.updateTable('distribution.distributors').set({ status: 'SUSPENDED' }).where('employee_id', '=', employeeId).where('status', '=', 'ACTIVE').execute();
  }
}
