import { Controller, HttpCode, Post, Req } from '@nestjs/common';
import { Ecommerce, MobileShop } from '@erp/contracts';
import type { RequestContext } from '@erp/kernel';
import type { FastifyRequest } from 'fastify';
import { ApiSurface, Ctx, Doc, IdempotencyKey, preferredLocale, Public, RateLimit, RequirePermission, RoutePriority, ZBody } from '../../platform';
import { MobileCheckout } from '../application/mobile-checkout';
import { ShopContext } from '../application/shop-context';

/**
 * Commande depuis l'application mobile (canal MOBILE) : le panier est envoyé avec
 * la commande. Client connecté (adresse du compte) ou invité sans compte.
 */
@ApiSurface('WEB')
@Controller('shop/v1/mobile')
export class MobileShopController {
  constructor(
    private readonly shop: ShopContext,
    private readonly checkout: MobileCheckout,
  ) {}

  @Post('checkout/quote')
  @HttpCode(200)
  @RequirePermission('shop.order')
  @RoutePriority('P2')
  @Doc({ summary: 'Mobile : totaux du panier (promotions, frais de port) sans commander', response: Ecommerce.CheckoutQuote })
  quote(@Ctx() ctx: RequestContext, @ZBody(MobileShop.MobileQuoteBody) body: MobileShop.MobileQuoteBody): Promise<Ecommerce.CheckoutQuote> {
    return this.checkout.quote(ctx, body);
  }

  @Post('checkout')
  @RequirePermission('shop.order')
  @RoutePriority('P2')
  @RateLimit({ points: 10, windowSeconds: 60, by: 'user' })
  @Doc({ summary: 'Mobile : passer commande (paiement à la livraison)', response: MobileShop.MobileCheckoutResult, status: 201 })
  place(
    @Ctx() ctx: RequestContext,
    @IdempotencyKey() key: string,
    @ZBody(MobileShop.MobileCheckoutBody) body: MobileShop.MobileCheckoutBody,
  ): Promise<MobileShop.MobileCheckoutResult> {
    return this.checkout.place(ctx, body, key);
  }

  @Public()
  @Post('guest/checkout/quote')
  @HttpCode(200)
  @RoutePriority('P2')
  @RateLimit({ points: 30, windowSeconds: 60, by: 'ip' })
  @Doc({ summary: 'Mobile sans compte : totaux du panier pour une adresse', response: Ecommerce.CheckoutQuote })
  guestQuote(@Req() request: FastifyRequest, @ZBody(MobileShop.GuestQuoteBody) body: MobileShop.GuestQuoteBody): Promise<Ecommerce.CheckoutQuote> {
    return this.checkout.guestQuote(this.shop.visitor(request.trace, preferredLocale(request)), body);
  }

  @Public()
  @Post('guest/checkout')
  @RoutePriority('P2')
  @RateLimit({ points: 5, windowSeconds: 60, by: 'ip' })
  @Doc({ summary: 'Mobile sans compte : passer commande (paiement à la livraison)', response: MobileShop.MobileCheckoutResult, status: 201 })
  guestPlace(
    @Req() request: FastifyRequest,
    @IdempotencyKey() key: string,
    @ZBody(MobileShop.GuestCheckoutBody) body: MobileShop.GuestCheckoutBody,
  ): Promise<MobileShop.MobileCheckoutResult> {
    return this.checkout.guestPlace(this.shop.visitor(request.trace, preferredLocale(request)), body, key);
  }
}
