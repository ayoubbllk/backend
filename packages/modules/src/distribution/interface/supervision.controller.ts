import { Controller, Delete, Get, HttpCode, Post } from '@nestjs/common';
import { IdParam, Supervision as S } from '@erp/contracts';
import type { RequestContext } from '@erp/kernel';
import { ApiSurface, Ctx, Doc, RequirePermission, RoutePriority, ZBody, ZParams, ZQuery } from '../../platform';
import { Supervision } from '../application/supervision';

/**
 * Suivi de la distribution dans l'application mobile. L'admin entreprise voit
 * toute la société et gère les sites des chefs de magasin ; le chef de magasin
 * voit les tournées qui ont chargé dans ses sites.
 */
@ApiSurface('MOBILE')
@Controller('mobile/v1/supervision')
export class MobileSupervisionController {
  constructor(private readonly supervision: Supervision) {}

  @Get('sites')
  @RequirePermission('distribution.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Les magasins et dépôts que je suis', response: S.MySites })
  sites(@Ctx() ctx: RequestContext): Promise<S.MySites> {
    return this.supervision.mySites(ctx);
  }

  @Get('routes')
  @RequirePermission('distribution.read')
  @RoutePriority('P2')
  // Admin : toutes les tournées du jour ; chef : celles qui ont chargé dans ses sites.
  @Doc({ summary: 'Tournées du jour que je suis', response: S.FollowedRoutes })
  routes(@Ctx() ctx: RequestContext, @ZQuery(S.RoutesQuery) query: S.RoutesQuery): Promise<S.FollowedRoutes> {
    return this.supervision.followedRoutes(ctx, query);
  }

  @Get('routes/:id')
  @RequirePermission('distribution.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Détail d’une tournée suivie : arrêts, chargement, stock, clôture', response: S.FollowedRouteDetail })
  route(@Ctx() ctx: RequestContext, @ZParams(IdParam) params: { id: string }): Promise<S.FollowedRouteDetail> {
    return this.supervision.followedRoute(ctx, params.id);
  }

  @Get('live')
  @RequirePermission('distribution.read')
  @RoutePriority('P2')
  // Carte en direct : où sont les camions des tournées du jour.
  @Doc({ summary: 'Tournées du jour avec la dernière position GPS de chaque camion', response: S.LiveRoutes })
  live(@Ctx() ctx: RequestContext): Promise<S.LiveRoutes> {
    return this.supervision.liveRoutes(ctx);
  }

  @Get('routes/:id/track')
  @RequirePermission('distribution.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Trajet GPS d’une tournée suivie (points dans l’ordre)', response: S.RouteTrack })
  track(@Ctx() ctx: RequestContext, @ZParams(IdParam) params: { id: string }, @ZQuery(S.TrackQuery) query: S.TrackQuery): Promise<S.RouteTrack> {
    return this.supervision.routeTrack(ctx, params.id, query);
  }

  @Get('routes/:id/eta')
  @RequirePermission('distribution.read')
  @RoutePriority('P2')
  // Circulation en direct avec TOMTOM_API_KEY (offre gratuite), sinon OSRM sans circulation.
  @Doc({ summary: 'Temps d’arrivée du camion au prochain client, par la route', response: S.RouteEtaResponse })
  eta(@Ctx() ctx: RequestContext, @ZParams(IdParam) params: { id: string }): Promise<S.RouteEtaResponse> {
    return this.supervision.routeEta(ctx, params.id);
  }

  @Get('closings')
  @RequirePermission('distribution.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Clôtures des tournées suivies : à valider et validées (7 jours)', response: S.FollowedClosings })
  closings(@Ctx() ctx: RequestContext, @ZQuery(S.ClosingsQuery) query: S.ClosingsQuery): Promise<S.FollowedClosings> {
    return this.supervision.closings(ctx, query);
  }

  @Post('routes/:id/reconciliation')
  @HttpCode(200)
  @RequirePermission('routes.reconcile')
  @RoutePriority('P1')
  @Doc({ summary: 'Valider la clôture (autre personne que le distributeur, motif) : écarts comptabilisés', response: S.FollowedRouteDetail })
  validateClosing(
    @Ctx() ctx: RequestContext,
    @ZParams(IdParam) params: { id: string },
    @ZBody(S.ValidateClosingBody) body: S.ValidateClosingBody,
  ): Promise<S.FollowedRouteDetail> {
    return this.supervision.validateClosing(ctx, params.id, body);
  }

  @Get('dashboard')
  @RequirePermission('distribution.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Tableau de bord mobile : ventes, tournées du jour, clôtures à valider, commandes app, encours', response: S.MobileDashboard })
  dashboard(@Ctx() ctx: RequestContext, @ZQuery(S.DashboardQuery) query: S.DashboardQuery): Promise<S.MobileDashboard> {
    return this.supervision.dashboard(ctx, query);
  }

  @Get('supervisors')
  @RequirePermission('supervisors.manage')
  @RoutePriority('P3')
  @Doc({ summary: 'Chefs de magasin et leurs sites', response: S.SupervisorList })
  supervisors(@Ctx() ctx: RequestContext): Promise<S.SupervisorList> {
    return this.supervision.supervisors(ctx);
  }

  @Post('supervisors/:id/sites')
  @HttpCode(201)
  @RequirePermission('supervisors.manage')
  @RoutePriority('P3')
  @Doc({ summary: 'Donner un magasin ou un dépôt à suivre à un chef', status: 201, response: S.Supervisor })
  addSite(
    @Ctx() ctx: RequestContext,
    @ZParams(IdParam) params: { id: string },
    @ZBody(S.AddSupervisorSiteBody) body: S.AddSupervisorSiteBody,
  ): Promise<S.Supervisor> {
    return this.supervision.addSite(ctx, params.id, body);
  }

  @Delete('supervisors/:id/sites/:assignmentId')
  @HttpCode(200)
  @RequirePermission('supervisors.manage')
  @RoutePriority('P3')
  @Doc({ summary: 'Retirer un site à un chef (il ne le voit plus)', response: S.Supervisor })
  removeSite(@Ctx() ctx: RequestContext, @ZParams(S.SupervisorSiteParams) params: S.SupervisorSiteParams): Promise<S.Supervisor> {
    return this.supervision.removeSite(ctx, params.id, params.assignmentId);
  }
}
