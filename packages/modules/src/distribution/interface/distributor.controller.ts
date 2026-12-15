import { Controller, Get, HttpCode, Post } from '@nestjs/common';
import { Distribution, IdParam } from '@erp/contracts';
import type { RequestContext } from '@erp/kernel';
import { z } from 'zod';
import { ApiSurface, Ctx, Doc, RequirePermission, RoutePriority, ZBody, ZParams, ZQuery } from '../../platform';
import { Deliveries } from '../application/deliveries';
import { DistributorDay } from '../application/distributor-day';
import { FieldSales } from '../application/field-sales';
import { RouteClosing } from '../application/route-closing';
import { RouteReturns } from '../application/route-returns';

/** Journée du distributeur dans l'application mobile : ce que le téléphone envoie et lit. */
@ApiSurface('MOBILE')
@Controller('mobile/v1/distribution')
export class MobileDistributionController {
  constructor(
    private readonly day: DistributorDay,
    private readonly deliveries: Deliveries,
    private readonly fieldSales: FieldSales,
    private readonly returns: RouteReturns,
    private readonly closing: RouteClosing,
  ) {}

  @Get('routes/today')
  @RequirePermission('routes.execute')
  @RoutePriority('P1')
  // 404 : pas de tournée aujourd'hui ; 403 : compte sans profil distributeur actif.
  @Doc({ summary: 'Ma tournée du jour : véhicule, zone, arrêts dans l’ordre', response: Distribution.MyRoute })
  today(@Ctx() ctx: RequestContext): Promise<Distribution.MyRoute> {
    return this.day.today(ctx);
  }

  @Get('routes/:id')
  @RequirePermission('routes.execute')
  @RoutePriority('P2')
  @Doc({ summary: 'Une de mes tournées', response: Distribution.MyRoute })
  route(@Ctx() ctx: RequestContext, @ZParams(IdParam) params: { id: string }): Promise<Distribution.MyRoute> {
    return this.day.route(ctx, params.id);
  }

  @Post('routes/:id/start')
  @HttpCode(200)
  @RequirePermission('routes.execute')
  @RoutePriority('P1')
  // Camion chargé (LOADED) → en cours ; renvoyer quand elle est déjà démarrée répond OK.
  @Doc({ summary: 'Démarrer la tournée (le GPS commence)', response: Distribution.MyRoute })
  start(
    @Ctx() ctx: RequestContext,
    @ZParams(IdParam) params: { id: string },
    @ZBody(Distribution.StartRouteBody) body: Distribution.StartRouteBody,
  ): Promise<Distribution.MyRoute> {
    return this.day.start(ctx, params.id, body);
  }

  @Post('routes/:id/events')
  @HttpCode(204)
  @RequirePermission('routes.execute')
  @RoutePriority('P2')
  @Doc({ summary: 'Événements de tournée : pause, reprise, perte réseau, GPS coupé', status: 204 })
  async events(
    @Ctx() ctx: RequestContext,
    @ZParams(IdParam) params: { id: string },
    @ZBody(Distribution.RouteEventsBody) body: Distribution.RouteEventsBody,
  ): Promise<void> {
    await this.day.events(ctx, params.id, body);
  }

  @Post('routes/:id/positions')
  @HttpCode(200)
  @RequirePermission('routes.execute')
  @RoutePriority('P2')
  // Envoi groupé (30–60 points) ; les points gardés hors ligne peuvent être renvoyés sans doublon.
  @Doc({ summary: 'Envoyer un lot de positions GPS', response: Distribution.PositionsResult })
  positions(
    @Ctx() ctx: RequestContext,
    @ZParams(IdParam) params: { id: string },
    @ZBody(Distribution.PositionsBody) body: Distribution.PositionsBody,
  ): Promise<Distribution.PositionsResult> {
    return this.day.positions(ctx, params.id, body);
  }

