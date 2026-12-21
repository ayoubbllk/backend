import { Controller, Get, HttpCode, Post, Req, Res } from '@nestjs/common';
import { MobileServices } from '@erp/contracts';
import { AppError, type RequestContext } from '@erp/kernel';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ApiSurface, Ctx, Doc, IdempotencyKey, RateLimit, RequirePermission, RoutePriority, ZBody, ZParams, ZQuery } from '../../platform';
import { ArtisanJobs, RequestChats } from '../application/artisan-jobs';
import { ClientServiceRequests, REQUEST_FILE_MIME_TYPES } from '../application/client-requests';
import { ArtisanDirectory } from '../application/artisan-directory';
import { DirectJobs } from '../application/direct-jobs';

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
  @Doc({ summary: 'Envoyer une demande d’intervention (équipe BigPod ou artisan choisi)', response: MobileServices.ClientRequestDetail, status: 201 })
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
  @Doc({ summary: 'Une demande : état, photos, artisans contactés', response: MobileServices.ClientRequestDetail })
  get(@Ctx() ctx: RequestContext, @ZParams(MobileServices.ClientRequestIdParam) p: { id: string }): Promise<MobileServices.ClientRequestDetail> {
    return this.requests.get(ctx, p.id);
  }

  @Post(':id/cancel')
  @HttpCode(200)
  @RequirePermission('shop.account')
  @RoutePriority('P2')
  @Doc({ summary: 'Annuler sa demande (tant qu’elle n’est pas terminée)', response: MobileServices.ClientRequestDetail })
  cancel(@Ctx() ctx: RequestContext, @ZParams(MobileServices.ClientRequestIdParam) p: { id: string }): Promise<MobileServices.ClientRequestDetail> {
    return this.requests.cancel(ctx, p.id);
  }

  @Get(':id/artisans')
  @RequirePermission('shop.account')
  @RoutePriority('P2')
  @Doc({ summary: 'Artisans vérifiés du métier à contacter', response: z.array(MobileServices.ArtisanChoice) })
  artisans(@Ctx() ctx: RequestContext, @ZParams(MobileServices.ClientRequestIdParam) p: { id: string }): Promise<MobileServices.ArtisanChoice[]> {
    return this.requests.artisanChoices(ctx, p.id);
  }

  @Post(':id/artisans')
  @HttpCode(200)
  @RequirePermission('shop.account')
  @RoutePriority('P2')
  @RateLimit({ points: 10, windowSeconds: 60, by: 'user' })
  @Doc({ summary: 'Contacter un à trois artisans (ouvre une discussion avec chacun)', response: MobileServices.ClientRequestDetail })
  choose(
    @Ctx() ctx: RequestContext,
    @ZParams(MobileServices.ClientRequestIdParam) p: { id: string },
    @ZBody(MobileServices.ChooseArtisansBody) body: MobileServices.ChooseArtisansBody,
  ): Promise<MobileServices.ClientRequestDetail> {
    return this.requests.chooseArtisans(ctx, p.id, body.artisanIds);
  }

  @Post(':id/artisans/:artisanId/confirm')
  @HttpCode(200)
  @RequirePermission('shop.account')
  @RoutePriority('P2')
  @Doc({ summary: 'Confirmer un artisan qui a accepté (les autres sont écartés)', response: MobileServices.ClientRequestDetail })
  confirmArtisan(@Ctx() ctx: RequestContext, @ZParams(MobileServices.ClientArtisanParam) p: { id: string; artisanId: string }): Promise<MobileServices.ClientRequestDetail> {
    return this.requests.confirmArtisan(ctx, p.id, p.artisanId);
  }

  @Post(':id/change-artisan')
  @HttpCode(200)
  @RequirePermission('shop.account')
  @RoutePriority('P2')
  @Doc({ summary: 'Changer d’artisan (2 fois au plus)', response: MobileServices.ClientRequestDetail })
  changeArtisan(@Ctx() ctx: RequestContext, @ZParams(MobileServices.ClientRequestIdParam) p: { id: string }): Promise<MobileServices.ClientRequestDetail> {
    return this.requests.changeArtisan(ctx, p.id);
  }

  @Post(':id/done')
  @HttpCode(200)
  @RequirePermission('shop.account')
  @RoutePriority('P2')
  @Doc({ summary: '« C’est fait » : le travail est terminé', response: MobileServices.ClientRequestDetail })
  confirmDone(@Ctx() ctx: RequestContext, @ZParams(MobileServices.ClientRequestIdParam) p: { id: string }): Promise<MobileServices.ClientRequestDetail> {
    return this.requests.confirmDone(ctx, p.id);
  }

  @Post(':id/not-done')
  @HttpCode(200)
  @RequirePermission('shop.account')
  @RoutePriority('P2')
  @Doc({ summary: '« Pas encore » : le travail n’est pas fini', response: MobileServices.ClientRequestDetail })
  notDoneYet(@Ctx() ctx: RequestContext, @ZParams(MobileServices.ClientRequestIdParam) p: { id: string }): Promise<MobileServices.ClientRequestDetail> {
    return this.requests.notDoneYet(ctx, p.id);
  }

  @Post(':id/to-bigpod')
  @HttpCode(200)
  @RequirePermission('shop.account')
  @RoutePriority('P2')
  @Doc({ summary: 'Confier la demande à l’équipe BigPod', response: MobileServices.ClientRequestDetail })
  toBigpod(@Ctx() ctx: RequestContext, @ZParams(MobileServices.ClientRequestIdParam) p: { id: string }): Promise<MobileServices.ClientRequestDetail> {
    return this.requests.toBigpod(ctx, p.id);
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

/** Espace artisan de l'application : demandes où un client l'a contacté, réponse, fin du travail. */
@ApiSurface('WEB')
@Controller('shop/v1/mobile/artisan/jobs')
export class ArtisanJobsController {
  constructor(private readonly jobs: ArtisanJobs) {}

  @Get()
  @RequirePermission('quotes.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Demandes où des clients m’ont contacté (100 dernières)', response: z.array(MobileServices.ArtisanJobSummary) })
  list(@Ctx() ctx: RequestContext): Promise<MobileServices.ArtisanJobSummary[]> {
    return this.jobs.list(ctx);
  }

  @Get(':id')
  @RequirePermission('quotes.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Une demande : besoin, photos, adresse une fois confirmé', response: MobileServices.ArtisanJobDetail })
  get(@Ctx() ctx: RequestContext, @ZParams(MobileServices.ClientRequestIdParam) p: { id: string }): Promise<MobileServices.ArtisanJobDetail> {
    return this.jobs.get(ctx, p.id);
  }

  @Post(':id/accept')
  @HttpCode(200)
  @RequirePermission('quotes.manage')
  @RoutePriority('P2')
  @Doc({ summary: '« J’accepte » : prêt à prendre la demande', response: MobileServices.ArtisanJobDetail })
  accept(@Ctx() ctx: RequestContext, @ZParams(MobileServices.ClientRequestIdParam) p: { id: string }): Promise<MobileServices.ArtisanJobDetail> {
    return this.jobs.accept(ctx, p.id);
  }

  @Post(':id/work-done')
  @HttpCode(200)
  @RequirePermission('quotes.manage')
  @RoutePriority('P2')
  @Doc({ summary: '« Travail terminé »', response: MobileServices.ArtisanJobDetail })
  workDone(@Ctx() ctx: RequestContext, @ZParams(MobileServices.ClientRequestIdParam) p: { id: string }): Promise<MobileServices.ArtisanJobDetail> {
    return this.jobs.workDone(ctx, p.id);
  }

  @Post(':id/decline')
  @HttpCode(200)
  @RequirePermission('quotes.manage')
  @RoutePriority('P3')
  @Doc({ summary: '« Je ne peux pas » : ne pas prendre cette demande', response: MobileServices.ArtisanJobDetail })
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

