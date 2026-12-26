import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import type { DB } from '@erp/db';
import { sql, type Transaction } from 'kysely';
import { Database } from '../../platform';

const EVERY_MS = 15_000;
/** Seuls les événements récents donnent une notification (pas d'historique au démarrage). */
const WINDOW = '10 minutes';
/** Plusieurs messages rapprochés : une seule notification, mise à jour. */
const GROUP_SECONDS = 60;

type Lang = 'fr' | 'ar';

/**
 * Messages automatiques écrits par les actions d'un travail (direct-jobs.ts,
 * NOTE) : traduits pour un compte en arabe. Le motif éventuel reste tel quel.
 */
const NOTE_AR: ReadonlyArray<readonly [string, string]> = [
  ['📋 Je vous confie ce travail', '📋 أوكل إليك هذا العمل'],
  ['✅ Je confirme le travail', '✅ أؤكد العمل'],
  ['❌ Je ne peux pas prendre ce travail', '❌ لا أستطيع القيام بهذا العمل'],
  ['❌ Je me désiste de ce travail', '❌ أنسحب من هذا العمل'],
  ['🔔 Travail terminé, merci de valider', '🔔 انتهى العمل، يرجى التأكيد'],
  ['↩️ J’annule ce travail', '↩️ ألغي هذا العمل'],
  ['✅ C’est fait, travail validé', '✅ تم، العمل مؤكَّد'],
  ['⏳ Pas encore terminé', '⏳ لم ينته بعد'],
];

const T = {
  invited: {
    fr: ['Nouvelle demande d’intervention', 'Un client vous propose un travail : {0}.'],
    ar: ['طلب تدخل جديد', 'عميل يقترح عليك عملا: {0}.'],
  },
  accepted: {
    fr: ['Un artisan a répondu', '{0} accepte votre demande. Vous pouvez discuter et le choisir.'],
    ar: ['ردّ حرفي على طلبك', '{0} يقبل طلبك. يمكنك التحدث معه واختياره.'],
  },
  selected: {
    fr: ['Vous êtes choisi', 'Le client vous confie le travail : {0}.'],
    ar: ['تم اختيارك', 'العميل أوكل إليك العمل: {0}.'],
  },
  cancelled: {
    fr: ['Demande annulée', 'Le client a annulé sa demande : {0}.'],
    ar: ['تم إلغاء الطلب', 'ألغى العميل طلبه: {0}.'],
  },
} as const;

const fill = (s: string, v: string) => s.replace('{0}', v);

interface Recipient {
  readonly userId: string;
  readonly lang: Lang;
}

/**
 * Notifications de la place de marché (clients et artisans), sans toucher aux
 * actions elles-mêmes : toutes les 15 s, le serveur regarde ce qui a changé et
 * prévient l'autre personne.
 *
 * - Nouveau message dans une discussion → le destinataire. Les actions d'un
 *   travail direct (choisir, confirmer, refuser, annuler, terminé, validé…)
 *   écrivent déjà un message : elles sont couvertes ici.
 * - Demande d'intervention : artisan invité, artisan qui accepte (→ client),
 *   artisan choisi, demande annulée (→ artisans concernés).
 *
 * Une seule instance à la fois (verrou PostgreSQL) et une clé par événement
 * (`data.eventKey`) : pas de doublon, même avec plusieurs serveurs. Les
 * notifications créées ici sont poussées par Firebase comme les autres
 * (RoutePush.sendPending).
 */