  @Post('stops/:id/arrive')
  @HttpCode(204)
  @RequirePermission('routes.execute')
  @RoutePriority('P1')
  @Doc({ summary: 'Arrivé chez le client', status: 204 })
  async arrive(
    @Ctx() ctx: RequestContext,
    @ZParams(IdParam) params: { id: string },
    @ZBody(Distribution.ArriveStopBody) body: Distribution.ArriveStopBody,
  ): Promise<void> {
    await this.day.arrive(ctx, params.id, body);
  }

  @Post('stops/:id/complete')
  @HttpCode(204)
  @RequirePermission('routes.execute')
  @RoutePriority('P1')
  @Doc({ summary: 'Terminer l’arrêt : fait, client absent (SKIPPED) ou échec', status: 204 })
  async complete(
    @Ctx() ctx: RequestContext,
    @ZParams(IdParam) params: { id: string },
    @ZBody(Distribution.CompleteStopBody) body: Distribution.CompleteStopBody,
  ): Promise<void> {
    await this.day.complete(ctx, params.id, body);
  }

  @Get('vehicle/stock')
  @RequirePermission('routes.execute')
  @RoutePriority('P2')
  @Doc({ summary: 'Stock de mon camion (tournée du jour)', response: z.array(Distribution.VehicleStockLine) })
  vehicleStock(@Ctx() ctx: RequestContext): Promise<Distribution.VehicleStockLine[]> {
    return this.day.vehicleStock(ctx);
  }

  // --- Livraisons -----------------------------------------------------------

  @Post('deliveries/:id/confirm')
  @HttpCode(200)
  @RequirePermission('deliveries.execute')
  @RoutePriority('P1')
  // Partielle si une ligne est remise en partie ; renvoyer la même confirmation rend la même réponse.
  @Doc({ summary: 'Confirmer la remise d’une commande (quantités, espèces encaissées, preuve)', response: Distribution.DeliveryResult })
  confirmDelivery(
    @Ctx() ctx: RequestContext,
    @ZParams(IdParam) params: { id: string },
    @ZBody(Distribution.ConfirmDeliveryBody) body: Distribution.ConfirmDeliveryBody,
  ): Promise<Distribution.DeliveryResult> {
    return this.deliveries.confirm(ctx, params.id, body);
  }

  // --- Vente terrain ----------------------------------------------------------

  @Get('sale-offer')
  @RequirePermission('field_sales.create')
  @RoutePriority('P1')
  @Doc({ summary: 'Articles vendables depuis le camion, au prix du client', response: z.array(Distribution.SaleOfferLine) })
  saleOffer(@Ctx() ctx: RequestContext, @ZQuery(Distribution.SaleOfferQuery) query: Distribution.SaleOfferQuery): Promise<Distribution.SaleOfferLine[]> {
    return this.fieldSales.offer(ctx, query);
  }

  @Post('field-sales')
  @HttpCode(201)
  @RequirePermission('field_sales.create')
  @RoutePriority('P1')
  // Hors ligne : clientOperationId (UUIDv7) rend le renvoi sans doublon.
  @Doc({ summary: 'Vendre depuis le camion (espèces ou crédit) et obtenir le reçu', status: 201, response: Distribution.FieldSaleReceipt })
  createFieldSale(@Ctx() ctx: RequestContext, @ZBody(Distribution.FieldSaleBody) body: Distribution.FieldSaleBody): Promise<Distribution.FieldSaleReceipt> {
    return this.fieldSales.create(ctx, body);
  }

  @Get('field-sales/last')
  @RequirePermission('field_sales.create')
  @RoutePriority('P2')
  @Doc({ summary: 'Reçu de la dernière vente de la tournée en cours', response: Distribution.FieldSaleReceipt })
  lastFieldSale(@Ctx() ctx: RequestContext): Promise<Distribution.FieldSaleReceipt> {
    return this.fieldSales.last(ctx);
  }

