import { Controller, Delete, Get, HttpCode, Patch, Post } from '@nestjs/common';
import { Artisan, IdParam, type Page, pageOf } from '@erp/contracts';
import type { RequestContext } from '@erp/kernel';
import { z } from 'zod';
import { ApiSurface, Ctx, Doc, RequirePermission, RoutePriority, ZBody, ZParams, ZQuery } from '../../platform';
import { Artisans } from '../application/artisans';
import { ServiceRequests } from '../application/requests';

const READ = ['artisans.manage', 'artisans.verify'];

/** Artisans (lot J) : profils et vérification, zones, règles d'avantages, demandes, devis, rendez-vous, avis. */
@ApiSurface('ERP')
@Controller('erp/v1')
export class ArtisanController {
  constructor(
    private readonly artisans: Artisans,
    private readonly requests: ServiceRequests,
  ) {}

  @Get('artisans/summary')
  @RequirePermission(READ)
  @RoutePriority('P2')
  @Doc({ summary: 'Synthèse : artisans à vérifier, vérifiés, premium, demandes ouvertes, avis à modérer', response: Artisan.ArtisanSummaryKpis })
  kpis(@Ctx() ctx: RequestContext) {
    return this.artisans.kpis(ctx);
  }

  @Get('artisans/specialties')
  @RequirePermission(READ)
  @RoutePriority('P2')
  @Doc({ summary: 'Métiers (référentiel)', response: z.array(Artisan.Specialty) })
  specialties(@Ctx() ctx: RequestContext): Promise<Artisan.Specialty[]> {
    return this.artisans.specialties(ctx);
  }

  @Get('artisans/benefit-rules')
  @RequirePermission(READ)
  @RoutePriority('P2')
  @Doc({ summary: 'Règles d’avantages par palier (seuils saisis, jamais codés)', response: z.array(Artisan.BenefitRule) })
  benefitRules(@Ctx() ctx: RequestContext): Promise<Artisan.BenefitRule[]> {
    return this.artisans.benefitRules(ctx);
  }

  @Get('artisans/price-lists')
  @RequirePermission(READ)
  @RoutePriority('P2')
  @Doc({ summary: 'Listes de prix des paliers artisans', response: z.array(Artisan.ArtisanPriceList) })
  priceLists(@Ctx() ctx: RequestContext) {
    return this.artisans.priceLists(ctx);
  }

