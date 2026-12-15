import { Controller, HttpCode, Post, Req, type Type } from '@nestjs/common';
import { Auth } from '@erp/contracts';
import type { RequestContext } from '@erp/kernel';
import type { FastifyRequest } from 'fastify';
import { ApiSurface, Ctx, Doc, Public, RateLimit, RequirePermission, RoutePriority, ZBody } from '../../platform';
import { StaffInvitations } from '../application/staff-invitations';

/** L'admin invite un employé depuis l'ERP (distributeur, admin entreprise, caissier…). */
@ApiSurface('ERP')
@Controller('erp/v1/users')
export class ErpStaffInvitationsController {
  constructor(private readonly invitations: StaffInvitations) {}

  @Post('invitations')
  @HttpCode(201)
  @RequirePermission('users.manage')
  @RoutePriority('P2')
  // Compte déjà actif (ex. client qui devient distributeur) : rôle ajouté, pas d'e-mail.
  @Doc({ summary: 'Inviter un employé : compte créé, code envoyé par e-mail', status: 201, response: Auth.InvitationResponse })
  invite(@Ctx() ctx: RequestContext, @ZBody(Auth.InviteStaffBody) body: Auth.InviteStaffBody): Promise<Auth.InvitationResponse> {
    return this.invitations.invite(ctx, body);
  }
}

/** L'invité choisit son mot de passe : depuis l'application mobile ou depuis l'ERP. */
export function createAcceptInvitationController(surface: 'ERP' | 'MOBILE', prefix: string): Type<unknown> {
  @ApiSurface(surface)
  @Controller(`${prefix}/auth`)
  class AcceptInvitationController {
    constructor(private readonly invitations: StaffInvitations) {}

    @Public()
    @Post('accept-invitation')
    @HttpCode(204)
    @RoutePriority('P1')
    @RateLimit({ points: 30, windowSeconds: 900, by: 'ip' })
    // Ensuite : /auth/login avec l'e-mail et ce mot de passe.
    @Doc({ summary: 'Accepter une invitation : code reçu par e-mail + mot de passe choisi', status: 204 })
    async accept(@ZBody(Auth.AcceptInvitationBody) body: Auth.AcceptInvitationBody, @Req() request: FastifyRequest): Promise<void> {
      await this.invitations.accept({ ...body, ip: request.ip }, request.trace);
    }
  }
  Object.defineProperty(AcceptInvitationController, 'name', { value: `${surface}AcceptInvitationController` });
  return AcceptInvitationController;
}