/**
 * « Choisir un artisan » : tous les artisans vérifiés (tous métiers), leur
 * profil, et la discussion directe avec celui que le client choisit.
 */
@ApiSurface('WEB')
@Controller('shop/v1/mobile/artisans')
export class ArtisanDirectoryController {
  constructor(private readonly directory: ArtisanDirectory) {}

  @Get()
  @RequirePermission('shop.account')
  @RoutePriority('P2')
  @Doc({ summary: 'Artisans vérifiés que le client peut contacter', response: z.array(MobileServices.ArtisanCard) })
  list(@Ctx() ctx: RequestContext, @ZQuery(MobileServices.ArtisanDirectoryQuery) q: MobileServices.ArtisanDirectoryQuery): Promise<MobileServices.ArtisanCard[]> {
    return this.directory.list(ctx, q);
  }

  @Get(':artisanId')
  @RequirePermission('shop.account')
  @RoutePriority('P2')
  @Doc({ summary: 'Profil d’un artisan vérifié', response: MobileServices.ArtisanPublicProfile })
  profile(@Ctx() ctx: RequestContext, @ZParams(MobileServices.ArtisanIdParam) p: { artisanId: string }): Promise<MobileServices.ArtisanPublicProfile> {
    return this.directory.profile(ctx, p.artisanId);
  }

