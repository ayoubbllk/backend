import { Controller, Get, HttpCode, Patch, Post, Put } from '@nestjs/common';
import { Crm, IdParam, type Page, pageOf } from '@erp/contracts';
import type { RequestContext } from '@erp/kernel';
import { z } from 'zod';
import { ApiSurface, Ctx, Doc, RequirePermission, RoutePriority, ZBody, ZParams, ZQuery } from '../../platform';
import { CrmService } from '../application/crm';

/** Relation client (lot L) : prospects, interactions, réclamations, consentements. */
@ApiSurface('ERP')
@Controller('erp/v1/crm')
export class CrmController {
  constructor(private readonly crm: CrmService) {}

  @Get('summary')
  @RequirePermission('crm.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Synthèse : prospects nouveaux et suivis, réclamations ouvertes, en retard (72 h), conversions du mois', response: Crm.CrmSummary })
  summary(@Ctx() ctx: RequestContext) {
    return this.crm.summary(ctx);
  }

  @Get('assignees')
  @RequirePermission('crm.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Comptes pouvant suivre un prospect ou une réclamation (crm.manage)', response: z.array(Crm.CrmUser) })
  assignees(@Ctx() ctx: RequestContext) {
    return this.crm.assignees(ctx);
  }

  @Get('leads')
  @RequirePermission('crm.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Prospects', response: pageOf(Crm.Lead) })
  leads(@Ctx() ctx: RequestContext, @ZQuery(Crm.LeadListQuery) q: z.infer<typeof Crm.LeadListQuery>): Promise<Page<Crm.Lead>> {
    return this.crm.leads(ctx, q);
  }

  @Post('leads')
  @RequirePermission('crm.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Nouveau prospect (affectation notifiée)', response: Crm.Lead, status: 201 })
  createLead(@Ctx() ctx: RequestContext, @ZBody(Crm.CreateLeadBody) body: z.infer<typeof Crm.CreateLeadBody>): Promise<Crm.Lead> {
    return this.crm.createLead(ctx, body);
  }

  @Get('leads/:id')
  @RequirePermission('crm.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Prospect', response: Crm.Lead })
  lead(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }): Promise<Crm.Lead> {
    return this.crm.lead(ctx, p.id);
  }

  @Patch('leads/:id')
  @RequirePermission('crm.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Qualifier, réaffecter ou marquer perdu (motif) un prospect', response: Crm.Lead })
  updateLead(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Crm.UpdateLeadBody) body: z.infer<typeof Crm.UpdateLeadBody>): Promise<Crm.Lead> {
    return this.crm.updateLead(ctx, p.id, body);
  }

  @Post('leads/:id/convert')
  @HttpCode(200)
  @RequirePermission('crm.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Convertir en client (fiche existante du même téléphone, sinon nouvelle fiche)', response: Crm.Lead })
  convert(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Crm.ConvertLeadBody) body: { type: 'INDIVIDUAL' | 'BUSINESS' }): Promise<Crm.Lead> {
    return this.crm.convert(ctx, p.id, body.type);
  }

  @Get('interactions')
  @RequirePermission('crm.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Interactions d’un client ou d’un prospect', response: pageOf(Crm.Interaction) })
  interactions(@Ctx() ctx: RequestContext, @ZQuery(Crm.InteractionQuery) q: z.infer<typeof Crm.InteractionQuery>): Promise<Page<Crm.Interaction>> {
    return this.crm.interactions(ctx, q);
  }

  @Post('interactions')
  @RequirePermission('crm.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Enregistrer un appel, une visite, un message ou une note', response: Crm.Interaction, status: 201 })
  addInteraction(@Ctx() ctx: RequestContext, @ZBody(Crm.CreateInteractionBody) body: z.infer<typeof Crm.CreateInteractionBody>): Promise<Crm.Interaction> {
    return this.crm.addInteraction(ctx, body);
  }

  @Get('complaints')
  @RequirePermission('crm.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Réclamations', response: pageOf(Crm.Complaint) })
  complaints(@Ctx() ctx: RequestContext, @ZQuery(Crm.ComplaintListQuery) q: z.infer<typeof Crm.ComplaintListQuery>): Promise<Page<Crm.Complaint>> {
    return this.crm.complaints(ctx, q);
  }

  @Post('complaints')
  @RequirePermission('crm.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Enregistrer une réclamation (affectation notifiée)', response: Crm.ComplaintDetail, status: 201 })
  createComplaint(@Ctx() ctx: RequestContext, @ZBody(Crm.CreateComplaintBody) body: z.infer<typeof Crm.CreateComplaintBody>): Promise<Crm.ComplaintDetail> {
    return this.crm.createComplaint(ctx, body);
  }

  @Get('complaints/:id')
  @RequirePermission('crm.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Réclamation et son historique', response: Crm.ComplaintDetail })
  complaint(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }): Promise<Crm.ComplaintDetail> {
    return this.crm.complaint(ctx, p.id);
  }

  @Post('complaints/:id/assign')
  @HttpCode(200)
  @RequirePermission('crm.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Affecter la réclamation (notification à la personne)', response: Crm.ComplaintDetail })
  assign(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Crm.AssignComplaintBody) body: { userId: string }): Promise<Crm.ComplaintDetail> {
    return this.crm.assignComplaint(ctx, p.id, body.userId);
  }

  @Post('complaints/:id/status')
  @HttpCode(200)
  @RequirePermission('crm.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Prendre en charge, résoudre, clôturer, rouvrir ou rejeter (motif)', response: Crm.ComplaintDetail })
  status(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Crm.ComplaintStatusBody) body: z.infer<typeof Crm.ComplaintStatusBody>): Promise<Crm.ComplaintDetail> {
    return this.crm.setComplaintStatus(ctx, p.id, body.status, body.reason);
  }

  @Get('customers/:id')
  @RequirePermission('crm.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Relation avec un client : interactions, réclamations, consentements', response: Crm.CustomerRelation })
  relation(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }): Promise<Crm.CustomerRelation> {
    return this.crm.relation(ctx, p.id);
  }

  @Get('customers/:id/consents')
  @RequirePermission('crm.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Consentements par canal et leur historique', response: z.array(Crm.Consent) })
  consents(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }): Promise<Crm.Consent[]> {
    return this.crm.consents(ctx, p.id);
  }

  @Put('customers/:id/consents')
  @RequirePermission('crm.manage')
  @RoutePriority('P2')
  @Doc({ summary: 'Accorder ou retirer un consentement (motif, historisé)', response: z.array(Crm.Consent) })
  setConsent(@Ctx() ctx: RequestContext, @ZParams(IdParam) p: { id: string }, @ZBody(Crm.SetConsentBody) body: z.infer<typeof Crm.SetConsentBody>): Promise<Crm.Consent[]> {
    return this.crm.setConsent(ctx, p.id, body);
  }
}
