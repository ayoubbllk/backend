import { Injectable } from '@nestjs/common';
import type { Audit } from '@erp/contracts';
import { AppError, type RequestContext } from '@erp/kernel';
import { sql } from 'kysely';
import { UnitOfWork } from '../../platform';

function companyOf(ctx: RequestContext): string {
  if (!ctx.companyId) throw new AppError('COMPANY_REQUIRED');
  return ctx.companyId;
}

/** Consultation des journaux en insertion seule : audit métier, connexions, événements de sécurité. */
@Injectable()
export class AuditQueries {
  constructor(private readonly uow: UnitOfWork) {}

  logs(ctx: RequestContext, q: Audit.AuditLogQuery): Promise<{ items: Audit.AuditLog[]; nextBeforeId: number | null }> {
    const companyId = companyOf(ctx);
    return this.uow.read(ctx, async (db) => {
      const rows = await sql<{
        id: string;
        occurred_at: Date;
        user_id: string | null;
        user_label: string | null;
        action: string;
        entity_type: string;
        entity_id: string | null;
        old_values: Record<string, unknown> | null;
        new_values: Record<string, unknown> | null;
        reason: string | null;
        ip: string | null;
      }>`
        SELECT l.id, l.occurred_at, l.user_id, coalesce(u.email::text, u.phone) AS user_label, l.action, l.entity_type, l.entity_id,
               l.old_values, l.new_values, l.reason, host(l.ip) AS ip
        FROM audit.audit_logs l
        LEFT JOIN core.users u ON u.id = l.user_id
        WHERE l.company_id = ${companyId}::uuid
          ${q.entityType ? sql`AND l.entity_type = ${q.entityType}` : sql``}
          ${q.entityId ? sql`AND l.entity_id = ${q.entityId}::uuid` : sql``}
          ${q.userId ? sql`AND l.user_id = ${q.userId}::uuid` : sql``}
          ${q.action ? sql`AND l.action = ${q.action}` : sql``}
          ${q.from ? sql`AND l.occurred_at >= ${q.from}::timestamptz` : sql``}
          ${q.to ? sql`AND l.occurred_at < ${q.to}::timestamptz` : sql``}
          ${q.beforeId ? sql`AND l.id < ${q.beforeId}` : sql``}
        ORDER BY l.id DESC
        LIMIT ${q.limit + 1}`.execute(db);
      const page = rows.rows.slice(0, q.limit);
      return {
        items: page.map((r) => ({
          id: Number(r.id),
          occurredAt: r.occurred_at.toISOString(),
          userId: r.user_id,
          userLabel: r.user_label,
          action: r.action,
          entityType: r.entity_type,
          entityId: r.entity_id,
          oldValues: r.old_values,
          newValues: r.new_values,
          reason: r.reason,
          ip: r.ip,
        })),
        nextBeforeId: rows.rows.length > q.limit ? Number(page[page.length - 1]!.id) : null,
      };
    });
  }

  /** Types d'entités présents au journal sur 90 jours (filtre de l'écran). */
  entityTypes(ctx: RequestContext): Promise<string[]> {
    const companyId = companyOf(ctx);
    return this.uow.read(ctx, async (db) => {
      const rows = await sql<{ entity_type: string }>`
        SELECT DISTINCT entity_type FROM audit.audit_logs
        WHERE company_id = ${companyId}::uuid AND occurred_at > now() - interval '90 days' ORDER BY 1`.execute(db);
      return rows.rows.map((r) => r.entity_type);
    });
  }

  /** Connexions des utilisateurs de la société, et tentatives sur des identifiants inconnus (user_id NULL). */
  logins(ctx: RequestContext, q: { success?: boolean; limit: number }): Promise<Audit.LoginEvent[]> {
    const companyId = companyOf(ctx);
    return this.uow.read(ctx, async (db) => {
      const rows = await sql<{ id: string; user_id: string | null; identifier: string | null; success: boolean; ip: string | null; user_agent: string | null; occurred_at: Date }>`
        SELECT e.id, e.user_id, e.identifier, e.success, host(e.ip) AS ip, e.user_agent, e.occurred_at
        FROM audit.login_events e
        WHERE (e.user_id IS NULL OR EXISTS (SELECT 1 FROM core.user_role_assignments a WHERE a.user_id = e.user_id AND a.company_id = ${companyId}::uuid))
          ${q.success === undefined ? sql`` : sql`AND e.success = ${q.success}`}
        ORDER BY e.occurred_at DESC
        LIMIT ${q.limit}`.execute(db);
      return rows.rows.map((r) => ({
        id: r.id,
        userId: r.user_id,
        identifier: r.identifier,
        success: r.success,
        ip: r.ip,
        userAgent: r.user_agent,
        occurredAt: r.occurred_at.toISOString(),
      }));
    });
  }

  security(ctx: RequestContext, limit: number): Promise<Audit.SecurityEvent[]> {
    const companyId = companyOf(ctx);
    return this.uow.read(ctx, async (db) => {
      const rows = await sql<{ id: string; user_id: string | null; user_label: string | null; type: string; severity: string; details: Record<string, unknown> | null; occurred_at: Date }>`
        SELECT e.id, e.user_id, coalesce(u.email::text, u.phone) AS user_label, e.type, e.severity, e.details, e.occurred_at
        FROM audit.security_events e
        LEFT JOIN core.users u ON u.id = e.user_id
        WHERE e.user_id IS NULL OR EXISTS (SELECT 1 FROM core.user_role_assignments a WHERE a.user_id = e.user_id AND a.company_id = ${companyId}::uuid)
        ORDER BY e.occurred_at DESC
        LIMIT ${limit}`.execute(db);
      return rows.rows.map((r) => ({
        id: r.id,
        userId: r.user_id,
        userLabel: r.user_label,
        type: r.type,
        severity: r.severity,
        details: r.details,
        occurredAt: r.occurred_at.toISOString(),
      }));
    });
  }
}