  @Post(':artisanId/conversation')
  @HttpCode(200)
  @RequirePermission('shop.account')
  @RoutePriority('P2')
  @RateLimit({ points: 20, windowSeconds: 60, by: 'user' })
  @Doc({ summary: '« Discuter » : ouvre la discussion directe (10 nouveaux artisans par jour au plus)', response: MobileServices.ConversationSummary })
  open(@Ctx() ctx: RequestContext, @ZParams(MobileServices.ArtisanIdParam) p: { artisanId: string }): Promise<MobileServices.ConversationSummary> {
    return this.directory.openConversation(ctx, p.artisanId);
  }
}

/** Travail confié depuis une discussion directe, et signalements. */
@ApiSurface('WEB')
@Controller('shop/v1/mobile/conversations')
export class DirectJobsController {
  constructor(private readonly jobs: DirectJobs) {}

  @Post(':id/job')
  @HttpCode(201)
  @RequirePermission('shop.account')
  @RoutePriority('P2')
  @RateLimit({ points: 10, windowSeconds: 60, by: 'user' })
  @Doc({ summary: '« Choisir cet artisan » : crée le travail (en attente de l’artisan, 48 h)', status: 201, response: MobileServices.ConversationSummary })
  choose(
    @Ctx() ctx: RequestContext,
    @ZParams(MobileServices.ConversationIdParam) p: { id: string },
    @ZBody(MobileServices.ChooseArtisanBody) body: MobileServices.ChooseArtisanBody,
  ): Promise<MobileServices.ConversationSummary> {
    return this.jobs.choose(ctx, p.id, body);
  }

  @Post(':id/job/:action')
  @HttpCode(200)
  @RequirePermission('shop.account')
  @RoutePriority('P2')
  @RateLimit({ points: 20, windowSeconds: 60, by: 'user' })
  @Doc({ summary: 'Étape du travail : confirm, decline, withdraw, work-done (artisan) ; cancel, done, not-done, rate (client)', response: MobileServices.ConversationSummary })
  act(
    @Ctx() ctx: RequestContext,
    @ZParams(MobileServices.JobActionParam) p: { id: string; action: MobileServices.JobAction },
    @ZBody(MobileServices.JobActionBody) body: MobileServices.JobActionBody,
  ): Promise<MobileServices.ConversationSummary> {
    return this.jobs.act(ctx, p.id, p.action, body);
  }

  @Post(':id/reports')
  @HttpCode(201)
  @RequirePermission('shop.account')
  @RoutePriority('P3')
  @RateLimit({ points: 10, windowSeconds: 60, by: 'user' })
  @Doc({ summary: '« Signaler » un message ou le travail à BigPod', status: 201, response: MobileServices.ReportCreated })
  report(
    @Ctx() ctx: RequestContext,
    @ZParams(MobileServices.ConversationIdParam) p: { id: string },
    @ZBody(MobileServices.ReportBody) body: MobileServices.ReportBody,
  ): Promise<{ id: string }> {
    return this.jobs.report(ctx, p.id, body);
  }

