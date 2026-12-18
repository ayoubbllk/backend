import { Controller, Get, HttpCode, Post, Req, Res } from '@nestjs/common';
import { MobileServices } from '@erp/contracts';
import { AppError, type RequestContext } from '@erp/kernel';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ApiSurface, Ctx, Doc, IdempotencyKey, RateLimit, RequirePermission, RoutePriority, ZBody, ZParams, ZQuery } from '../../platform';
import { ArtisanJobs, RequestChats } from '../application/artisan-jobs';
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

  @Get(':id/artisans')
  @RequirePermission('shop.account')
  @RoutePriority('P2')
  @Doc({ summary: 'Artisans vérifiés du métier à qui demander un devis', response: z.array(MobileServices.ArtisanChoice) })
  artisans(@Ctx() ctx: RequestContext, @ZParams(MobileServices.ClientRequestIdParam) p: { id: string }): Promise<MobileServices.ArtisanChoice[]> {
    return this.requests.artisanChoices(ctx, p.id);
  }

  @Post(':id/artisans')
  @HttpCode(200)
  @RequirePermission('shop.account')
  @RoutePriority('P2')
  @RateLimit({ points: 10, windowSeconds: 60, by: 'user' })
  @Doc({ summary: 'Demander un devis à un à trois artisans (ouvre une discussion avec chacun)', response: MobileServices.ClientRequestDetail })
  choose(
    @Ctx() ctx: RequestContext,
    @ZParams(MobileServices.ClientRequestIdParam) p: { id: string },
    @ZBody(MobileServices.ChooseArtisansBody) body: MobileServices.ChooseArtisansBody,
  ): Promise<MobileServices.ClientRequestDetail> {
    return this.requests.chooseArtisans(ctx, p.id, body.artisanIds);
  }

  @Post(':id/quotes/:quoteId/accept')
  @HttpCode(200)
  @RequirePermission('shop.account')
  @RoutePriority('P2')
  @Doc({ summary: 'Accepter un devis (les autres sont refusés)', response: MobileServices.ClientRequestDetail })
  accept(@Ctx() ctx: RequestContext, @ZParams(MobileServices.ClientQuoteParam) p: { id: string; quoteId: string }): Promise<MobileServices.ClientRequestDetail> {
    return this.requests.acceptQuote(ctx, p.id, p.quoteId);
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

/** Espace artisan de l'application : demandes où un client l'a choisi, devis, refus. */
@ApiSurface('WEB')
@Controller('shop/v1/mobile/artisan/jobs')
export class ArtisanJobsController {
  constructor(private readonly jobs: ArtisanJobs) {}

  @Get()
  @RequirePermission('quotes.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Demandes où des clients m’ont choisi (100 dernières)', response: z.array(MobileServices.ArtisanJobSummary) })
  list(@Ctx() ctx: RequestContext): Promise<MobileServices.ArtisanJobSummary[]> {
    return this.jobs.list(ctx);
  }

  @Get(':id')
  @RequirePermission('quotes.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Une demande : besoin, photos, mon devis', response: MobileServices.ArtisanJobDetail })
  get(@Ctx() ctx: RequestContext, @ZParams(MobileServices.ClientRequestIdParam) p: { id: string }): Promise<MobileServices.ArtisanJobDetail> {
    return this.jobs.get(ctx, p.id);
  }

  @Post(':id/quote')
  @HttpCode(201)
  @RequirePermission('quotes.manage')
  @RoutePriority('P2')
  @RateLimit({ points: 20, windowSeconds: 60, by: 'user' })
  @Doc({ summary: 'Envoyer mon devis au client', status: 201, response: MobileServices.ArtisanJobDetail })
  quote(
    @Ctx() ctx: RequestContext,
    @ZParams(MobileServices.ClientRequestIdParam) p: { id: string },
    @ZBody(MobileServices.ArtisanQuoteBody) body: MobileServices.ArtisanQuoteBody,
  ): Promise<MobileServices.ArtisanJobDetail> {
    return this.jobs.quote(ctx, p.id, body);
  }

  @Post(':id/decline')
  @HttpCode(200)
  @RequirePermission('quotes.manage')
  @RoutePriority('P3')
  @Doc({ summary: 'Ne pas prendre cette demande', response: MobileServices.ArtisanJobDetail })
  decline(@Ctx() ctx: RequestContext, @ZParams(MobileServices.ClientRequestIdParam) p: { id: string }): Promise<MobileServices.ArtisanJobDetail> {
    return this.jobs.decline(ctx, p.id);
  }

  @Get(':id/attachments/:attachmentId/file')
  @RequirePermission('quotes.manage')
  @RoutePriority('P3')
  @Doc({ summary: 'Photo ou vidéo envoyée par le client' })
  async file(@Ctx() ctx: RequestContext, @ZParams(MobileServices.ClientRequestFileParam) p: { id: string; attachmentId: string }, @Res() reply: FastifyReply): Promise<void> {
    const { mime, content } = await this.jobs.file(ctx, p.id, p.attachmentId);
    await reply.header('content-type', mime).header('cache-control', 'private, no-store').header('content-disposition', 'inline').send(content);
  }
}

/** Discussions client ↔ artisan (une par demande et par artisan choisi). */
@ApiSurface('WEB')
@Controller('shop/v1/mobile/conversations')
export class RequestChatsController {
  constructor(private readonly chats: RequestChats) {}

  @Get()
  @RequirePermission('shop.account')
  @RoutePriority('P2')
  @Doc({ summary: 'Mes discussions', response: z.array(MobileServices.ConversationSummary) })
  list(@Ctx() ctx: RequestContext): Promise<MobileServices.ConversationSummary[]> {
    return this.chats.list(ctx);
  }

  @Get(':id/messages')
  @RequirePermission('shop.account')
  @RoutePriority('P2')
  @Doc({ summary: 'Messages d’une discussion (les marque comme lus)', response: MobileServices.ConversationMessages })
  messages(
    @Ctx() ctx: RequestContext,
    @ZParams(MobileServices.ConversationIdParam) p: { id: string },
    @ZQuery(MobileServices.MessagesQuery) q: { after?: string },
  ): Promise<MobileServices.ConversationMessages> {
    return this.chats.messages(ctx, p.id, q.after);
  }

  @Post(':id/messages')
  @HttpCode(201)
  @RequirePermission('shop.account')
  @RoutePriority('P2')
  @RateLimit({ points: 30, windowSeconds: 60, by: 'user' })
  @Doc({ summary: 'Envoyer un message', status: 201, response: MobileServices.ChatMessage })
  send(
    @Ctx() ctx: RequestContext,
    @ZParams(MobileServices.ConversationIdParam) p: { id: string },
    @ZBody(MobileServices.SendMessageBody) body: MobileServices.SendMessageBody,
  ): Promise<MobileServices.ChatMessage> {
    return this.chats.send(ctx, p.id, body.body);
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
