import { Module } from '@nestjs/common';
import { CashOperations } from './application/cash-operations';
import { FinanceApi } from './application/finance-api';
import { ErpFinanceController } from './interface/finance.controller';

/** Comptes de trésorerie, paiements, registre de trésorerie unique, dépenses. */
@Module({
  controllers: [ErpFinanceController],
  providers: [FinanceApi, CashOperations],
  exports: [FinanceApi],
})
export class FinanceModule {}