  @Get('field-sales/:id')
  @RequirePermission('field_sales.create')
  @RoutePriority('P2')
  @Doc({ summary: 'Reçu d’une de mes ventes (réimpression)', response: Distribution.FieldSaleReceipt })
  fieldSale(@Ctx() ctx: RequestContext, @ZParams(IdParam) params: { id: string }): Promise<Distribution.FieldSaleReceipt> {
    return this.fieldSales.receipt(ctx, params.id);
  }

  // --- Retours -----------------------------------------------------------------

  @Get('returnable')
  @RequirePermission('returns.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Articles vendus au client qui peuvent être repris (30 jours)', response: z.array(Distribution.ReturnableLine) })
  returnable(@Ctx() ctx: RequestContext, @ZQuery(Distribution.ReturnableQuery) query: Distribution.ReturnableQuery): Promise<Distribution.ReturnableLine[]> {
    return this.returns.returnable(ctx, query);
  }

  @Post('returns')
  @HttpCode(201)
  @RequirePermission('returns.manage')
  @RoutePriority('P2')
  // Reçu dans le camion ; inspection et avoir décidés dans l'ERP.
  @Doc({ summary: 'Reprendre de la marchandise chez le client', status: 201, response: Distribution.RouteReturnResult })
  recordReturn(@Ctx() ctx: RequestContext, @ZBody(Distribution.RouteReturnBody) body: Distribution.RouteReturnBody): Promise<Distribution.RouteReturnResult> {
    return this.returns.record(ctx, body);
  }

  // --- Dépenses et clôture -------------------------------------------------------

  @Get('expense-categories')
  @RequirePermission('expenses.submit')
  @RoutePriority('P3')
  @Doc({ summary: 'Catégories de dépenses (carburant, péage, repas…)', response: z.array(Distribution.ExpenseCategory) })
  expenseCategories(@Ctx() ctx: RequestContext): Promise<Distribution.ExpenseCategory[]> {
    return this.closing.expenseCategories(ctx);
  }

  @Post('expenses')
  @HttpCode(201)
  @RequirePermission('expenses.submit')
  @RoutePriority('P2')
  // SUBMITTED : validée (ou refusée) dans l'ERP.
  @Doc({ summary: 'Déclarer une dépense de la tournée en cours', status: 201, response: Distribution.RouteExpense })
  submitExpense(@Ctx() ctx: RequestContext, @ZBody(Distribution.RouteExpenseBody) body: Distribution.RouteExpenseBody): Promise<Distribution.RouteExpense> {
    return this.closing.submitExpense(ctx, body);
  }

  @Get('routes/:id/expenses')
  @RequirePermission('expenses.submit')
  @RoutePriority('P3')
  @Doc({ summary: 'Dépenses déclarées pour une de mes tournées', response: z.array(Distribution.RouteExpense) })
  routeExpenses(@Ctx() ctx: RequestContext, @ZParams(IdParam) params: { id: string }): Promise<Distribution.RouteExpense[]> {
    return this.closing.expenses(ctx, params.id);
  }

  @Get('routes/:id/closing')
  @RequirePermission('routes.execute')
  @RoutePriority('P2')
  @Doc({ summary: 'Données de clôture : arrêts, espèces attendues, stock calculé', response: Distribution.ClosingData })
  closingData(@Ctx() ctx: RequestContext, @ZParams(IdParam) params: { id: string }): Promise<Distribution.ClosingData> {
    return this.closing.closingData(ctx, params.id);
  }

  @Post('routes/:id/submit')
  @HttpCode(200)
  @RequirePermission('routes.execute')
  @RoutePriority('P1')
  // La tournée passe SUBMITTED ; l'ERP valide le rapprochement.
  @Doc({ summary: 'Clôturer la tournée : espèces comptées et stock restant', response: Distribution.ClosingResult })
  submitClosing(
    @Ctx() ctx: RequestContext,
    @ZParams(IdParam) params: { id: string },
    @ZBody(Distribution.SubmitClosingBody) body: Distribution.SubmitClosingBody,
  ): Promise<Distribution.ClosingResult> {
    return this.closing.submit(ctx, params.id, body);
  }
}
