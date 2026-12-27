import { Controller, Get, Post } from '@nestjs/common';
import { Crm } from '@erp/contracts';
import type { RequestContext } from '@erp/kernel';
import { z } from 'zod';
import { ApiSurface, Ctx, Doc, RateLimit, RequirePermission, RoutePriority, ZBody } from '../../platform';
import { ClientComplaints } from '../application/client-complaints';

/** Réclamations du client dans l'application : il en envoie une et suit son état. */
@ApiSurface('WEB')
@Controller('shop/v1/mobile/complaints')
export class ClientComplaintsController {
  constructor(private readonly complaints: ClientComplaints) {}

  @Get()
  @RequirePermission('shop.order')
  @RoutePriority('P3')
  @Doc({ summary: 'Mes réclamations (50 dernières) et leur état', response: z.array(Crm.ClientComplaint) })
  mine(@Ctx() ctx: RequestContext): Promise<Crm.ClientComplaint[]> {
    return this.complaints.mine(ctx);
  }

  @Post()
  @RequirePermission('shop.order')
  @RoutePriority('P3')
  @RateLimit({ points: 10, windowSeconds: 3600, by: 'user' })
  @Doc({ summary: 'Envoyer une réclamation (sur une de mes commandes ou générale)', response: Crm.ClientComplaint, status: 201 })
  create(@Ctx() ctx: RequestContext, @ZBody(Crm.CreateClientComplaintBody) body: Crm.CreateClientComplaintBody): Promise<Crm.ClientComplaint> {
    return this.complaints.create(ctx, body);
  }
}
