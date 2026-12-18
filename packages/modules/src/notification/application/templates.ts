import { Injectable } from '@nestjs/common';
import type { Notification } from '@erp/contracts';
import { AppError, type RequestContext } from '@erp/kernel';
import { sql } from 'kysely';
import { notFound, UnitOfWork } from '../../platform';
import { render, variablesOf } from './notification-api';

type Channel = Notification.Template['channel'];

/**
 * Gabarits de notification FR/AR (communs aux sociétés de la plateforme). Une modification
 * ne peut pas retirer une variable que le code fournit : le message resterait incomplet.
 */
@Injectable()
export class Templates {
  constructor(private readonly uow: UnitOfWork) {}

  list(ctx: RequestContext): Promise<Notification.Template[]> {
    return this.uow.read(ctx, async (db) => (await sql<Row>`SELECT ${columns} FROM notification.notification_templates ORDER BY code, channel, locale`.execute(db)).rows.map(toTemplate));
  }

  update(ctx: RequestContext, id: string, body: { subject: string | null; body: string }): Promise<Notification.Template> {
    return this.uow.run(ctx, { reason: 'Gabarit de notification modifié' }, async (tx) => {
      const t = (await sql<Row>`SELECT ${columns} FROM notification.notification_templates WHERE id = ${id}::uuid FOR UPDATE`.execute(tx.db)).rows[0];
      if (!t) throw notFound('notification_template');
      const before = new Set(variablesOf(`${t.subject ?? ''} ${t.body}`));
      const after = new Set(variablesOf(`${body.subject ?? ''} ${body.body}`));
      const lost = [...before].filter((v) => !after.has(v));
      const unknown = [...after].filter((v) => !before.has(v));
      if (lost.length || unknown.length) {
        throw new AppError(
          'BUSINESS_RULE_VIOLATED',
          `Variables à conserver telles quelles : ${[...before].map((v) => `{{${v}}}`).join(', ') || 'aucune'}${unknown.length ? ` (inconnues : ${unknown.map((v) => `{{${v}}}`).join(', ')})` : ''}`,
        );
      }
      await sql`UPDATE notification.notification_templates SET subject = ${body.subject}, body = ${body.body} WHERE id = ${id}::uuid`.execute(tx.db);
      return toTemplate((await sql<Row>`SELECT ${columns} FROM notification.notification_templates WHERE id = ${id}::uuid`.execute(tx.db)).rows[0]!);
    });
  }

  /** Nouvelle langue ou nouveau canal d'un code existant : mêmes variables que la version française. */
  create(ctx: RequestContext, body: { code: string; channel: Channel; locale: 'fr' | 'ar' | 'en'; subject: string | null; body: string }): Promise<Notification.Template> {
    return this.uow.run(ctx, { reason: 'Gabarit de notification ajouté' }, async (tx) => {
      const siblings = await sql<Row>`SELECT ${columns} FROM notification.notification_templates WHERE code = ${body.code}`.execute(tx.db);
      if (!siblings.rows.length) throw new AppError('BUSINESS_RULE_VIOLATED', `Code ${body.code} inconnu : seuls les codes émis par l’application sont utiles`);
      if (siblings.rows.some((s) => s.channel === body.channel && s.locale === body.locale)) throw new AppError('CONFLICT', 'Ce gabarit existe déjà : le modifier');
      const reference = new Set(siblings.rows.flatMap((s) => variablesOf(`${s.subject ?? ''} ${s.body}`)));
      const unknown = variablesOf(`${body.subject ?? ''} ${body.body}`).filter((v) => !reference.has(v));
      if (unknown.length) throw new AppError('BUSINESS_RULE_VIOLATED', `Variables inconnues pour ce code : ${unknown.map((v) => `{{${v}}}`).join(', ')}`);
      const r = await sql<{ id: string }>`
        INSERT INTO notification.notification_templates (code, channel, locale, subject, body)
        VALUES (${body.code}, ${body.channel}, ${body.locale}, ${body.subject}, ${body.body}) RETURNING id`.execute(tx.db);
      return toTemplate((await sql<Row>`SELECT ${columns} FROM notification.notification_templates WHERE id = ${r.rows[0]!.id}::uuid`.execute(tx.db)).rows[0]!);
    });
  }

  preview(body: { subject: string | null; body: string; data: Record<string, string> }) {
    const s = body.subject === null ? null : render(body.subject, body.data);
    const b = render(body.body, body.data);
    return { subject: s?.text ?? null, body: b.text, missing: [...new Set([...(s?.missing ?? []), ...b.missing])] };
  }

  /** Envois des 30 derniers jours par canal et statut (les workers d'envoi traitent les QUEUED). */
  deliveries(ctx: RequestContext) {
    return this.uow.read(ctx, async (db) => ({
      rows: (
        await sql<{ channel: Channel; status: 'QUEUED' | 'SENT' | 'DELIVERED' | 'FAILED' | 'SKIPPED'; count: number }>`
          SELECT d.channel, d.status, count(*)::int AS count FROM notification.notification_deliveries d
          WHERE d.created_at > now() - interval '30 days'
            AND EXISTS (SELECT 1 FROM core.user_role_assignments a WHERE a.company_id = ${ctx.companyId}::uuid
                        AND a.user_id = (SELECT n.user_id FROM notification.notifications n WHERE n.id = d.notification_id AND n.created_at = d.notification_created_at))
          GROUP BY 1, 2 ORDER BY 1, 2`.execute(db)
      ).rows,
    }));
  }
}

const columns = sql`id, code, channel, locale, subject, body`;
interface Row { id: string; code: string; channel: Channel; locale: 'fr' | 'ar' | 'en'; subject: string | null; body: string }
const toTemplate = (t: Row): Notification.Template => ({ ...t, variables: variablesOf(`${t.subject ?? ''} ${t.body}`) });
