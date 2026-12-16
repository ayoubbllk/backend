import { Controller, Get, HttpCode, Post } from '@nestjs/common';
import { Catalog, IdParam, Pos } from '@erp/contracts';
import type { RequestContext } from '@erp/kernel';
import { z } from 'zod';
import { ApiSurface, Ctx, Doc, IdempotencyKey, RequirePermission, RoutePriority, ZBody, ZParams, ZQuery } from '../../platform';
import { ConfirmPosSale } from '../application/confirm-pos-sale';
import { PosQueries } from '../application/pos-queries';
import { PosSessions } from '../application/pos-sessions';

/** Surface caisse : P0, jamais délestée. */
@ApiSurface('POS')
@Controller('pos/v1')
export class PosController {
  constructor(
    private readonly sessions: PosSessions,
    private readonly confirmSale: ConfirmPosSale,
    private readonly queries: PosQueries,
  ) {}

  @Get('terminals')
  @RequirePermission('pos.sell')
  @RoutePriority('P0')
  @Doc({ summary: 'Postes de caisse accessibles et leur session en cours', response: z.array(Pos.PosTerminal) })
  terminals(@Ctx() ctx: RequestContext): Promise<Pos.PosTerminal[]> {
    return this.queries.terminals(ctx);
  }

  @Get('catalog/products')
  @RequirePermission('pos.sell')
  @RoutePriority('P0')
  @Doc({ summary: 'Articles vendables du magasin du poste (prix serveur indicatif, stock du magasin)', response: z.array(Pos.PosProduct) })
  products(@Ctx() ctx: RequestContext, @ZQuery(Pos.PosProductQuery) query: { terminalId: string; customerId?: string }): Promise<Pos.PosProduct[]> {
    return this.queries.products(ctx, query.terminalId, query.customerId);
  }

  @Post('sessions')
  @RequirePermission('pos.open_session')
  @RoutePriority('P0')
  @Doc({ summary: 'Ouvrir une session (fonds de caisse transféré du coffre)', response: Pos.PosSessionResponse, status: 201 })
  open(@Ctx() ctx: RequestContext, @ZBody(Pos.OpenPosSessionBody) body: Pos.OpenPosSessionBody): Promise<Pos.PosSessionResponse> {
    return this.sessions.open(ctx, body);
  }

  @Get('sessions/current')
  @RequirePermission('pos.sell')
  @RoutePriority('P0')
  @Doc({ summary: 'Session ouverte du poste', response: Pos.PosSessionResponse })
  current(@Ctx() ctx: RequestContext, @ZQuery(Pos.CurrentSessionQuery) query: { terminalId: string }): Promise<Pos.PosSessionResponse> {
    return this.sessions.current(ctx, query.terminalId);
  }

  @Post('sales')
  @HttpCode(201)
  @RequirePermission('pos.sell')
  @RoutePriority('P0')
  @Doc({ summary: 'Vente en caisse (Idempotency-Key = UUIDv7 de la vente)', response: Pos.PosSaleResult, status: 201 })
  sell(
    @Ctx() ctx: RequestContext,
    @IdempotencyKey({ uuidV7: true }) saleId: string,
    @ZBody(Pos.ConfirmPosSaleBody) body: Pos.ConfirmPosSaleBody,
  ): Promise<Pos.PosSaleResult> {
    return this.confirmSale.execute(ctx, body, saleId);
  }

  @Post('sessions/:id/close')
  @HttpCode(200)
  @RequirePermission('pos.close_session')
  @RoutePriority('P0')
  @Doc({ summary: 'Clôture à l’aveugle (comptage par coupure)', response: Pos.ClosePosSessionResponse })
  close(
    @Ctx() ctx: RequestContext,
    @ZParams(IdParam) params: { id: string },
    @ZBody(Pos.ClosePosSessionBody) body: Pos.ClosePosSessionBody,
  ): Promise<Pos.ClosePosSessionResponse> {
    return this.sessions.close(ctx, params.id, body);
  }

  @Get('catalog/barcodes/:barcode')
  @RequirePermission('pos.sell')
  @RoutePriority('P0')
  @Doc({ summary: 'Article et prix serveur d’un code-barres', response: Catalog.BarcodeLookupResponse })
  barcode(
    @Ctx() ctx: RequestContext,
    @ZParams(Catalog.BarcodeParams) params: { barcode: string },
    @ZQuery(Catalog.BarcodeQuery) query: { terminalId: string; customerId?: string },
  ): Promise<Catalog.BarcodeLookupResponse> {
    return this.sessions.lookupBarcode(ctx, params.barcode, query.terminalId, query.customerId);
  }
}

@ApiSurface('ERP')
@Controller('erp/v1')
export class ErpPosController {
  constructor(
    private readonly sessions: PosSessions,
    private readonly queries: PosQueries,
  ) {}

  @Get('pos-sessions')
  @RequirePermission('pos.approve_difference')
  @RoutePriority('P2')
  @Doc({ summary: 'Sessions de caisse (pilotage et validation des clôtures)', response: z.array(Pos.PosSessionSummary) })
  list(@Ctx() ctx: RequestContext, @ZQuery(Pos.PosSessionListQuery) query: Pos.PosSessionListQuery): Promise<Pos.PosSessionSummary[]> {
    return this.queries.sessions(ctx, query);
  }

  @Post('pos-sessions/:id/approve')
  @HttpCode(200)
  @RequirePermission('pos.approve_difference')
  @RoutePriority('P2')
  @Doc({ summary: 'Valider une clôture de caisse (autre personne que le caissier)', response: Pos.ApprovePosSessionResponse })
  approve(
    @Ctx() ctx: RequestContext,
    @ZParams(IdParam) params: { id: string },
    @ZBody(Pos.ApprovePosSessionBody) body: Pos.ApprovePosSessionBody,
  ): Promise<Pos.ApprovePosSessionResponse> {
    return this.sessions.approve(ctx, params.id, body);
  }
}