  @Post('artisans/benefit-rules')
  @RequirePermission('artisans.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Nouvelle règle d’un palier (la précédente s’arrête la veille)', response: z.array(Artisan.BenefitRule), status: 201 })
  createBenefitRule(@Ctx() ctx: RequestContext, @ZBody(Artisan.CreateBenefitRuleBody) body: z.infer<typeof Artisan.CreateBenefitRuleBody>): Promise<Artisan.BenefitRule[]> {
    return this.artisans.createBenefitRule(ctx, body);
  }

  @Post('artisans/tiers/recompute')
  @HttpCode(200)
  @RequirePermission('artisans.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Recalculer les paliers des artisans vérifiés (achats facturés sur 12 mois)', response: Artisan.TierRecomputeResult })
  recompute(@Ctx() ctx: RequestContext) {
    return this.artisans.recomputeTiers(ctx);
  }

  @Get('artisans')
  @RequirePermission(READ)
  @RoutePriority('P2')
  @Doc({ summary: 'Artisans (recherche, statut, palier, métier, wilaya)', response: pageOf(Artisan.ArtisanSummary) })
  list(@Ctx() ctx: RequestContext, @ZQuery(Artisan.ArtisanListQuery) q: z.infer<typeof Artisan.ArtisanListQuery>): Promise<Page<Artisan.ArtisanSummary>> {
    return this.artisans.list(ctx, q);
  }

  @Post('artisans')
  @RequirePermission('artisans.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Inscrire un artisan à partir d’une fiche client et de son compte de connexion (profil à vérifier)', response: Artisan.ArtisanDetail, status: 201 })
  register(@Ctx() ctx: RequestContext, @ZBody(Artisan.RegisterArtisanBody) body: z.infer<typeof Artisan.RegisterArtisanBody>): Promise<Artisan.ArtisanDetail> {
    return this.artisans.register(ctx, body);
  }

  @Get('artisans/:id')
  @RequirePermission(READ)
  @RoutePriority('P2')
  @Doc({ summary: 'Profil artisan : métiers, zones, palier, achats 12 mois, avis, historique', response: Artisan.ArtisanDetail })
  get(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }): Promise<Artisan.ArtisanDetail> {
    return this.artisans.get(ctx, p.id);
  }

  @Patch('artisans/:id')
  @RequirePermission('artisans.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Modifier la raison sociale, la présentation ou les métiers', response: Artisan.ArtisanDetail })
  update(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Artisan.UpdateArtisanBody) body: z.infer<typeof Artisan.UpdateArtisanBody>): Promise<Artisan.ArtisanDetail> {
    return this.artisans.update(ctx, p.id, body);
  }

  @Post('artisans/:id/areas')
  @RequirePermission('artisans.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Ajouter une zone d’intervention', response: Artisan.ArtisanDetail, status: 201 })
  addArea(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Artisan.AddAreaBody) body: z.infer<typeof Artisan.AddAreaBody>): Promise<Artisan.ArtisanDetail> {
    return this.artisans.addArea(ctx, p.id, body);
  }

  @Delete('artisans/:id/areas/:childId')
  @RequirePermission('artisans.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Retirer une zone d’intervention (au moins une reste)', response: Artisan.ArtisanDetail })
  removeArea(@Ctx() ctx: RequestContext, @ZParams(Artisan.ChildParam) p: { id: string; childId: string }): Promise<Artisan.ArtisanDetail> {
    return this.artisans.removeArea(ctx, p.id, p.childId);
  }

  @Post('artisans/:id/:action')
  @HttpCode(200)
  @RequirePermission(READ)
  @RoutePriority('P2')
  @Doc({ summary: 'Vérifier, refuser, suspendre, rétablir (artisans.verify, autre personne que l’inscripteur) ou soumettre à nouveau', response: Artisan.ArtisanDetail })
  action(
    @Ctx() ctx: RequestContext,
    @ZParams(Artisan.ArtisanActionParam) p: { id: string; action: 'verify' | 'reject' | 'resubmit' | 'suspend' | 'reinstate' },
    @ZBody(Artisan.ReasonBody) body: { reason: string },
  ): Promise<Artisan.ArtisanDetail> {
    return this.artisans.action(ctx, p.id, p.action, body.reason);
  }

  // ------------------------------------------------------------ demandes de service

  @Get('service-requests')
  @RequirePermission(READ)
  @RoutePriority('P2')
  @Doc({ summary: 'Demandes de service', response: pageOf(Artisan.RequestSummary) })
  requestList(@Ctx() ctx: RequestContext, @ZQuery(Artisan.RequestListQuery) q: z.infer<typeof Artisan.RequestListQuery>): Promise<Page<Artisan.RequestSummary>> {
    return this.requests.list(ctx, q);
  }

  @Post('service-requests')
  @RequirePermission('artisans.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Saisir une demande au nom d’un client', response: Artisan.RequestDetail, status: 201 })
  createRequest(@Ctx() ctx: RequestContext, @ZBody(Artisan.CreateRequestBody) body: z.infer<typeof Artisan.CreateRequestBody>): Promise<Artisan.RequestDetail> {
    return this.requests.create(ctx, body);
  }

  @Get('service-requests/:id')
  @RequirePermission(READ)
  @RoutePriority('P2')
  @Doc({ summary: 'Demande : artisans sollicités, devis, rendez-vous, avis', response: Artisan.RequestDetail })
  getRequest(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }): Promise<Artisan.RequestDetail> {
    return this.requests.get(ctx, p.id);
  }

  @Get('service-requests/:id/candidates')
  @RequirePermission(READ)
  @RoutePriority('P2')
  @Doc({ summary: 'Artisans vérifiés du métier, ceux de la wilaya d’abord', response: z.array(Artisan.Candidate) })
  candidates(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }) {
    return this.requests.candidates(ctx, p.id);
  }

  @Post('service-requests/:id/invitations')
  @HttpCode(200)
  @RequirePermission('artisans.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Solliciter des artisans vérifiés', response: Artisan.RequestDetail })
  invite(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Artisan.InviteBody) body: { artisanIds: string[] }): Promise<Artisan.RequestDetail> {
    return this.requests.invite(ctx, p.id, body.artisanIds);
  }

  @Post('service-requests/:id/quotes')
  @RequirePermission('artisans.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Enregistrer le devis d’un artisan sollicité', response: Artisan.RequestDetail, status: 201 })
  recordQuote(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Artisan.RecordQuoteBody) body: z.infer<typeof Artisan.RecordQuoteBody>): Promise<Artisan.RequestDetail> {
    return this.requests.recordQuote(ctx, p.id, body);
  }

  @Post('service-requests/:id/quotes/:childId/accept')
  @HttpCode(200)
  @RequirePermission('artisans.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Accepter un devis au nom du client (les autres sont refusés)', response: Artisan.RequestDetail })
  acceptQuote(@Ctx() ctx: RequestContext, @ZParams(Artisan.ChildParam) p: { id: string; childId: string }): Promise<Artisan.RequestDetail> {
    return this.requests.acceptQuote(ctx, p.id, p.childId);
  }

  @Post('service-requests/:id/appointment')
  @HttpCode(200)
  @RequirePermission('artisans.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Fixer ou reporter le rendez-vous', response: Artisan.RequestDetail })
  schedule(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Artisan.ScheduleBody) body: { scheduledAt: string }): Promise<Artisan.RequestDetail> {
    return this.requests.schedule(ctx, p.id, body.scheduledAt);
  }

  @Post('service-requests/:id/appointment/:outcome')
  @HttpCode(200)
  @RequirePermission('artisans.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Intervention réalisée ou artisan absent (le jour venu)', response: Artisan.RequestDetail })
  outcome(@Ctx() ctx: RequestContext, @ZParams(Artisan.OutcomeParam) p: { id: string; outcome: 'done' | 'no-show' }): Promise<Artisan.RequestDetail> {
    return this.requests.outcome(ctx, p.id, p.outcome);
  }

  @Post('service-requests/:id/cancel')
  @HttpCode(200)
  @RequirePermission('artisans.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Annuler une demande (motif)', response: Artisan.RequestDetail })
  cancel(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Artisan.ReasonBody) body: { reason: string }): Promise<Artisan.RequestDetail> {
    return this.requests.cancel(ctx, p.id, body.reason);
  }

  @Post('service-requests/:id/review')
  @RequirePermission('artisans.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Recueillir l’avis du client (à modérer par une autre personne)', response: Artisan.RequestDetail, status: 201 })
  review(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Artisan.ReviewBody) body: { rating: number; comment?: string }): Promise<Artisan.RequestDetail> {
    return this.requests.review(ctx, p.id, body);
  }

  @Get('artisan-reviews')
  @RequirePermission(READ)
  @RoutePriority('P2')
  @Doc({ summary: 'Avis des clients sur les interventions', response: pageOf(Artisan.ReviewRow) })
  reviews(@Ctx() ctx: RequestContext, @ZQuery(Artisan.ReviewListQuery) q: z.infer<typeof Artisan.ReviewListQuery>): Promise<Page<Artisan.ReviewRow>> {
    return this.requests.reviews(ctx, q);
  }

  @Post('artisan-reviews/:id/:action')
  @HttpCode(200)
  @RequirePermission('artisans.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Publier (note de l’artisan recalculée) ou refuser un avis', response: Artisan.ReviewRow })
  moderate(@Ctx() ctx: RequestContext, @ZParams(Artisan.ReviewActionParam) p: { id: string; action: 'publish' | 'reject' }, @ZBody(Artisan.ReasonBody) body: { reason: string }): Promise<Artisan.ReviewRow> {
    return this.requests.moderate(ctx, p.id, p.action, body.reason);
  }
}
