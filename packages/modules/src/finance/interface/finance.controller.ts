import { Controller, Get, HttpCode, Post } from '@nestjs/common';
import { Finance } from '@erp/contracts';
import type { RequestContext } from '@erp/kernel';
import { z } from 'zod';
import { ApiSurface, Ctx, Doc, IdempotencyKey, RequirePermission, RoutePriority, ZBody } from '../../platform';
import { CashOperations } from '../application/cash-operations';

@ApiSurface('ERP')
@Controller('erp/v1')
export class ErpFinanceController {
  constructor(private readonly cash: CashOperations) {}

  @Post('cash-transfers')
  @HttpCode(201)
  @RequirePermission('cash.transfer')
  @RoutePriority('P0')
  @Doc({ summary: 'Transfert entre comptes de trésorerie (motif obligatoire)', response: Finance.CashTransferResult, status: 201 })
  transfer(
    @Ctx() ctx: RequestContext,
    @IdempotencyKey() key: string,
    @ZBody(Finance.CashTransferBody) body: Finance.CashTransferBody,
  ): Promise<Finance.CashTransferResult> {
    return this.cash.transfer(ctx, body, key);
  }

  @Get('cash-accounts')
  @RequirePermission('finance.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Soldes des comptes de trésorerie (projection)', response: z.array(Finance.CashAccountBalance) })
  balances(@Ctx() ctx: RequestContext): Promise<Finance.CashAccountBalance[]> {
    return this.cash.balances(ctx);
  }
}