  @Post(':id/reports/:reportId/photos')
  @HttpCode(201)
  @RequirePermission('shop.account')
  @RoutePriority('P3')
  @RateLimit({ points: 20, windowSeconds: 60, by: 'user' })
  @Doc({ summary: 'Photo d’un signalement (corps = image JPEG ou PNG)', status: 201, response: MobileServices.ReportCreated })
  photo(@Ctx() ctx: RequestContext, @ZParams(MobileServices.ReportPhotoParam) p: { id: string; reportId: string }, @Req() request: FastifyRequest): Promise<{ id: string }> {
    const mime = String(request.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
    if (!['image/jpeg', 'image/png'].includes(mime) || !Buffer.isBuffer(request.body)) {
      throw new AppError('VALIDATION_FAILED', 'Envoyez la photo avec Content-Type image/jpeg ou image/png');
    }
    return this.jobs.reportPhoto(ctx, p.id, p.reportId, mime, request.body);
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

/** Suivi des demandes par l'équipe BigPod : client à appeler, clôture, demandes sans nouvelles. */
@ApiSurface('ERP')
@Controller('erp/v1')
export class ErpRequestFollowUpController {
  constructor(private readonly requests: ClientServiceRequests) {}

  @Get('service-requests-stale')
  @RequirePermission(READ)
  @RoutePriority('P3')
  @Doc({ summary: 'Demandes avec artisan confirmé depuis plus de 30 jours, sans clôture : appeler le client', response: z.array(MobileServices.ErpRequestFollowUp) })
  stale(@Ctx() ctx: RequestContext): Promise<MobileServices.ErpRequestFollowUp[]> {
    return this.requests.erpStale(ctx);
  }

  @Get('service-requests-to-call')
  @RequirePermission(READ)
  @RoutePriority('P3')
  @Doc({ summary: 'Demandes « Équipe BigPod » encore ouvertes : appeler le client', response: z.array(MobileServices.ErpRequestFollowUp) })
  toCall(@Ctx() ctx: RequestContext): Promise<MobileServices.ErpRequestFollowUp[]> {
    return this.requests.erpToCall(ctx);
  }

  @Get('service-requests/:id/follow-up')
  @RequirePermission(READ)
  @RoutePriority('P3')
  @Doc({ summary: 'Qui traite la demande (équipe ou artisan), téléphone du client, artisans contactés', response: MobileServices.ErpRequestFollowUp })
  followUp(@Ctx() ctx: RequestContext, @ZParams(MobileServices.ClientRequestIdParam) p: { id: string }): Promise<MobileServices.ErpRequestFollowUp> {
    return this.requests.erpFollowUp(ctx, p.id);
  }

  @Post('service-requests/:id/close')
  @HttpCode(200)
  @RequirePermission('artisans.manage')
  @RoutePriority('P3')
  @Doc({ summary: 'Clôturer la demande (après l’appel au client) : elle passe dans l’historique du client', response: MobileServices.ErpRequestFollowUp })
  close(@Ctx() ctx: RequestContext, @ZParams(MobileServices.ClientRequestIdParam) p: { id: string }): Promise<MobileServices.ErpRequestFollowUp> {
    return this.requests.erpClose(ctx, p.id);
  }
}

/** Travaux confiés aux artisans depuis l'application : suivi, statistiques, signalements. */
@ApiSurface('ERP')
@Controller('erp/v1/artisan-jobs')
export class ErpDirectJobsController {
  constructor(private readonly jobs: DirectJobs) {}

  @Get()
  @RequirePermission(READ)
  @RoutePriority('P3')
  @Doc({ summary: 'Travaux (300 derniers) : statut, client et téléphone, artisan, dates, motif', response: z.array(MobileServices.ErpDirectJob) })
  list(@Ctx() ctx: RequestContext, @ZQuery(MobileServices.ErpDirectJobsQuery) q: { status?: MobileServices.DirectJobStatus }): Promise<MobileServices.ErpDirectJob[]> {
    return this.jobs.erpList(ctx, q.status);
  }

  @Get('stats')
  @RequirePermission(READ)
  @RoutePriority('P3')
  @Doc({ summary: 'Statistiques : par statut, par artisan (terminés, annulés, signalements), motifs', response: MobileServices.ErpDirectJobStats })
  stats(@Ctx() ctx: RequestContext): Promise<MobileServices.ErpDirectJobStats> {
    return this.jobs.erpStats(ctx);
  }

  @Get('reports')
  @RequirePermission(READ)
  @RoutePriority('P3')
  @Doc({ summary: 'Signalements (non traités en premier)', response: z.array(MobileServices.ErpJobReport) })
  reports(@Ctx() ctx: RequestContext): Promise<MobileServices.ErpJobReport[]> {
    return this.jobs.erpReports(ctx);
  }

  @Post('reports/:id/handled')
  @HttpCode(200)
  @RequirePermission('artisans.manage')
  @RoutePriority('P3')
  @Doc({ summary: 'Signalement traité (après l’appel)', response: MobileServices.ReportCreated })
  handled(@Ctx() ctx: RequestContext, @ZParams(MobileServices.ErpReportParam) p: { id: string }): Promise<{ id: string }> {
    return this.jobs.erpHandle(ctx, p.id);
  }

  @Get('reports/:id/photos/:photoId')
  @RequirePermission(READ)
  @RoutePriority('P3')
  @Doc({ summary: 'Photo d’un signalement' })
  async photo(@Ctx() ctx: RequestContext, @ZParams(MobileServices.ErpReportPhotoParam) p: { id: string; photoId: string }, @Res() reply: FastifyReply): Promise<void> {
    const { mime, content } = await this.jobs.erpReportPhoto(ctx, p.id, p.photoId);
    await reply.header('content-type', mime).header('cache-control', 'private, no-store').header('content-disposition', 'inline').send(content);
  }
}
