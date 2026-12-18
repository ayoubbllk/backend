import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import type { TxContext } from '../../platform';

type Db = Pick<TxContext, 'db'>['db'];
export type OutboundChannel = 'PUSH' | 'SMS' | 'EMAIL' | 'WHATSAPP';

export interface NotifyParams {
  readonly userIds: readonly string[];
  /** Code du gabarit (ex. crm.complaint.assigned). */
  readonly code: string;
  /** Variables {{nom}} du gabarit. */
  readonly data: Readonly<Record<string, string>>;
  /** Écran de l'application à ouvrir depuis la notification. */
  readonly link?: string;
  /** Canaux d'envoi en plus de la notification in-app (mis en file pour les workers d'envoi). */
  readonly channels?: readonly OutboundChannel[];
}

/** Remplace {{nom}} par sa valeur ; renvoie aussi les variables absentes. */
export function render(text: string, data: Readonly<Record<string, string>>): { text: string; missing: string[] } {
  const missing = new Set<string>();
  const out = text.replace(/\{\{\s*([a-zA-Z][a-zA-Z0-9_]*)\s*\}\}/g, (_, name: string) => {
    const value = data[name];
    if (value === undefined) {
      missing.add(name);
      return '';
    }
    return value;
  });
  return { text: out, missing: [...missing] };
}

export const variablesOf = (text: string) => [...new Set([...text.matchAll(/\{\{\s*([a-zA-Z][a-zA-Z0-9_]*)\s*\}\}/g)].map((m) => m[1]!))];

/**
 * API publique des notifications : une notification in-app par destinataire, rédigée
 * dans sa langue à partir du gabarit (repli en français, puis sur le gabarit PUSH), et
 * un envoi par canal demandé, mis en file (statut QUEUED) pour les workers d'envoi ;
 * sans gabarit pour un canal, l'envoi est noté SKIPPED. Rien n'est jamais envoyé dans
 * la transaction métier.
 */
@Injectable()
export class NotificationApi {
  async notify(tx: Pick<TxContext, 'db'>, params: NotifyParams): Promise<number> {
    const userIds = [...new Set(params.userIds)];
    if (!userIds.length) return 0;
    const users = await sql<{ id: string; locale: string }>`SELECT id, locale FROM core.users WHERE id = ANY(${userIds}::uuid[]) AND status = 'ACTIVE'`.execute(tx.db);
    const templates = await sql<{ channel: string; locale: string; subject: string | null; body: string }>`
      SELECT channel, locale, subject, body FROM notification.notification_templates WHERE code = ${params.code}`.execute(tx.db);
    const pick = (channel: string, locale: string) =>
      templates.rows.find((t) => t.channel === channel && t.locale === locale) ?? templates.rows.find((t) => t.channel === channel && t.locale === 'fr');
    let sent = 0;
    for (const u of users.rows) {
      const inApp = pick('IN_APP', u.locale) ?? pick('PUSH', u.locale);
      const title = render(inApp?.subject ?? defaultTitle(params.code), params.data).text;
      const body = render(inApp?.body ?? Object.values(params.data).join(' · '), params.data).text;
      const n = (
        await sql<{ id: string; created_at: string }>`
          INSERT INTO notification.notifications (user_id, type, title, body, data)
          VALUES (${u.id}::uuid, ${params.code}, ${title}, ${body}, ${JSON.stringify({ ...params.data, ...(params.link ? { link: params.link } : {}) })}::jsonb)
          RETURNING id, created_at::text`.execute(tx.db)
      ).rows[0]!;
      await delivery(tx.db, n, 'IN_APP', 'SENT', null);
      for (const channel of params.channels ?? []) {
        const t = pick(channel, u.locale);
        await delivery(tx.db, n, channel, t ? 'QUEUED' : 'SKIPPED', t ? null : `Gabarit ${params.code} absent pour ${channel}`);
      }
      sent++;
    }
    return sent;
  }
}

async function delivery(db: Db, n: { id: string; created_at: string }, channel: string, status: 'SENT' | 'QUEUED' | 'SKIPPED', error: string | null) {
  await sql`
    INSERT INTO notification.notification_deliveries (notification_id, notification_created_at, channel, provider, status, error, sent_at)
    VALUES (${n.id}::uuid, ${n.created_at}::timestamptz, ${channel}, ${channel === 'IN_APP' ? 'app' : 'pending'}, ${status}, ${error}, ${status === 'SENT' ? sql`now()` : null})`.execute(db);
}

function defaultTitle(code: string): string {
  return code.split('.').slice(-1)[0]!.replace(/_/g, ' ');
}
