import { Controller, Delete, Get, HttpCode, Patch, Post } from '@nestjs/common';
import { IdParam, Pricing } from '@erp/contracts';
import type { RequestContext } from '@erp/kernel';
import { z } from 'zod';
import { ApiSurface, Ctx, Doc, RequirePermission, RoutePriority, ZBody, ZParams, ZQuery } from '../../platform';
import { PricingAdmin } from '../application/pricing-admin';

const Created = z.object({ id: z.uuid() });

/** Tarification : listes, prix datés à paliers, attributions, simulation, promotions, coupons, dérogations. */
@ApiSurface('ERP')
@Controller('erp/v1')
export class ErpPricingController {
  constructor(private readonly admin: PricingAdmin) {}

  @Get('price-lists')
  @RequirePermission('prices.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Listes de prix', response: z.array(Pricing.PriceList) })
  lists(@Ctx() ctx: RequestContext): Promise<Pricing.PriceList[]> {
    return this.admin.lists(ctx);
  }

  @Post('price-lists')
  @RequirePermission('prices.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Créer une liste de prix (ex. prix négociés d’un grand compte)', response: Created, status: 201 })
  createList(@Ctx() ctx: RequestContext, @ZBody(Pricing.CreatePriceListBody) body: Pricing.CreatePriceListBody): Promise<{ id: string }> {
    return this.admin.createList(ctx, body);
  }

  @Patch('price-lists/:id')
  @HttpCode(204)
  @RequirePermission('prices.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Modifier une liste (nom, priorité, statut)' })
  updateList(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Pricing.UpdatePriceListBody) body: Pricing.UpdatePriceListBody): Promise<void> {
    return this.admin.updateList(ctx, p.id, body);
  }

  @Get('price-lists/:id/items')
  @RequirePermission('prices.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Prix d’une liste (en cours et programmés ; historique sur demande)', response: z.array(Pricing.PriceItem) })
  items(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZQuery(Pricing.PriceItemQuery) q: Pricing.PriceItemQuery): Promise<Pricing.PriceItem[]> {
    return this.admin.items(ctx, p.id, q);
  }

  @Get('price-items')
  @RequirePermission('prices.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Prix d’un article dans toutes les listes', response: z.array(Pricing.PriceItem) })
  variantPrices(@Ctx() ctx: RequestContext, @ZQuery(Pricing.PriceItemQuery) q: Pricing.PriceItemQuery): Promise<Pricing.PriceItem[]> {
    return this.admin.items(ctx, null, q);
  }

  @Post('price-lists/:id/items')
  @RequirePermission('prices.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Nouveau prix à partir d’une date (clôt la période en cours, motif obligatoire)', response: z.array(Pricing.PriceItem), status: 201 })
  setPrice(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Pricing.SetPriceBody) body: Pricing.SetPriceBody): Promise<Pricing.PriceItem[]> {
    return this.admin.setPrice(ctx, p.id, body);
  }

  @Post('price-items/:id/end')
  @HttpCode(204)
  @RequirePermission('prices.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Terminer un prix maintenant (motif obligatoire)' })
  endPrice(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Pricing.EndPriceBody) body: { reason: string }): Promise<void> {
    return this.admin.endPrice(ctx, p.id, body.reason);
  }

  @Get('price-lists/:id/assignments')
  @RequirePermission('prices.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Clients et segments qui reçoivent cette liste', response: z.array(Pricing.PriceAssignment) })
  assignments(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }): Promise<Pricing.PriceAssignment[]> {
    return this.admin.assignments(ctx, p.id);
  }

  @Post('price-lists/:id/assignments')
  @RequirePermission('prices.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Attribuer la liste à un client ou à un segment', response: Created, status: 201 })
  assign(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Pricing.CreateAssignmentBody) body: Pricing.CreateAssignmentBody): Promise<{ id: string }> {
    return this.admin.assign(ctx, p.id, body);
  }

  @Delete('price-assignments/:id')
  @HttpCode(204)
  @RequirePermission('prices.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Terminer une attribution' })
  endAssignment(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }): Promise<void> {
    return this.admin.endAssignment(ctx, p.id);
  }

  @Get('pricing/resolve')
  @RequirePermission('prices.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Simuler le prix serveur d’un article pour un client, une quantité et un canal', response: Pricing.ResolvedPrice })
  resolve(@Ctx() ctx: RequestContext, @ZQuery(Pricing.ResolveQuery) q: Pricing.ResolveQuery): Promise<Pricing.ResolvedPrice> {
    return this.admin.resolve(ctx, q);
  }

  @Get('promotions')
  @RequirePermission('prices.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Promotions', response: z.array(Pricing.Promotion) })
  promotions(@Ctx() ctx: RequestContext): Promise<Pricing.Promotion[]> {
    return this.admin.promotions(ctx);
  }

  @Post('promotions')
  @RequirePermission('promotions.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Créer une promotion (en brouillon)', response: Created, status: 201 })
  createPromotion(@Ctx() ctx: RequestContext, @ZBody(Pricing.CreatePromotionBody) body: Pricing.CreatePromotionBody): Promise<{ id: string }> {
    return this.admin.createPromotion(ctx, body);
  }

  @Post('promotions/:id/status')
  @HttpCode(204)
  @RequirePermission('promotions.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Activer, suspendre ou terminer une promotion (motif obligatoire)' })
  setStatus(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Pricing.SetPromotionStatusBody) body: Pricing.SetPromotionStatusBody): Promise<void> {
    return this.admin.setPromotionStatus(ctx, p.id, body);
  }

  @Get('promotions/:id/coupons')
  @RequirePermission('prices.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Coupons d’une promotion', response: z.array(Pricing.Coupon) })
  coupons(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }): Promise<Pricing.Coupon[]> {
    return this.admin.coupons(ctx, p.id);
  }

  @Post('promotions/:id/coupons')
  @RequirePermission('promotions.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Créer un coupon (la promotion n’est alors plus automatique)', response: Created, status: 201 })
  createCoupon(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Pricing.CreateCouponBody) body: Pricing.CreateCouponBody): Promise<{ id: string }> {
    return this.admin.createCoupon(ctx, p.id, body);
  }

  @Get('price-overrides')
  @RequirePermission('prices.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Demandes de dérogation de prix', response: z.array(Pricing.PriceOverride) })
  overrides(@Ctx() ctx: RequestContext, @ZQuery(Pricing.OverrideListQuery) q: { status?: Pricing.PriceOverride['status'] }): Promise<Pricing.PriceOverride[]> {
    return this.admin.overrides(ctx, q.status);
  }

  @Post('price-overrides/:id/decision')
  @HttpCode(204)
  @RequirePermission('prices.approve_override')
  @RoutePriority('P2')
  @Doc({ summary: 'Approuver ou refuser une dérogation (autre personne que le demandeur)' })
  decide(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Pricing.DecideOverrideBody) body: Pricing.DecideOverrideBody): Promise<void> {
    return this.admin.decideOverride(ctx, p.id, body);
  }
}
