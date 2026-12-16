import { Controller, Delete, Get, HttpCode, Post, Put } from '@nestjs/common';
import { Ecommerce, IdParam, type Page, pageOf } from '@erp/contracts';
import type { RequestContext } from '@erp/kernel';
import { z } from 'zod';
import { ApiSurface, Ctx, Doc, RequirePermission, RoutePriority, ZBody, ZParams, ZQuery } from '../../platform';
import { ECOM_READ, OnlineOrders } from '../application/online-orders';
import { ShopAdmin } from '../application/shop-admin';

/** Administration de la boutique en ligne (lot K) : commandes, expéditions, tarifs, paiements, avis, paniers. */
@ApiSurface('ERP')
@Controller('erp/v1/ecommerce')
export class EcommerceAdminController {
  constructor(
    private readonly orders: OnlineOrders,
    private readonly admin: ShopAdmin,
  ) {}

  @Get('summary')
  @RequirePermission(ECOM_READ)
  @RoutePriority('P2')
  @Doc({ summary: 'Synthèse : à confirmer, à expédier, en livraison, avis, paniers inactifs, produits publiés', response: Ecommerce.EcomSummary })
  summary(@Ctx() ctx: RequestContext) {
    return this.orders.summary(ctx);
  }

  @Get('orders')
  @RequirePermission(ECOM_READ)
  @RoutePriority('P2')
  @Doc({ summary: 'Commandes web et mobile par file de travail', response: pageOf(Ecommerce.OnlineOrderRow) })
  list(@Ctx() ctx: RequestContext, @ZQuery(Ecommerce.OnlineOrderQuery) q: z.infer<typeof Ecommerce.OnlineOrderQuery>): Promise<Page<Ecommerce.OnlineOrderRow>> {
    return this.orders.list(ctx, q);
  }

  @Get('orders/:id')
  @RequirePermission(ECOM_READ)
  @RoutePriority('P2')
  @Doc({ summary: 'Commande en ligne : lignes, avantages, expéditions et suivi, tentatives de paiement', response: Ecommerce.OnlineOrderDetail })
  get(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }): Promise<Ecommerce.OnlineOrderDetail> {
    return this.orders.get(ctx, p.id);
  }

  @Post('orders/:id/shipments')
  @RequirePermission('shipments.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Créer l’expédition de la commande (transporteur, numéro de suivi)', response: Ecommerce.OnlineOrderDetail, status: 201 })
  createShipment(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Ecommerce.CreateShipmentBody) body: z.infer<typeof Ecommerce.CreateShipmentBody>): Promise<Ecommerce.OnlineOrderDetail> {
    return this.orders.createShipment(ctx, p.id, body);
  }

  @Post('orders/:id/shipments/:childId/status')
  @HttpCode(200)
  @RequirePermission('shipments.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Suivi : pris en charge, expédié (sortie de stock), en transit, livré, échec, retourné (stock réintégré)', response: Ecommerce.OnlineOrderDetail })
  updateShipment(@Ctx() ctx: RequestContext, @ZParams(Ecommerce.ShipmentParam) p: { id: string; childId: string }, @ZBody(Ecommerce.ShipmentStatusBody) body: z.infer<typeof Ecommerce.ShipmentStatusBody>): Promise<Ecommerce.OnlineOrderDetail> {
    return this.orders.updateShipment(ctx, p.id, p.childId, body);
  }

  @Post('orders/:id/:action')
  @HttpCode(200)
  @RequirePermission(['ecommerce.manage', 'orders.fulfil'])
  @RoutePriority('P2')
  @Doc({ summary: 'Confirmer après appel du client (réservations sans expiration), préparer, annuler (motif)', response: Ecommerce.OnlineOrderDetail })
  action(@Ctx() ctx: RequestContext, @ZParams(Ecommerce.OnlineOrderActionParam) p: { id: string; action: 'confirm' | 'prepare' | 'cancel' }, @ZBody(Ecommerce.OnlineOrderActionBody) body: { reason?: string }): Promise<Ecommerce.OnlineOrderDetail> {
    return this.orders.action(ctx, p.id, p.action, body.reason);
  }

  @Get('shipping-rates')
  @RequirePermission(ECOM_READ)
  @RoutePriority('P2')
  @Doc({ summary: 'Tarifs de livraison par wilaya et mode', response: z.array(Ecommerce.ShippingRate) })
  rates(@Ctx() ctx: RequestContext) {
    return this.admin.shippingRates(ctx);
  }

  @Put('shipping-rates')
  @RequirePermission('ecommerce.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Fixer le tarif d’un mode pour une ou plusieurs wilayas', response: z.array(Ecommerce.ShippingRate) })
  upsertRates(@Ctx() ctx: RequestContext, @ZBody(Ecommerce.UpsertShippingRatesBody) body: z.infer<typeof Ecommerce.UpsertShippingRatesBody>) {
    return this.admin.upsertShippingRates(ctx, body);
  }

  @Delete('shipping-rates/:id')
  @RequirePermission('ecommerce.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Retirer un tarif (mode indisponible pour la wilaya)', response: z.array(Ecommerce.ShippingRate) })
  removeRate(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }) {
    return this.admin.removeShippingRate(ctx, p.id);
  }

  @Get('payment-attempts')
  @RequirePermission(['ecommerce.manage', 'finance.read'])
  @RoutePriority('P2')
  @Doc({ summary: 'Tentatives de paiement en ligne', response: pageOf(Ecommerce.PaymentAttemptRow) })
  paymentAttempts(@Ctx() ctx: RequestContext, @ZQuery(Ecommerce.PaymentAttemptQuery) q: z.infer<typeof Ecommerce.PaymentAttemptQuery>) {
    return this.admin.paymentAttempts(ctx, q);
  }

  @Get('product-reviews')
  @RequirePermission(ECOM_READ)
  @RoutePriority('P2')
  @Doc({ summary: 'Avis produits à modérer, publiés ou refusés', response: pageOf(Ecommerce.ProductReviewRow) })
  reviews(@Ctx() ctx: RequestContext, @ZQuery(Ecommerce.ProductReviewQuery) q: z.infer<typeof Ecommerce.ProductReviewQuery>) {
    return this.admin.reviews(ctx, q);
  }

  @Post('product-reviews/:id/:action')
  @HttpCode(200)
  @RequirePermission('ecommerce.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Publier ou refuser un avis produit (motif)', response: Ecommerce.ProductReviewRow })
  moderate(@Ctx() ctx: RequestContext, @ZParams(Ecommerce.ReviewActionParam) p: { id: string; action: 'publish' | 'reject' }, @ZBody(Ecommerce.ReasonBody) body: { reason: string }) {
    return this.admin.moderate(ctx, p.id, p.action, body.reason);
  }

  @Get('carts')
  @RequirePermission(ECOM_READ)
  @RoutePriority('P2')
  @Doc({ summary: 'Paniers inactifs (plus de 24 h) ou abandonnés, valeur indicative', response: pageOf(Ecommerce.CartRow) })
  carts(@Ctx() ctx: RequestContext, @ZQuery(Ecommerce.CartQuery) q: z.infer<typeof Ecommerce.CartQuery>) {
    return this.admin.carts(ctx, q);
  }

  @Post('carts/sweep')
  @HttpCode(200)
  @RequirePermission('ecommerce.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Marquer abandonnés les paniers sans activité depuis N jours', response: z.object({ abandoned: z.number().int() }) })
  sweep(@Ctx() ctx: RequestContext, @ZBody(Ecommerce.SweepCartsBody) body: { idleDays: number }) {
    return this.admin.sweepCarts(ctx, body.idleDays);
  }
}
