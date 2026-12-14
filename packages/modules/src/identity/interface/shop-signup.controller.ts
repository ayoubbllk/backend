import { Controller, HttpCode, Post, Req } from '@nestjs/common';
import { Auth } from '@erp/contracts';
import type { FastifyRequest } from 'fastify';
import { ApiSurface, Doc, Public, RateLimit, RoutePriority, ZBody } from '../../platform';
import { ShopPasswordReset } from '../application/shop-password-reset';
import { ShopSignup } from '../application/shop-signup';

/**
 * Inscription des clients de la boutique (site et application mobile Flutter).
 * Après /verify-email, le client se connecte avec /shop/v1/auth/login.
 */
@ApiSurface('WEB')
@Controller('shop/v1/auth')
export class ShopSignupController {
  constructor(
    private readonly signup: ShopSignup,
    private readonly passwordReset: ShopPasswordReset,
  ) {}

  @Public()
  @Post('register')
  @HttpCode(202)
  @RoutePriority('P2')
  @RateLimit({ points: 10, windowSeconds: 3600, by: 'ip' })
  // Réponse identique si l'adresse a déjà un compte : un e-mail l'invite alors à se connecter.
  @Doc({ summary: 'Créer un compte client (code envoyé par e-mail)', status: 202, response: Auth.CodeSentResponse })
  register(@ZBody(Auth.RegisterBody) body: Auth.RegisterBody, @Req() request: FastifyRequest): Promise<Auth.CodeSentResponse> {
    return this.signup.register({ ...body, ip: request.ip }, request.trace);
  }

  @Public()
  @Post('verify-email')
  @HttpCode(204)
  @RoutePriority('P1')
  @RateLimit({ points: 30, windowSeconds: 900, by: 'ip' })
  @Doc({ summary: 'Valider le code reçu par e-mail (active le compte)', status: 204 })
  async verifyEmail(@ZBody(Auth.VerifyEmailBody) body: Auth.VerifyEmailBody, @Req() request: FastifyRequest): Promise<void> {
    await this.signup.verify({ ...body, ip: request.ip }, request.trace);
  }

  @Public()
  @Post('resend-code')
  @HttpCode(202)
  @RoutePriority('P2')
  @RateLimit({ points: 10, windowSeconds: 3600, by: 'ip' })
  @Doc({ summary: 'Renvoyer un code de vérification', status: 202, response: Auth.CodeSentResponse })
  resendCode(@ZBody(Auth.ResendCodeBody) body: Auth.ResendCodeBody, @Req() request: FastifyRequest): Promise<Auth.CodeSentResponse> {
    return this.signup.resend(body.email, request.ip, request.trace);
  }

  @Public()
  @Post('forgot-password')
  @HttpCode(202)
  @RoutePriority('P2')
  @RateLimit({ points: 10, windowSeconds: 3600, by: 'ip' })
  // Réponse identique que l'adresse ait un compte ou non.
  @Doc({ summary: 'Mot de passe oublié : code envoyé par e-mail', status: 202, response: Auth.CodeSentResponse })
  forgotPassword(@ZBody(Auth.ForgotPasswordBody) body: Auth.ForgotPasswordBody, @Req() request: FastifyRequest): Promise<Auth.CodeSentResponse> {
    return this.passwordReset.forgot({ ...body, ip: request.ip }, request.trace);
  }

  @Public()
  @Post('reset-password')
  @HttpCode(204)
  @RoutePriority('P1')
  @RateLimit({ points: 30, windowSeconds: 900, by: 'ip' })
  // Déconnecte toutes les sessions du compte : l'application doit refaire /auth/login.
  @Doc({ summary: 'Nouveau mot de passe avec le code reçu par e-mail', status: 204 })
  async resetPassword(@ZBody(Auth.ResetPasswordBody) body: Auth.ResetPasswordBody, @Req() request: FastifyRequest): Promise<void> {
    await this.passwordReset.reset({ ...body, ip: request.ip }, request.trace);
  }
}
