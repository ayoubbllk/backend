import { Controller, Get, HttpCode, Post } from '@nestjs/common';
import { Artisan, IdParam, type Page, pageOf } from '@erp/contracts';
import type { RequestContext } from '@erp/kernel';
import { z } from 'zod';
import { ApiSurface, Ctx, Doc, Public, RequirePermission, RoutePriority, ZBody, ZParams, ZQuery } from '../../platform';
import { ArtisanApplications } from '../application/artisan-applications';

/**
 * « Devenir artisan » dans l'application et le site : le client s'inscrit d'abord
 * (register + verify-email), se connecte, puis envoie ce formulaire.
 */
@ApiSurface('WEB')
@Controller('shop/v1/artisan')
export class ShopArtisanController {
  constructor(private readonly applications: ArtisanApplications) {}

  @Public()
  @Get('specialties')
  @RoutePriority('P3')
  @Doc({ summary: 'Métiers proposés dans le formulaire artisan', response: z.array(Artisan.ApplicationSpecialty) })
  specialties(@Ctx() ctx: RequestContext): Promise<Artisan.ApplicationSpecialty[]> {
    return this.applications.specialties(ctx);
  }

  @Post('application')
  @HttpCode(200)
  @RequirePermission('shop.account')
  @RoutePriority('P2')
  // Modifiable tant qu'elle est en attente ; refusée : la renvoyer la remet en attente.
  @Doc({ summary: 'Envoyer (ou renvoyer) ma demande « Devenir artisan »', response: Artisan.Application })
  submit(@Ctx() ctx: RequestContext, @ZBody(Artisan.ApplicationBody) body: Artisan.ApplicationBody): Promise<Artisan.Application> {
    return this.applications.submit(ctx, body);
  }

  @Get('application')
  @RequirePermission('shop.account')
  @RoutePriority('P2')
  // 404 : aucune demande envoyée.
  @Doc({ summary: 'État de ma demande artisan (en attente, validée, refusée + motif)', response: Artisan.Application })
  mine(@Ctx() ctx: RequestContext): Promise<Artisan.Application> {
    return this.applications.mine(ctx);
  }
}

/** File de validation des artisans dans l'ERP. */
@ApiSurface('ERP')
@Controller('erp/v1/artisans')
export class ErpArtisanController {
  constructor(private readonly applications: ArtisanApplications) {}

  @Get('applications')
  @RequirePermission('artisans.verify')
  @RoutePriority('P3')
  @Doc({ summary: 'Demandes artisan (par défaut : en attente, les plus anciennes d’abord)', response: pageOf(Artisan.ErpApplication) })
  list(@Ctx() ctx: RequestContext, @ZQuery(Artisan.ErpApplicationListQuery) query: Artisan.ErpApplicationListQuery): Promise<Page<Artisan.ErpApplication>> {
    return this.applications.list(ctx, query);
  }

  @Post('applications/:id/verify')
  @HttpCode(204)
  @RequirePermission('artisans.verify')
  @RoutePriority('P2')
  @Doc({ summary: 'Valider un artisan (rôle ARTISAN attribué)', status: 204 })
  async verify(@Ctx() ctx: RequestContext, @ZParams(IdParam) params: { id: string }): Promise<void> {
    await this.applications.verify(ctx, params.id);
  }

  @Post('applications/:id/reject')
  @HttpCode(204)
  @RequirePermission('artisans.verify')
  @RoutePriority('P2')
  @Doc({ summary: 'Refuser une demande artisan (motif affiché à l’artisan)', status: 204 })
  async reject(
    @Ctx() ctx: RequestContext,
    @ZParams(IdParam) params: { id: string },
    @ZBody(Artisan.RejectBody) body: Artisan.RejectBody,
  ): Promise<void> {
    await this.applications.reject(ctx, params.id, body);
  }
}
