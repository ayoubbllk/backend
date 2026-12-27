import { Controller, Delete, Get, HttpCode, Patch, Post, Put, Req, Res } from '@nestjs/common';
import { Catalog, Ecommerce, IdParam, type Page, pageOf } from '@erp/contracts';
import type { RequestContext } from '@erp/kernel';
import { CatalogQueries } from '../../catalog';
import { CustomerAccount } from '../../sales';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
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
import { ShopQueries } from '../application/shop-queries';

const PUBLIC_CACHE = 'public, max-age=60, s-maxage=300';

/** Surface boutique : pool de connexions séparé, jamais prioritaire sur la caisse. */
@ApiSurface('WEB')
@Controller('shop/v1')
export class ShopController {
  constructor(
    private readonly shop: ShopContext,
    private readonly catalog: CatalogQueries,
    private readonly carts: Carts,
    private readonly checkout: Checkout,
    private readonly queries: ShopQueries,
    private readonly account: CustomerAccount,
  ) {}

  // ── Catalogue public ────────────────────────────────────────────────

  @Public()
  @Get('categories')
  @RoutePriority('P3')
  @Doc({ summary: 'Catégories publiées (à plat, arbre par parentId)', response: z.array(Catalog.ShopCategory) })
  async categories(@Req() request: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply): Promise<Catalog.ShopCategory[]> {
    const items = await this.catalog.listShopCategories(this.shop.visitor(request.trace, preferredLocale(request)));
    void reply.header('cache-control', PUBLIC_CACHE).header('vary', 'accept-language');
    return items;
  }

  @Public()
  @Get('products/:slug')
  @RoutePriority('P3')
  @Doc({ summary: 'Fiche produit : variantes, unités de vente et prix indicatif', response: Catalog.ShopProductDetail })
  async product(
    @Req() request: FastifyRequest,
    @ZParams(Catalog.ShopProductParams) params: { slug: string },
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<Catalog.ShopProductDetail> {
    const product = await this.catalog.getShopProduct(this.shop.visitor(request.trace, preferredLocale(request)), params.slug);
    void reply.header('cache-control', PUBLIC_CACHE).header('vary', 'accept-language');
    return product;
  }

  @Public()
  @Get('barcodes/:code')
  @RoutePriority('P3')
  @Doc({ summary: 'Produit publié correspondant à un code-barres scanné (ou à un SKU)', response: Catalog.ShopBarcodeMatch })
  async productByBarcode(
    @Req() request: FastifyRequest,
    @ZParams(Catalog.ShopBarcodeParams) params: { code: string },
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<Catalog.ShopBarcodeMatch> {
    const match = await this.catalog.findShopProductByBarcode(this.shop.visitor(request.trace, preferredLocale(request)), params.code);
    void reply.header('cache-control', PUBLIC_CACHE).header('vary', 'accept-language');
    return match;
  }

  @Public()
  @Get('shipping-rates')
  @RoutePriority('P3')
  @Doc({ summary: 'Modes et frais de livraison pour une wilaya', response: z.array(Ecommerce.ShopShippingRate) })
  async shippingRates(
    @Req() request: FastifyRequest,
    @ZQuery(Ecommerce.ShippingRatesQuery) query: Ecommerce.ShippingRatesQuery,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<Ecommerce.ShopShippingRate[]> {
    const rates = await this.queries.shippingRates(this.shop.visitor(request.trace, preferredLocale(request)), query.wilayaCode);
    void reply.header('cache-control', PUBLIC_CACHE);
    return rates;
  }

  // ── Compte client : commandes et adresses ───────────────────────────

  @Get('orders')
  @RequirePermission('shop.order')
  @RoutePriority('P2')
  @Doc({ summary: 'Mes commandes (toutes origines : boutique, caisse, terrain)', response: pageOf(Ecommerce.MyOrderSummary) })
  myOrders(
    @Ctx() ctx: RequestContext,
    @ZQuery(Ecommerce.MyOrderListQuery) query: Ecommerce.MyOrderListQuery,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<Page<Ecommerce.MyOrderSummary>> {
    void reply.header('cache-control', 'no-store');
    return this.account.listOrders(ctx, query);
  }

  @Get('orders/:id')
  @RequirePermission('shop.order')
  @RoutePriority('P2')
  @Doc({ summary: 'Détail d’une de mes commandes', response: Ecommerce.MyOrderDetail })
  myOrder(
    @Ctx() ctx: RequestContext,
    @ZParams(IdParam) params: { id: string },
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<Ecommerce.MyOrderDetail> {
    void reply.header('cache-control', 'no-store');
    return this.account.getOrder(ctx, params.id);
  }

  @Get('orders/:id/tracking')
  @RequirePermission('shop.order')
  @RoutePriority('P2')
  @Doc({ summary: 'Suivi de livraison d’une de mes commandes', response: Ecommerce.OrderTracking })
  async myOrderTracking(
    @Ctx() ctx: RequestContext,
    @ZParams(IdParam) params: { id: string },
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<Ecommerce.OrderTracking> {
    await this.account.assertOwnOrder(ctx, params.id);
    void reply.header('cache-control', 'no-store');
    return this.queries.tracking(ctx, params.id);
  }

  @Get('account/profile')
  @RequirePermission('shop.account')
  @RoutePriority('P2')
  @Doc({ summary: 'Mon profil (nom, e-mail, téléphone, rôles)', response: Ecommerce.AccountProfile })
  profile(@Ctx() ctx: RequestContext, @Res({ passthrough: true }) reply: FastifyReply): Promise<Ecommerce.AccountProfile> {
    void reply.header('cache-control', 'no-store');
    return this.account.profile(ctx);
  }

  @Patch('account/profile')
  @RequirePermission('shop.account')
  @RoutePriority('P2')
  @RateLimit({ points: 20, windowSeconds: 3600, by: 'user' })
  @Doc({ summary: 'Mon prénom et mon nom (écran « Comment vous appelez-vous ? »)', response: Ecommerce.AccountProfile })
  updateProfile(@Ctx() ctx: RequestContext, @ZBody(Ecommerce.UpdateProfileBody) body: Ecommerce.UpdateProfileBody): Promise<Ecommerce.AccountProfile> {
    return this.account.updateName(ctx, body);
  }

  @Get('account/addresses')
  @RequirePermission('shop.account')
  @RoutePriority('P2')
  @Doc({ summary: 'Mes adresses de livraison', response: z.array(Ecommerce.CustomerAddress) })
  addresses(@Ctx() ctx: RequestContext, @Res({ passthrough: true }) reply: FastifyReply): Promise<Ecommerce.CustomerAddress[]> {
    void reply.header('cache-control', 'no-store');
    return this.account.listAddresses(ctx);
  }

  @Post('account/addresses')
  @RequirePermission('shop.account')
  @RoutePriority('P2')
  @RateLimit({ points: 20, windowSeconds: 3600, by: 'user' })
  @Doc({ summary: 'Ajouter une adresse de livraison', response: Ecommerce.CustomerAddress, status: 201 })
  addAddress(@Ctx() ctx: RequestContext, @ZBody(Ecommerce.CreateAddressBody) body: Ecommerce.CreateAddressBody): Promise<Ecommerce.CustomerAddress> {
    return this.account.addAddress(ctx, body);
  }

  // ── Panier et commande ──────────────────────────────────────────────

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
    void reply.header('cache-control', PUBLIC_CACHE).header('vary', 'accept-language');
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
