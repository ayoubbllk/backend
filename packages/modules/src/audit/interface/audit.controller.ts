import { Controller, Get } from '@nestjs/common';
import { Audit } from '@erp/contracts';
import type { RequestContext } from '@erp/kernel';
import { z } from 'zod';
import { ApiSurface, Ctx, Doc, RequirePermission, RoutePriority, ZQuery } from '../../platform';
import { AuditQueries } from '../application/audit-queries';

const LimitQuery = z.strictObject({ limit: z.coerce.number().int().min(1).max(200).default(50) });

/** Journaux d'audit en lecture seule (permission sensible audit.read). */
@ApiSurface('ERP')
@Controller('erp/v1/audit')
export class AuditController {
  constructor(private readonly audit: AuditQueries) {}

  @Get('logs')
  @RequirePermission('audit.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Journal d’audit : qui, quoi, quand, avant et après, motif', response: Audit.AuditLogPage })
  logs(@Ctx() ctx: RequestContext, @ZQuery(Audit.AuditLogQuery) q: Audit.AuditLogQuery) {
    return this.audit.logs(ctx, q);
  }

  @Get('entity-types')
  @RequirePermission('audit.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Types d’entités présents au journal (90 derniers jours)', response: z.array(z.string()) })
  entityTypes(@Ctx() ctx: RequestContext): Promise<string[]> {
    return this.audit.entityTypes(ctx);
  }

  @Get('logins')
  @RequirePermission('audit.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Connexions réussies et échouées', response: z.array(Audit.LoginEvent) })
  logins(@Ctx() ctx: RequestContext, @ZQuery(Audit.LoginEventQuery) q: { success?: boolean; limit: number }): Promise<Audit.LoginEvent[]> {
    return this.audit.logins(ctx, q);
  }

  @Get('security-events')
  @RequirePermission('audit.read')
  @RoutePriority('P2')
  @Doc({ summary: 'Événements de sécurité (jeton réutilisé, réinitialisations…)', response: z.array(Audit.SecurityEvent) })
  security(@Ctx() ctx: RequestContext, @ZQuery(LimitQuery) q: { limit: number }): Promise<Audit.SecurityEvent[]> {
    return this.audit.security(ctx, q.limit);
  }
}
