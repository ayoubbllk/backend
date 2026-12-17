import { Controller, Get, HttpCode, Post } from '@nestjs/common';
import { Artisan } from '@erp/contracts';
import type { RequestContext } from '@erp/kernel';
import { z } from 'zod';
import { ApiSurface, Ctx, Doc, RequirePermission, RoutePriority, ZBody } from '../../platform';
import { ArtisanApplications } from '../application/artisan-applications';

/**
 * « Devenir artisan » dans l'application et le site : le client s'inscrit d'abord
 * (register + verify-email), se connecte, puis envoie ce formulaire.
 */
@ApiSurface('WEB')
@Controller('shop/v1/artisan')
export class ShopArtisanController {
  constructor(private readonly applications: ArtisanApplications) {}

  // Lue par le formulaire, rempli par un client connecté (pas de contexte visiteur ici).
  @Get('specialties')
  @RequirePermission('shop.account')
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
