import { Controller, Delete, Get, HttpCode, Post, Put, Req, Res } from '@nestjs/common';
import { Catalog, Ecommerce, IdParam, type Page, pageOf } from '@erp/contracts';
import type { RequestContext } from '@erp/kernel';
import { CatalogQueries } from '../../catalog';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  ApiSurface,
  Ctx,
  Doc,
  IdempotencyKey,
  preferredLocale,
  Public,
  RateLimit,
  RequirePermission,
  RoutePriority,
  ZBody,
  ZParams,
  ZQuery,
} from '../../platform';
import { Carts } from '../application/carts';
import { Checkout } from '../application/checkout';
import { ShopContext } from '../application/shop-context';

/** Surface boutique : pool de connexions séparé, jamais prioritaire sur la caisse. */
@ApiSurface('WEB')
@Controller('shop/v1')
export class ShopController {
  constructor(
    private readonly shop: ShopContext,
    private readonly catalog: CatalogQueries,
    private readonly carts: Carts,
    private readonly checkout: Checkout,
  ) {}

  @Public()
  @Get('products')
  @RoutePriority('P3')
  @Doc({ summary: 'Catalogue public (cacheable)', response: pageOf(Catalog.ShopProduct) })
  async products(
    @Req() request: FastifyRequest,
    @ZQuery(Catalog.ShopProductQuery) query: Catalog.ShopProductQuery,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<Page<Catalog.ShopProduct>> {
    const page = await this.catalog.listShopProducts(this.shop.visitor(request.trace, preferredLocale(request)), query);
    void reply.header('cache-control', 'public, max-age=60, s-maxage=300').header('vary', 'accept-language');
    return page;
  }

  @Get('cart')
  @RequirePermission('shop.order')
  @RoutePriority('P2')
  @Doc({ summary: 'Panier du client (prix indicatifs)', response: Ecommerce.CartResponse })
  cart(@Ctx() ctx: RequestContext, @Res({ passthrough: true }) reply: FastifyReply): Promise<Ecommerce.CartResponse> {
    void reply.header('cache-control', 'no-store');
    return this.carts.view(ctx);
  }

  @Put('cart/items')
  @RequirePermission('shop.order')
  @RoutePriority('P2')
  @Doc({ summary: 'Ajouter ou modifier un article du panier', response: Ecommerce.CartResponse })
  setItem(@Ctx() ctx: RequestContext, @ZBody(Ecommerce.CartItemBody) body: Ecommerce.CartItemBody): Promise<Ecommerce.CartResponse> {
    return this.carts.setItem(ctx, body);
  }

  @Delete('cart/items/:id')
  @RequirePermission('shop.order')
  @RoutePriority('P2')
  @Doc({ summary: 'Retirer un article du panier', response: Ecommerce.CartResponse })
  removeItem(@Ctx() ctx: RequestContext, @ZParams(IdParam) params: { id: string }): Promise<Ecommerce.CartResponse> {
    return this.carts.removeItem(ctx, params.id);
  }

  @Post('checkout/quote')
  @HttpCode(200)
  @RequirePermission('shop.order')
  @RoutePriority('P2')
  @Doc({ summary: 'Aperçu des totaux : promotions, code promo, frais de port et livraison offerte', response: Ecommerce.CheckoutQuote })
  quote(@Ctx() ctx: RequestContext, @ZBody(Ecommerce.CheckoutQuoteBody) body: Ecommerce.CheckoutQuoteBody): Promise<Ecommerce.CheckoutQuote> {
    return this.checkout.quote(ctx, body);
  }

  @Post('checkout')
  @RequirePermission('shop.order')
  @RoutePriority('P2')
  @RateLimit({ points: 10, windowSeconds: 60, by: 'user' })
  @Doc({ summary: 'Passer commande (réservation du stock, paiement à la livraison)', response: Ecommerce.CheckoutResult, status: 201 })
  placeOrder(
    @Ctx() ctx: RequestContext,
    @IdempotencyKey() key: string,
    @ZBody(Ecommerce.CheckoutBody) body: Ecommerce.CheckoutBody,
  ): Promise<Ecommerce.CheckoutResult> {
    return this.checkout.execute(ctx, body, key);
  }
}
