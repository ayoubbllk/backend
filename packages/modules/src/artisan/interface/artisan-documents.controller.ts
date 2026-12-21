import { Controller, Delete, Get, HttpCode, Post, Req, Res } from '@nestjs/common';
import { Artisan } from '@erp/contracts';
import { AppError, type RequestContext } from '@erp/kernel';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ApiSurface, Ctx, Doc, RequirePermission, RoutePriority, ZBody, ZParams, ZQuery } from '../../platform';
import { ArtisanDocuments, DOCUMENT_MIME_TYPES } from '../application/artisan-documents';

/**
 * Justificatifs « Devenir artisan », côté application : le fichier est envoyé
 * tel quel dans le corps (Content-Type image/jpeg, image/png ou application/pdf).
 */
@ApiSurface('WEB')
@Controller('shop/v1/artisan/application/documents')
export class ShopArtisanDocumentsController {
  constructor(private readonly documents: ArtisanDocuments) {}

  @Get()
  @RequirePermission('shop.account')
  @RoutePriority('P2')
  @Doc({ summary: 'Mes justificatifs artisan et leur état', response: z.array(Artisan.ArtisanDocument) })
  mine(@Ctx() ctx: RequestContext): Promise<Artisan.ArtisanDocument[]> {
    return this.documents.mine(ctx);
  }

  @Post(':type')
  @HttpCode(201)
  @RequirePermission('shop.account')
  @RoutePriority('P2')
  // Corps = le fichier (8 Mo au plus). Deux fichiers au plus par type (recto, verso).
  @Doc({ summary: 'Envoyer un justificatif (photo JPEG/PNG ou PDF)', status: 201, response: Artisan.ArtisanDocument })
  upload(@Ctx() ctx: RequestContext, @ZParams(Artisan.DocumentTypeParam) p: { type: Artisan.ArtisanDocumentType }, @Req() request: FastifyRequest, @ZQuery(Artisan.DocumentSideQuery) q: { side?: Artisan.ArtisanDocumentSide }): Promise<Artisan.ArtisanDocument> {
    const mime = String(request.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
    if (!(DOCUMENT_MIME_TYPES as readonly string[]).includes(mime) || !Buffer.isBuffer(request.body)) {
      throw new AppError('VALIDATION_FAILED', 'Envoyez le fichier avec Content-Type image/jpeg, image/png ou application/pdf');
    }
    return this.documents.upload(ctx, p.type, mime, request.body, q.side);
  }

  @Delete(':documentId')
  @HttpCode(204)
  @RequirePermission('shop.account')
  @RoutePriority('P3')
  @Doc({ summary: 'Retirer un justificatif pas encore accepté', status: 204 })
  async remove(@Ctx() ctx: RequestContext, @ZParams(Artisan.DocumentIdParam) p: { documentId: string }): Promise<void> {
    await this.documents.remove(ctx, p.documentId);
  }
}

const READ = ['artisans.manage', 'artisans.verify'];

/** Justificatifs côté ERP : ouvrir le fichier, accepter ou refuser chaque pièce. */
@ApiSurface('ERP')
@Controller('erp/v1/artisans/:id/documents')
export class ErpArtisanDocumentsController {
  constructor(private readonly documents: ArtisanDocuments) {}

  @Get()
  @RequirePermission(READ)
  @RoutePriority('P3')
  @Doc({ summary: 'Justificatifs d’un artisan', response: z.array(Artisan.ArtisanDocument) })
  list(@Ctx() ctx: RequestContext, @ZParams(z.strictObject({ id: z.uuid() })) p: { id: string }): Promise<Artisan.ArtisanDocument[]> {
    return this.documents.list(ctx, p.id);
  }

  @Get(':documentId/file')
  @RequirePermission(READ)
  @RoutePriority('P3')
  @Doc({ summary: 'Contenu du justificatif (image ou PDF)' })
  async file(@Ctx() ctx: RequestContext, @ZParams(Artisan.ArtisanDocumentParam) p: { id: string; documentId: string }, @Res() reply: FastifyReply): Promise<void> {
    const { mime, content } = await this.documents.file(ctx, p.id, p.documentId);
    await reply.header('content-type', mime).header('cache-control', 'private, no-store').header('content-disposition', 'inline').send(content);
  }

  @Post(':documentId/:decision')
  @HttpCode(200)
  @RequirePermission(READ)
  @RoutePriority('P2')
  @Doc({ summary: 'Accepter ou refuser un justificatif (artisans.verify, motif obligatoire)', response: z.array(Artisan.ArtisanDocument) })
  review(
    @Ctx() ctx: RequestContext,
    @ZParams(Artisan.ArtisanDocumentReviewParam) p: { id: string; documentId: string; decision: 'accept' | 'reject' },
    @ZBody(Artisan.ReasonBody) body: { reason: string },
  ): Promise<Artisan.ArtisanDocument[]> {
    return this.documents.review(ctx, p.id, p.documentId, p.decision, body.reason);
  }
}