@Injectable()
export class MarketplaceNotifications implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(MarketplaceNotifications.name);
  private timer: NodeJS.Timeout | null = null;
  private busy = false;

  constructor(private readonly database: Database) {}

  onApplicationBootstrap(): void {
    if (process.env.MARKETPLACE_NOTIFICATIONS === 'off') return;
    this.timer = setInterval(() => void this.tick(), EVERY_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async tick(): Promise<number> {
    if (this.busy) return 0;
    this.busy = true;
    try {
      return await this.database.ops.transaction().execute(async (db) => {
        const lock = await sql<{ ok: boolean }>`SELECT pg_try_advisory_xact_lock(hashtext('marketplace-notifications')) AS ok`.execute(db);
        if (!lock.rows[0]?.ok) return 0;
        // Les clients (sales.customers) sont isolés par société (RLS) : on passe
        // chaque société à son tour.
        const companies = await sql<{ id: string }>`SELECT id FROM core.companies`.execute(db);
        let created = 0;
        for (const c of companies.rows) {
          await sql`SELECT set_config('app.company_id', ${c.id}, true)`.execute(db);
          created += (await this.messages(db)) + (await this.requests(db));
        }
        return created;
      });
    } catch (e) {
      this.logger.warn(`Notifications clients / artisans : ${(e as Error).message}`);
      return 0;
    } finally {
      this.busy = false;
    }
  }

  // ------------------------------------------------------------------ messages

  private async messages(db: Db): Promise<number> {
    const rows = await sql<{
      id: string;
      conversation_id: string;
      sent_at: string;
      body: string;
      sender_user_id: string;
      artisan_user: string;
      artisan_name: string;
      client_name: string;
      customer_id: string;
    }>`
      SELECT m.id, m.conversation_id, m.sent_at::text, left(m.body, 300) AS body, m.sender_user_id,
             p.user_id AS artisan_user, p.business_name AS artisan_name,
             coalesce(nullif(trim(coalesce(c.first_name, '') || ' ' || left(coalesce(c.last_name, ''), 1)
                      || CASE WHEN coalesce(c.last_name, '') <> '' THEN '.' ELSE '' END), ''), c.display_name) AS client_name,
             c.id AS customer_id
      FROM artisan.messages m
      JOIN artisan.conversations cv ON cv.id = m.conversation_id
      LEFT JOIN artisan.service_requests r ON r.id = cv.request_id
      JOIN sales.customers c ON c.id = coalesce(r.customer_id, cv.customer_id)
      JOIN artisan.artisan_profiles p ON p.id = cv.artisan_id
      WHERE m.sent_at > now() - ${sql.raw(`interval '${WINDOW}'`)} AND m.read_at IS NULL
      ORDER BY m.sent_at, m.id
      LIMIT 300`.execute(db);
    let created = 0;
    for (const m of rows.rows) {
      const fromArtisan = m.sender_user_id === m.artisan_user;
      const to = fromArtisan ? await this.clientUsers(db, m.customer_id) : await this.users(db, [m.artisan_user]);
      for (const r of to) {
        if (r.userId === m.sender_user_id) continue;
        const link = `${fromArtisan ? '/client/discussion' : '/artisan/discussion'}?id=${m.conversation_id}`;
        created += await this.chatNote(db, r, m.conversation_id, m.id, m.sent_at, fromArtisan ? m.artisan_name : m.client_name, translateNote(m.body, r.lang), link);
      }
    }
    return created;
  }

  /** Une notification par message, ou mise à jour de celle d'il y a moins d'une minute (rafale). */
  private async chatNote(db: Db, r: Recipient, conversationId: string, messageId: string, sentAt: string, title: string, body: string, link: string): Promise<number> {
    const covered = await sql<{ id: string; recent: boolean }>`
      SELECT id, (read_at IS NULL AND created_at > now() - make_interval(secs => ${GROUP_SECONDS})) AS recent
      FROM notification.notifications
      WHERE user_id = ${r.userId}::uuid AND type = 'artisan.chat.message'
        AND data->>'conversationId' = ${conversationId}
      ORDER BY (data->>'sentAt')::timestamptz DESC
      LIMIT 1`.execute(db);
    const last = covered.rows[0];
    const already = await sql<{ n: number }>`
      SELECT count(*)::int AS n FROM notification.notifications
      WHERE user_id = ${r.userId}::uuid AND type = 'artisan.chat.message'
        AND data->>'conversationId' = ${conversationId}
        AND (data->>'sentAt')::timestamptz >= ${sentAt}::timestamptz`.execute(db);
    if ((already.rows[0]?.n ?? 0) > 0) return 0;
    const data = JSON.stringify({ conversationId, eventKey: `msg:${messageId}`, sentAt, link });
    if (last?.recent) {
      await sql`UPDATE notification.notifications SET body = ${body}, data = ${data}::jsonb WHERE id = ${last.id}::uuid`.execute(db);
      return 0;
    }
    await sql`
      INSERT INTO notification.notifications (user_id, type, title, body, data)
      VALUES (${r.userId}::uuid, 'artisan.chat.message', ${title}, ${body}, ${data}::jsonb)`.execute(db);
    return 1;
  }

  // ---------------------------------------------------- demandes d'intervention

  private async requests(db: Db): Promise<number> {
    const rows = await sql<{
      request_id: string;
      status: string;
      request_status: string;
      request_changed: boolean;
      artisan_user: string;
      artisan_name: string;
      customer_id: string;
      specialty: string;
    }>`
      SELECT ra.request_id, ra.status, r.status AS request_status,
             (r.updated_at > now() - ${sql.raw(`interval '${WINDOW}'`)}) AS request_changed,
             p.user_id AS artisan_user, p.business_name AS artisan_name, r.customer_id,
             coalesce(s.name_fr, 'Intervention') AS specialty
      FROM artisan.request_artisans ra
      JOIN artisan.service_requests r ON r.id = ra.request_id AND r.handled_by = 'ARTISAN'
      JOIN artisan.artisan_profiles p ON p.id = ra.artisan_id
      LEFT JOIN artisan.specialties s ON s.id = r.specialty_id
      WHERE ra.updated_at > now() - ${sql.raw(`interval '${WINDOW}'`)}
         OR (r.status = 'CANCELLED' AND r.updated_at > now() - ${sql.raw(`interval '${WINDOW}'`)})
      LIMIT 300`.execute(db);
    let created = 0;
    for (const x of rows.rows) {
      const artisan = await this.users(db, [x.artisan_user]);
      const artisanLink = `/artisan/demande-client?id=${x.request_id}`;
      const clientLink = `/client/intervention-suivi?id=${x.request_id}`;
      if (x.request_status === 'CANCELLED' && x.request_changed && ['ACCEPTED', 'QUOTED', 'SELECTED'].includes(x.status)) {
        created += await this.once(db, artisan, `req:${x.request_id}:CANCELLED`, 'artisan.request.cancelled', T.cancelled, x.specialty, artisanLink, x.request_id);
        continue;
      }
      if (x.request_status === 'CANCELLED') continue;
      if (x.status === 'INVITED') {
        created += await this.once(db, artisan, `req:${x.request_id}:INVITED`, 'artisan.request.invited', T.invited, x.specialty, artisanLink, x.request_id);
      } else if (x.status === 'ACCEPTED') {
        const clients = await this.clientUsers(db, x.customer_id);
        created += await this.once(db, clients, `req:${x.request_id}:${x.artisan_user}:ACCEPTED`, 'artisan.request.accepted', T.accepted, x.artisan_name, clientLink, x.request_id);
      } else if (x.status === 'SELECTED') {
        created += await this.once(db, artisan, `req:${x.request_id}:SELECTED`, 'artisan.request.selected', T.selected, x.specialty, artisanLink, x.request_id);
      }
    }
    return created;
  }

  private async once(
    db: Db,
    to: readonly Recipient[],
    eventKey: string,
    type: string,
    text: { readonly fr: readonly [string, string]; readonly ar: readonly [string, string] },
    value: string,
    link: string,
    requestId: string,
  ): Promise<number> {
    let created = 0;
    for (const r of to) {
      const [title, body] = text[r.lang];
      const res = await sql`
        INSERT INTO notification.notifications (user_id, type, title, body, data)
        SELECT ${r.userId}::uuid, ${type}, ${title}, ${fill(body, value)},
               ${JSON.stringify({ requestId, eventKey, link })}::jsonb
        WHERE NOT EXISTS (SELECT 1 FROM notification.notifications
                          WHERE user_id = ${r.userId}::uuid AND data->>'eventKey' = ${eventKey})`.execute(db);
      created += Number(res.numAffectedRows ?? 0);
    }
    return created;
  }

  // ------------------------------------------------------------------ comptes

  private async clientUsers(db: Db, customerId: string): Promise<Recipient[]> {
    const rows = await sql<{ id: string; locale: string }>`
      SELECT u.id, u.locale FROM sales.customer_users cu JOIN core.users u ON u.id = cu.user_id
      WHERE cu.customer_id = ${customerId}::uuid AND cu.role IN ('OWNER', 'BUYER') AND u.status = 'ACTIVE'`.execute(db);
    return rows.rows.map((u) => ({ userId: u.id, lang: u.locale === 'ar' ? 'ar' : 'fr' }));
  }

  private async users(db: Db, ids: readonly string[]): Promise<Recipient[]> {
    if (!ids.length) return [];
    const rows = await sql<{ id: string; locale: string }>`
      SELECT id, locale FROM core.users WHERE id = ANY(${ids as string[]}::uuid[]) AND status = 'ACTIVE'`.execute(db);
    return rows.rows.map((u) => ({ userId: u.id, lang: u.locale === 'ar' ? 'ar' : 'fr' }));
  }
}

type Db = Transaction<DB>;

function translateNote(body: string, lang: Lang): string {
  if (lang !== 'ar') return body;
  for (const [fr, ar] of NOTE_AR) {
    if (body.startsWith(fr)) return ar + body.slice(fr.length);
  }
  return body;
}
