import { Controller, Delete, Get, HttpCode, Patch, Post } from '@nestjs/common';
import { Distribution, IdParam, type Page, pageOf } from '@erp/contracts';
import type { RequestContext } from '@erp/kernel';
import { z } from 'zod';
import { ApiSurface, Ctx, Doc, RequirePermission, RoutePriority, ZBody, ZParams, ZQuery } from '../../platform';
import { Fleet } from '../application/fleet';
import { Routes } from '../application/routes';

/** Distribution (lot G) : flotte, zones, tournées, chargements, livraisons, clôture. */
@ApiSurface('ERP')
@Controller('erp/v1')
export class DistributionController {
  constructor(
    private readonly fleet: Fleet,
    private readonly routes: Routes,
  ) {}

  @Get('vehicles')
  @RequirePermission('distribution.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Véhicules, stock embarqué et tournée du jour', response: z.array(Distribution.Vehicle) })
  vehicles(@Ctx() ctx: RequestContext): Promise<Distribution.Vehicle[]> {
    return this.fleet.vehicles(ctx);
  }

  @Post('vehicles')
  @RequirePermission('distribution.plan')
  @RoutePriority('P2')
  @Doc({ summary: 'Créer un véhicule (et son emplacement de stock)', response: z.array(Distribution.Vehicle), status: 201 })
  createVehicle(@Ctx() ctx: RequestContext, @ZBody(Distribution.CreateVehicleBody) body: Distribution.CreateVehicleBody): Promise<Distribution.Vehicle[]> {
    return this.fleet.createVehicle(ctx, body);
  }

  @Patch('vehicles/:id')
  @RequirePermission('distribution.plan')
  @RoutePriority('P2')
  @Doc({ summary: 'Mettre un véhicule en service, en maintenance ou hors service', response: z.array(Distribution.Vehicle) })
  updateVehicle(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Distribution.UpdateVehicleBody) body: Distribution.UpdateVehicleBody): Promise<Distribution.Vehicle[]> {
    return this.fleet.updateVehicle(ctx, p.id, body);
  }

  @Get('distributors')
  @RequirePermission('distribution.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Distributeurs et solde de leur portefeuille', response: z.array(Distribution.Distributor) })
  distributors(@Ctx() ctx: RequestContext): Promise<Distribution.Distributor[]> {
    return this.fleet.distributors(ctx);
  }

  @Get('zones')
  @RequirePermission('distribution.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Zones de distribution', response: z.array(Distribution.Zone) })
  zones(@Ctx() ctx: RequestContext): Promise<Distribution.Zone[]> {
    return this.fleet.zones(ctx);
  }

  @Post('zones')
  @RequirePermission('distribution.plan')
  @RoutePriority('P2')
  @Doc({ summary: 'Créer une zone', response: z.array(Distribution.Zone), status: 201 })
  createZone(@Ctx() ctx: RequestContext, @ZBody(Distribution.CreateZoneBody) body: Distribution.CreateZoneBody): Promise<Distribution.Zone[]> {
    return this.fleet.createZone(ctx, body);
  }

  @Get('routes')
  @RequirePermission('distribution.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Tournées', response: pageOf(Distribution.RouteSummary) })
  list(@Ctx() ctx: RequestContext, @ZQuery(Distribution.RouteListQuery) q: Distribution.RouteListQuery): Promise<Page<Distribution.RouteSummary>> {
    return this.routes.list(ctx, q);
  }

  @Get('routes/:id')
  @RequirePermission('distribution.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Tournée : arrêts, livraisons, chargements, stock du véhicule, rapprochement, dernière position', response: Distribution.RouteDetail })
  get(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }): Promise<Distribution.RouteDetail> {
    return this.routes.get(ctx, p.id);
  }

  @Post('routes')
  @RequirePermission('distribution.plan')
  @RoutePriority('P2')
  @Doc({ summary: 'Planifier une tournée (un véhicule et un distributeur par jour)', response: Distribution.RouteDetail, status: 201 })
  create(@Ctx() ctx: RequestContext, @ZBody(Distribution.CreateRouteBody) body: Distribution.CreateRouteBody): Promise<Distribution.RouteDetail> {
    return this.routes.create(ctx, body);
  }

  @Post('routes/:id/stops')
  @RequirePermission('distribution.plan')
  @RoutePriority('P2')
  @Doc({ summary: 'Ajouter un arrêt : livraison d’une commande confirmée, visite ou enlèvement', response: Distribution.RouteDetail, status: 201 })
  addStop(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Distribution.AddStopBody) body: Distribution.AddStopBody): Promise<Distribution.RouteDetail> {
    return this.routes.addStop(ctx, p.id, body);
  }

  @Delete('routes/:id/stops/:childId')
  @RequirePermission('distribution.plan')
  @RoutePriority('P2')
  @Doc({ summary: 'Retirer un arrêt d’une tournée planifiée', response: Distribution.RouteDetail })
  removeStop(@Ctx() ctx: RequestContext, @ZParams(Distribution.StopParam) p: { id: string; childId: string }): Promise<Distribution.RouteDetail> {
    return this.routes.removeStop(ctx, p.id, p.childId);
  }

  @Post('routes/:id/load')
  @HttpCode(200)
  @RequirePermission('distribution.plan')
  @RoutePriority('P2')
  @Doc({ summary: 'Charger le véhicule : articles pour la vente directe et commandes à livrer', response: Distribution.RouteDetail })
  load(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Distribution.LoadBody) body: Distribution.LoadBody): Promise<Distribution.RouteDetail> {
    return this.routes.load(ctx, p.id, body);
  }

  @Post('routes/:id/stops/:childId/outcome')
  @HttpCode(200)
  @RequirePermission('distribution.read')
  @RoutePriority('P1')
  @Doc({ summary: 'Issue d’une livraison : livrée (encaissement éventuel) ou échouée (motif) — deliveries.execute ou distribution.plan', response: Distribution.RouteDetail })
  outcome(
    @Ctx() ctx: RequestContext,
    @ZParams(Distribution.StopParam) p: { id: string; childId: string },
    @ZBody(Distribution.DeliveryOutcomeBody) body: Distribution.DeliveryOutcomeBody,
  ): Promise<Distribution.RouteDetail> {
    return this.routes.deliveryOutcome(ctx, p.id, p.childId, body);
  }

  @Post('routes/:id/unload')
  @HttpCode(200)
  @RequirePermission('distribution.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Décharger le véhicule (restes, livraisons échouées) — routes.execute ou distribution.plan', response: Distribution.RouteDetail })
  unload(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Distribution.UnloadBody) body: Distribution.UnloadBody): Promise<Distribution.RouteDetail> {
    return this.routes.unload(ctx, p.id, body);
  }

  @Post('routes/:id/submit')
  @HttpCode(200)
  @RequirePermission('distribution.read')
  @RoutePriority('P1')
  @Doc({ summary: 'Clôturer la tournée : rapprochement figé par la base, espèces déclarées', response: Distribution.RouteDetail })
  submit(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Distribution.SubmitRouteBody) body: Distribution.SubmitRouteBody): Promise<Distribution.RouteDetail> {
    return this.routes.submit(ctx, p.id, body);
  }

  @Post('routes/:id/reconciliation')
  @HttpCode(200)
  @RequirePermission('routes.reconcile')
  @RoutePriority('P1')
  @Doc({ summary: 'Valider le rapprochement (autre personne) : écarts comptabilisés, espèces au coffre', response: Distribution.RouteDetail })
  validate(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Distribution.ValidateReconciliationBody) body: Distribution.ValidateReconciliationBody): Promise<Distribution.RouteDetail> {
    return this.routes.validate(ctx, p.id, body);
  }

  @Post('routes/:id/:action')
  @HttpCode(200)
  @RequirePermission('distribution.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Démarrer (routes.execute ou distribution.plan) ou annuler une tournée planifiée (motif)', response: Distribution.RouteDetail })
  act(@Ctx() ctx: RequestContext, @ZParams(Distribution.RouteActionParam) p: { id: string; action: 'start' | 'cancel' }, @ZBody(Distribution.OptionalReasonBody) body: { reason?: string }): Promise<Distribution.RouteDetail> {
    return this.routes.act(ctx, p.id, p.action, body.reason);
  }
}
