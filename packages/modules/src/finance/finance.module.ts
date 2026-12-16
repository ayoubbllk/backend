import { Module } from '@nestjs/common';
import { CashOperations } from './application/cash-operations';
import { FinanceApi } from './application/finance-api';
import { Expenses } from './application/expenses';
import { Treasury } from './application/treasury';
import { ErpFinanceController } from './interface/finance.controller';
import { ErpTreasuryController } from './interface/treasury.controller';

/** Comptes de trésorerie, paiements, registre de trésorerie unique, dépenses. */
@Module({
  controllers: [ErpFinanceController, ErpTreasuryController],
  providers: [FinanceApi, CashOperations, Treasury, Expenses],
  exports: [FinanceApi],
})
export class FinanceModule {}
