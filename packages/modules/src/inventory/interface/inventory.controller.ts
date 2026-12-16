import { Controller, Get, HttpCode, Post } from '@nestjs/common';
import { IdParam, Inventory, type Page, pageOf } from '@erp/contracts';
import type { RequestContext } from '@erp/kernel';
import { z } from 'zod';
import { ApiSurface, Ctx, Doc, RequirePermission, RoutePriority, ZBody, ZParams, ZQuery } from '../../platform';
import { StockAdjustments, StockQueries } from '../application/stock-adjustments';

@ApiSurface('ERP')
@Controller('erp/v1')
export class ErpInventoryController {
  constructor(
    private readonly adjustments: StockAdjustments,
    private readonly stock: StockQueries,
  ) {}

  @Get('stock')
  @RequirePermission('stock.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Stock disponible par emplacement (agences autorisées)', response: pageOf(Inventory.StockLine) })
  list(@Ctx() ctx: RequestContext, @ZQuery(Inventory.StockListQuery) query: Inventory.StockListQuery): Promise<Page<Inventory.StockLine>> {
    return this.stock.list(ctx, query);
  }

  @Get('stock-adjustments')
  @RequirePermission('stock.read')
  @RoutePriority('P2')
  @Doc({ summary: 'File des ajustements de stock', response: z.array(Inventory.StockAdjustmentSummary) })
  adjustmentsList(@Ctx() ctx: RequestContext, @ZQuery(Inventory.AdjustmentListQuery) query: Inventory.AdjustmentListQuery): Promise<Inventory.StockAdjustmentSummary[]> {
    return this.stock.adjustments(ctx, query);
  }

  @Post('stock-adjustments')
  @RequirePermission('stock.adjust')
  @RoutePriority('P2')
  @Doc({ summary: "Demande d'ajustement de stock (motif obligatoire)", response: Inventory.StockAdjustment, status: 201 })
  create(
    @Ctx() ctx: RequestContext,
    @ZBody(Inventory.CreateStockAdjustmentBody) body: Inventory.CreateStockAdjustmentBody,
  ): Promise<Inventory.StockAdjustment> {
    return this.adjustments.create(ctx, body);
  }

  @Post('stock-adjustments/:id/approve')
  @HttpCode(200)
  @RequirePermission('stock.approve_adjustment')
  @RoutePriority('P2')
  @Doc({ summary: 'Valider et comptabiliser un ajustement (autre personne que le demandeur)', response: Inventory.StockAdjustment })
  approve(
    @Ctx() ctx: RequestContext,
    @ZParams(IdParam) params: { id: string },
    @ZBody(Inventory.DecideAdjustmentBody) body: Inventory.DecideAdjustmentBody,
  ): Promise<Inventory.StockAdjustment> {
    return this.adjustments.approve(ctx, params.id, body);
  }

  @Post('stock-adjustments/:id/reject')
  @HttpCode(200)
  @RequirePermission('stock.approve_adjustment')
  @RoutePriority('P2')
  @Doc({ summary: 'Refuser un ajustement', response: Inventory.StockAdjustment })
  reject(
    @Ctx() ctx: RequestContext,
    @ZParams(IdParam) params: { id: string },
    @ZBody(Inventory.DecideAdjustmentBody) body: Inventory.DecideAdjustmentBody,
  ): Promise<Inventory.StockAdjustment> {
    return this.adjustments.reject(ctx, params.id, body);
  }
}
