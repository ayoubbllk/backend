import { Controller, Get, HttpCode, Post, Put } from '@nestjs/common';
import { IdParam, Inventory, type Page, pageOf } from '@erp/contracts';
import type { RequestContext } from '@erp/kernel';
import { z } from 'zod';
import { ApiSurface, Ctx, Doc, RequirePermission, RoutePriority, ZBody, ZParams, ZQuery } from '../../platform';
import { StockCounts } from '../application/stock-counts';
import { StockJournal } from '../application/stock-journal';
import { StockTransfers } from '../application/stock-transfers';

/** Stock complet (lot C) : emplacements, journal, transferts, inventaires, lots, réservations. */
@ApiSurface('ERP')
@Controller('erp/v1')
export class ErpStockDocumentsController {
  constructor(
    private readonly journal: StockJournal,
    private readonly transfers: StockTransfers,
    private readonly counts: StockCounts,
  ) {}

  // ------------------------------------------------------------------ lectures

  @Get('stock-locations')
  @RequirePermission('stock.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Emplacements de stock (magasins, entrepôts, véhicules, transit, quarantaine) avec leur valeur', response: z.array(Inventory.StockLocation) })
  locations(@Ctx() ctx: RequestContext): Promise<Inventory.StockLocation[]> {
    return this.journal.locations(ctx);
  }

  @Get('stock-movements')
  @RequirePermission('stock.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Journal des mouvements de stock (partie double, 30 derniers jours par défaut)', response: pageOf(Inventory.StockMovement) })
  movements(@Ctx() ctx: RequestContext, @ZQuery(Inventory.MovementListQuery) query: Inventory.MovementListQuery): Promise<Page<Inventory.StockMovement>> {
    return this.journal.movements(ctx, query);
  }

  @Get('stock-batches')
  @RequirePermission('stock.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Lots et dates de péremption, avec le stock par emplacement', response: pageOf(Inventory.Batch) })
  batches(@Ctx() ctx: RequestContext, @ZQuery(Inventory.BatchListQuery) query: Inventory.BatchListQuery): Promise<Page<Inventory.Batch>> {
    return this.journal.batches(ctx, query);
  }

  @Post('stock-batches')
  @RequirePermission('stock.adjust')
  @RoutePriority('P2')
  @Doc({ summary: 'Créer un lot pour un article suivi par lot', response: Inventory.Batch, status: 201 })
  createBatch(@Ctx() ctx: RequestContext, @ZBody(Inventory.CreateBatchBody) body: Inventory.CreateBatchBody): Promise<Inventory.Batch> {
    return this.journal.createBatch(ctx, body);
  }

  @Get('stock-reservations')
  @RequirePermission('stock.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Réservations de stock (commandes en attente)', response: pageOf(Inventory.Reservation) })
  reservations(@Ctx() ctx: RequestContext, @ZQuery(Inventory.ReservationListQuery) query: Inventory.ReservationListQuery): Promise<Page<Inventory.Reservation>> {
    return this.journal.reservations(ctx, query);
  }

  // ------------------------------------------------------------------ transferts

  @Get('stock-transfers')
  @RequirePermission('stock.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Transferts inter-emplacements', response: pageOf(Inventory.StockTransfer) })
  transferList(@Ctx() ctx: RequestContext, @ZQuery(Inventory.TransferListQuery) query: Inventory.TransferListQuery): Promise<Page<Inventory.StockTransfer>> {
    return this.transfers.list(ctx, query);
  }

  @Get('stock-transfers/:id')
  @RequirePermission('stock.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Détail d’un transfert', response: Inventory.StockTransfer })
  transferGet(@Ctx() ctx: RequestContext, @ZParams(IdParam) params: { id: string }): Promise<Inventory.StockTransfer> {
    return this.transfers.get(ctx, params.id);
  }

  @Post('stock-transfers')
  @RequirePermission('stock.transfer')
  @RoutePriority('P2')
  @Doc({ summary: 'Créer un transfert (brouillon)', response: Inventory.StockTransfer, status: 201 })
  transferCreate(@Ctx() ctx: RequestContext, @ZBody(Inventory.CreateTransferBody) body: Inventory.CreateTransferBody): Promise<Inventory.StockTransfer> {
    return this.transfers.create(ctx, body);
  }

  @Post('stock-transfers/:id/validate')
  @HttpCode(200)
  @RequirePermission('stock.transfer')
  @RoutePriority('P2')
  @Doc({ summary: 'Valider un transfert (contrôle du stock disponible à l’origine)', response: Inventory.StockTransfer })
  transferValidate(@Ctx() ctx: RequestContext, @ZParams(IdParam) params: { id: string }): Promise<Inventory.StockTransfer> {
    return this.transfers.validate(ctx, params.id);
  }

  @Post('stock-transfers/:id/ship')
  @HttpCode(200)
  @RequirePermission('stock.transfer')
  @RoutePriority('P2')
  @Doc({ summary: 'Expédier : sortie de l’origine vers le transit', response: Inventory.StockTransfer })
  transferShip(@Ctx() ctx: RequestContext, @ZParams(IdParam) params: { id: string }): Promise<Inventory.StockTransfer> {
    return this.transfers.ship(ctx, params.id);
  }

  @Post('stock-transfers/:id/receive')
  @HttpCode(200)
  @RequirePermission('stock.transfer')
  @RoutePriority('P2')
  @Doc({ summary: 'Réceptionner (quantités reçues ; écart avec motif)', response: Inventory.StockTransfer })
  transferReceive(
    @Ctx() ctx: RequestContext,
    @ZParams(IdParam) params: { id: string },
    @ZBody(Inventory.ReceiveTransferBody) body: Inventory.ReceiveTransferBody,
  ): Promise<Inventory.StockTransfer> {
    return this.transfers.receive(ctx, params.id, body);
  }

  @Post('stock-transfers/:id/cancel')
  @HttpCode(200)
  @RequirePermission('stock.transfer')
  @RoutePriority('P2')
  @Doc({ summary: 'Annuler un transfert non expédié', response: Inventory.StockTransfer })
  transferCancel(@Ctx() ctx: RequestContext, @ZParams(IdParam) params: { id: string }, @ZBody(Inventory.ReasonBody) body: Inventory.ReasonBody): Promise<Inventory.StockTransfer> {
    return this.transfers.cancel(ctx, params.id, body);
  }

  // ------------------------------------------------------------------ inventaires

  @Get('stock-counts')
  @RequirePermission('stock.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Inventaires physiques', response: pageOf(Inventory.StockCount) })
  countList(@Ctx() ctx: RequestContext, @ZQuery(Inventory.CountListQuery) query: Inventory.CountListQuery): Promise<Page<Inventory.StockCount>> {
    return this.counts.list(ctx, query);
  }

  @Get('stock-counts/:id')
  @RequirePermission('stock.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Feuille d’inventaire', response: Inventory.StockCount })
  countGet(@Ctx() ctx: RequestContext, @ZParams(IdParam) params: { id: string }): Promise<Inventory.StockCount> {
    return this.counts.get(ctx, params.id);
  }

  @Post('stock-counts')
  @RequirePermission('stock.count')
  @RoutePriority('P2')
  @Doc({ summary: 'Ouvrir un inventaire (quantités théoriques figées)', response: Inventory.StockCount, status: 201 })
  countCreate(@Ctx() ctx: RequestContext, @ZBody(Inventory.CreateCountBody) body: Inventory.CreateCountBody): Promise<Inventory.StockCount> {
    return this.counts.create(ctx, body);
  }

  @Put('stock-counts/:id/lines')
  @RequirePermission('stock.count')
  @RoutePriority('P2')
  @Doc({ summary: 'Saisir les quantités comptées', response: Inventory.StockCount })
  countRecord(@Ctx() ctx: RequestContext, @ZParams(IdParam) params: { id: string }, @ZBody(Inventory.RecordCountBody) body: Inventory.RecordCountBody): Promise<Inventory.StockCount> {
    return this.counts.record(ctx, params.id, body);
  }

  @Post('stock-counts/:id/lines')
  @RequirePermission('stock.count')
  @RoutePriority('P2')
  @Doc({ summary: 'Ajouter un article trouvé hors liste', response: Inventory.StockCount, status: 201 })
  countAddLine(@Ctx() ctx: RequestContext, @ZParams(IdParam) params: { id: string }, @ZBody(Inventory.AddCountLineBody) body: Inventory.AddCountLineBody): Promise<Inventory.StockCount> {
    return this.counts.addLine(ctx, params.id, body);
  }

  @Post('stock-counts/:id/submit')
  @HttpCode(200)
  @RequirePermission('stock.count')
  @RoutePriority('P2')
  @Doc({ summary: 'Terminer le comptage', response: Inventory.StockCount })
  countSubmit(@Ctx() ctx: RequestContext, @ZParams(IdParam) params: { id: string }): Promise<Inventory.StockCount> {
    return this.counts.submit(ctx, params.id);
  }

  @Post('stock-counts/:id/reopen')
  @HttpCode(200)
  @RequirePermission('stock.count')
  @RoutePriority('P2')
  @Doc({ summary: 'Rouvrir pour recomptage', response: Inventory.StockCount })
  countReopen(@Ctx() ctx: RequestContext, @ZParams(IdParam) params: { id: string }, @ZBody(Inventory.ReasonBody) body: Inventory.ReasonBody): Promise<Inventory.StockCount> {
    return this.counts.reopen(ctx, params.id, body);
  }

  @Post('stock-counts/:id/validate')
  @HttpCode(200)
  @RequirePermission('stock.approve_adjustment')
  @RoutePriority('P2')
  @Doc({ summary: 'Valider et comptabiliser les écarts (autre personne que le compteur)', response: Inventory.StockCount })
  countValidate(@Ctx() ctx: RequestContext, @ZParams(IdParam) params: { id: string }, @ZBody(Inventory.ReasonBody) body: Inventory.ReasonBody): Promise<Inventory.StockCount> {
    return this.counts.validate(ctx, params.id, body);
  }

  @Post('stock-counts/:id/cancel')
  @HttpCode(200)
  @RequirePermission('stock.count')
  @RoutePriority('P2')
  @Doc({ summary: 'Annuler un inventaire en cours', response: Inventory.StockCount })
  countCancel(@Ctx() ctx: RequestContext, @ZParams(IdParam) params: { id: string }, @ZBody(Inventory.ReasonBody) body: Inventory.ReasonBody): Promise<Inventory.StockCount> {
    return this.counts.cancel(ctx, params.id, body);
  }
}
