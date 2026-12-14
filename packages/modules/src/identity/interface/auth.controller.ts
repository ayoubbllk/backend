import type {} from '@fastify/cookie';
import { Controller, Get, HttpCode, Inject, Post, Req, Res, type Type } from '@nestjs/common';
import { Auth } from '@erp/contracts';
import { AppError, type Audience, type RequestContext } from '@erp/kernel';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { ApiSurface, Ctx, Doc, Public, RateLimit, RoutePriority, ZBody } from '../../platform';
import { Authenticate, type IssuedSession } from '../application/authenticate';
import { Logout } from '../application/logout';
import { RefreshSession } from '../application/refresh-session';
import {
  IDENTITY_OPTIONS,
  type IdentityOptions,
  loginRefreshTransport,
  type RefreshTransport,
  refreshTransport,
  usesRefreshCookie,
} from '../identity.options';

const REFRESH_COOKIE = 'rt';

/**
 * Contrôleur d'authentification d'une surface. Une instance par surface : le
 * préfixe fixe l'audience du jeton émis (un jeton boutique n'ouvre jamais l'ERP).
 */
export function createAuthController(audience: Audience, prefix: string): Type<unknown> {
  const cookiePath = `/${prefix}/auth`;

  @ApiSurface(audience)
  @Controller(`${prefix}/auth`)
  class AuthController {
    constructor(
      private readonly authenticate: Authenticate,
      private readonly refreshSession: RefreshSession,
      private readonly logoutSession: Logout,
      @Inject(IDENTITY_OPTIONS) private readonly options: IdentityOptions,
    ) {}

    @Public()
    @Post('login')
    @HttpCode(200)
    @RoutePriority('P1')
    @RateLimit({ points: 30, windowSeconds: 60, by: 'ip' })
    @Doc({ summary: 'Connexion', response: Auth.TokenResponse })
    async login(
      @ZBody(Auth.LoginBody) body: Auth.LoginBody,
      @Req() request: FastifyRequest,
      @Res({ passthrough: true }) reply: FastifyReply,
    ): Promise<Auth.TokenResponse> {
      const issued = await this.authenticate.execute(
        { ...body, audience, ip: request.ip, userAgent: String(request.headers['user-agent'] ?? '') },
        request.trace,
      );
      return this.deliver(issued, reply, loginRefreshTransport(audience, body.device?.platform));
    }

    @Public()
    @Post('refresh')
    @HttpCode(200)
    @RoutePriority('P1')
    @RateLimit({ points: 60, windowSeconds: 60, by: 'ip' })
    @Doc({ summary: 'Renouvellement du jeton d’accès (rotation)', response: Auth.TokenResponse })
    async refresh(
      @ZBody(Auth.RefreshBody) body: Auth.RefreshBody,
      @Req() request: FastifyRequest,
      @Res({ passthrough: true }) reply: FastifyReply,
    ): Promise<Auth.TokenResponse> {
      const transport = refreshTransport(audience, body.refreshToken !== undefined);
      const token = transport === 'cookie' ? request.cookies[REFRESH_COOKIE] : body.refreshToken;
      if (!token) throw new AppError('UNAUTHENTICATED');
      try {
        const issued = await this.refreshSession.execute(
          { refreshToken: token, audience, ip: request.ip, userAgent: String(request.headers['user-agent'] ?? ''), transport },
          request.trace,
        );
        return this.deliver(issued, reply, transport);
      } catch (error) {
        if (transport === 'cookie') void reply.clearCookie(REFRESH_COOKIE, { path: cookiePath });
        throw error;
      }
    }

    @Post('logout')
    @HttpCode(204)
    @RoutePriority('P1')
    @Doc({ summary: 'Déconnexion (révoque la famille de sessions)' })
    async logout(@Ctx() ctx: RequestContext, @Res({ passthrough: true }) reply: FastifyReply): Promise<void> {
      await this.logoutSession.execute(ctx);
      if (usesRefreshCookie(audience)) void reply.clearCookie(REFRESH_COOKIE, { path: cookiePath });
    }

    @Get('me')
    @RoutePriority('P2')
    @Doc({ summary: 'Identité et droits effectifs', response: Auth.MeResponse })
    me(@Ctx() ctx: RequestContext): Auth.MeResponse {
      if (ctx.actor.kind !== 'user' || !ctx.companyId || ctx.audience === 'SYSTEM') throw new AppError('UNAUTHENTICATED');
      return {
        userId: ctx.actor.userId,
        companyId: ctx.companyId,
        audience: ctx.audience,
        permissions: ctx.grants.permissions(),
        branchScope: ctx.branchIds === '*' ? '*' : [...ctx.branchIds],
      };
    }

    private deliver(issued: IssuedSession, reply: FastifyReply, transport: RefreshTransport): Auth.TokenResponse {
      if (transport === 'cookie') {
        void reply.setCookie(REFRESH_COOKIE, issued.refreshToken, {
          httpOnly: true,
          secure: this.options.cookieSecure,
          sameSite: 'strict',
          path: cookiePath,
          expires: issued.refreshExpiresAt,
        });
        return issued.response;
      }
      return { ...issued.response, refreshToken: issued.refreshToken };
    }
  }

  Object.defineProperty(AuthController, 'name', { value: `${audience}AuthController` });
  return AuthController;
}
