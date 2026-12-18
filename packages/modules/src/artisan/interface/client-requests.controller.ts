import { Controller, Get, HttpCode, Post, Req, Res } from '@nestjs/common';
import { MobileServices } from '@erp/contracts';
import { AppError, type RequestContext } from '@erp/kernel';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ApiSurface, Ctx, Doc, IdempotencyKey, RateLimit, RequirePermission, RoutePriority, ZBody, ZParams } from '../../platform';
import { ClientServiceRequests, REQUEST_FILE_MIME_TYPES } from '../application/client-requests';

/**
 * Demandes d'intervention du client dans l'application (compte obligatoire).
 * Photos et vidéo : le fichier est envoyé tel quel dans le corps
 * (Content-Type image/jpeg, image/png ou video/mp4).
 */
@ApiSurface('WEB')
@Controller('shop/v1/mobile/service-requests')
export class ClientRequestsController {
  constructor(private readonly requests: ClientServiceRequests) {}

  @Get()
  @RequirePermission('shop.account')
  @RoutePriority('P2')
  @Doc({ summary: 'Mes demandes d’intervention (100 dernières)', response: z.array(MobileServices.ClientRequestSummary) })
  mine(@Ctx() ctx: RequestContext): Promise<MobileServices.ClientRequestSummary[]> {
    return this.requests.mine(ctx);
  }

  @Post()
  @RequirePermission('shop.account')
  @RoutePriority('P2')
  @RateLimit({ points: 10, windowSeconds: 60, by: 'user' })
  @Doc({ summary: 'Envoyer une demande d’intervention à l’équipe', response: MobileServices.ClientRequestDetail, status: 201 })
  create(
    @Ctx() ctx: RequestContext,
    @IdempotencyKey() key: string,
    @ZBody(MobileServices.ClientRequestBody) body: MobileServices.ClientRequestBody,
  ): Promise<MobileServices.ClientRequestDetail> {
    return this.requests.create(ctx, body, key);
  }

  @Get(':id')
  @RequirePermission('shop.account')
  @RoutePriority('P2')
  @Doc({ summary: 'Une demande : état, photos, devis', response: MobileServices.ClientRequestDetail })
  get(@Ctx() ctx: RequestContext, @ZParams(MobileServices.ClientRequestIdParam) p: { id: string }): Promise<MobileServices.ClientRequestDetail> {
    return this.requests.get(ctx, p.id);
  }

  @Post(':id/cancel')
  @HttpCode(200)
  @RequirePermission('shop.account')
  @RoutePriority('P2')
  @Doc({ summary: 'Annuler sa demande (tant qu’aucun devis n’est accepté)', response: MobileServices.ClientRequestDetail })
  cancel(@Ctx() ctx: RequestContext, @ZParams(MobileServices.ClientRequestIdParam) p: { id: string }): Promise<MobileServices.ClientRequestDetail> {
    return this.requests.cancel(ctx, p.id);
  }

  @Post(':id/attachments')
  @HttpCode(201)
  @RequirePermission('shop.account')
  @RoutePriority('P2')
  @RateLimit({ points: 20, windowSeconds: 60, by: 'user' })
  // Corps = le fichier : photo 8 Mo au plus (5 par demande), vidéo MP4 50 Mo au plus (1 par demande).
  @Doc({ summary: 'Ajouter une photo ou une vidéo à sa demande', status: 201, response: MobileServices.ClientRequestAttachment })
  upload(@Ctx() ctx: RequestContext, @ZParams(MobileServices.ClientRequestIdParam) p: { id: string }, @Req() request: FastifyRequest): Promise<MobileServices.ClientRequestAttachment> {
    const mime = String(request.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
    if (!(REQUEST_FILE_MIME_TYPES as readonly string[]).includes(mime) || !Buffer.isBuffer(request.body)) {
      throw new AppError('VALIDATION_FAILED', 'Envoyez le fichier avec Content-Type image/jpeg, image/png ou video/mp4');
    }
    return this.requests.upload(ctx, p.id, mime, request.body);
  }

  @Get(':id/attachments/:attachmentId/file')
  @RequirePermission('shop.account')
  @RoutePriority('P3')
  @Doc({ summary: 'Contenu d’une photo ou vidéo de sa demande' })
  async file(@Ctx() ctx: RequestContext, @ZParams(MobileServices.ClientRequestFileParam) p: { id: string; attachmentId: string }, @Res() reply: FastifyReply): Promise<void> {
    const { mime, content } = await this.requests.ownFile(ctx, p.id, p.attachmentId);
    await reply.header('content-type', mime).header('cache-control', 'private, no-store').header('content-disposition', 'inline').send(content);
  }
}

const READ = ['artisans.manage', 'artisans.verify'];

/** Photos et vidéo envoyées par le client, côté ERP (page de la demande de service). */
@ApiSurface('ERP')
@Controller('erp/v1/service-requests/:id/attachments')
export class ErpRequestAttachmentsController {
  constructor(private readonly requests: ClientServiceRequests) {}

  @Get()
  @RequirePermission(READ)
  @RoutePriority('P3')
  @Doc({ summary: 'Photos et vidéo jointes par le client', response: z.array(MobileServices.ClientRequestAttachment) })
  list(@Ctx() ctx: RequestContext, @ZParams(MobileServices.ClientRequestIdParam) p: { id: string }): Promise<MobileServices.ClientRequestAttachment[]> {
    return this.requests.erpAttachments(ctx, p.id);
  }

  @Get(':attachmentId/file')
  @RequirePermission(READ)
  @RoutePriority('P3')
  @Doc({ summary: 'Contenu d’une photo ou vidéo jointe' })
  async file(@Ctx() ctx: RequestContext, @ZParams(MobileServices.ClientRequestFileParam) p: { id: string; attachmentId: string }, @Res() reply: FastifyReply): Promise<void> {
    const { mime, content } = await this.requests.erpFile(ctx, p.id, p.attachmentId);
    await reply.header('content-type', mime).header('cache-control', 'private, no-store').header('content-disposition', 'inline').send(content);
  }
}
