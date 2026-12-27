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
  confirmedByArtisan: {
    fr: ['Artisan confirmé', '{0} accepte votre demande : la discussion est ouverte.'],
    ar: ['تم تأكيد الحرفي', '{0} قبل طلبك: المحادثة مفتوحة.'],
  },
  declined: {
    fr: ['Un artisan ne peut pas', '{0} ne peut pas prendre votre demande.'],
    ar: ['حرفي غير متاح', '{0} لا يستطيع القيام بطلبك.'],
  },
  released: {
    fr: ['Travail retiré', 'Le client a choisi un autre artisan : {0}.'],
    ar: ['تم سحب العمل', 'اختار العميل حرفيا آخر: {0}.'],
  },
  notSelected: {
    fr: ['Demande attribuée', 'Le client a confié sa demande à quelqu’un d’autre : {0}.'],
    ar: ['تم إسناد الطلب', 'أسند العميل طلبه لشخص آخر: {0}.'],
  },
  workDone: {
    fr: ['Travail terminé', '{0} indique avoir terminé. Confirmez dans l’application.'],
    ar: ['انتهى العمل', '{0} يقول إنه أنهى العمل. أكِّد في التطبيق.'],
  },
  notDoneYet: {
    fr: ['Pas encore terminé', 'Le client indique que le travail n’est pas fini : {0}.'],
    ar: ['لم ينته بعد', 'يقول العميل إن العمل لم ينته: {0}.'],
  },
  validated: {
    fr: ['Travail validé', 'Le client confirme que le travail est fait : {0}.'],
    ar: ['تم تأكيد العمل', 'أكد العميل أن العمل تم: {0}.'],
  },
  closed: {
    fr: ['Demande clôturée', 'La demande est clôturée : {0}.'],
    ar: ['تم إغلاق الطلب', 'تم إغلاق الطلب: {0}.'],
  },
  jobExpired: {
    fr: ['Pas de réponse de l’artisan', '{0} n’a pas répondu en 48 h : vous pouvez choisir un autre artisan.'],
    ar: ['لا رد من الحرفي', '{0} لم يرد خلال 48 ساعة: يمكنك اختيار حرفي آخر.'],
  },
  jobExpiredArtisan: {
    fr: ['Travail expiré', 'Sans réponse de votre part en 48 h, le travail est annulé : {0}.'],
    ar: ['انتهت مهلة العمل', 'بدون رد منك خلال 48 ساعة، تم إلغاء العمل: {0}.'],
  },
  jobAutoDone: {
    fr: ['Travail validé', 'Sans réponse du client en 7 jours, le travail est validé : {0}.'],
    ar: ['تم تأكيد العمل', 'بدون رد من العميل خلال 7 أيام، تم تأكيد العمل: {0}.'],
  },
} as const;

const fill = (s: string, v: string) => s.replace('{0}', v);

type Text = { readonly fr: readonly [string, string]; readonly ar: readonly [string, string] };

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
 * - Demande d'intervention : artisan invité, accepte, refuse, choisi ou
 *   retiré, autre artisan choisi, travail terminé, « pas encore », validé,
 *   clôturé, demande annulée — toujours vers l'autre personne.
 * - Travail direct : délais automatiques (48 h sans réponse, validé après 7 j).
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
          created += (await this.messages(db)) + (await this.requests(db)) + (await this.jobs(db));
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
      invitation_changed: boolean;
      invitation_at: string;
      request_at: string;
      artisan_done_at: string | null;
      closed_reason: string | null;
      invited: number;
      artisan_user: string;
      artisan_name: string;
      customer_id: string;
      specialty: string;
    }>`
      SELECT ra.request_id, ra.status, r.status AS request_status,
             (r.updated_at > now() - ${sql.raw(`interval '${WINDOW}'`)}) AS request_changed,
             (ra.updated_at > now() - ${sql.raw(`interval '${WINDOW}'`)}) AS invitation_changed,
             ra.updated_at::text AS invitation_at, r.updated_at::text AS request_at,
             r.artisan_done_at::text, r.closed_reason,
             (SELECT count(*)::int FROM artisan.request_artisans x WHERE x.request_id = r.id) AS invited,
             p.user_id AS artisan_user, p.business_name AS artisan_name, r.customer_id,
             coalesce(s.name_fr, 'Intervention') AS specialty
      FROM artisan.request_artisans ra
      JOIN artisan.service_requests r ON r.id = ra.request_id
      JOIN artisan.artisan_profiles p ON p.id = ra.artisan_id
      LEFT JOIN artisan.specialties s ON s.id = r.specialty_id
      WHERE (r.handled_by = 'ARTISAN' OR ra.status = 'NOT_SELECTED')
        AND (ra.updated_at > now() - ${sql.raw(`interval '${WINDOW}'`)}
             OR r.updated_at > now() - ${sql.raw(`interval '${WINDOW}'`)})
      LIMIT 300`.execute(db);
    let created = 0;
    for (const x of rows.rows) {
      const artisan = await this.users(db, [x.artisan_user]);
      const artisanLink = `/artisan/demande-client?id=${x.request_id}`;
      const clientLink = `/client/intervention-suivi?id=${x.request_id}`;
      const key = `req:${x.request_id}`;
      const toClient = async (k: string, type: string, text: Text, value: string) =>
        this.once(db, await this.clientUsers(db, x.customer_id), k, type, text, value, clientLink, x.request_id);
      const toArtisan = (k: string, type: string, text: Text, value: string) => this.once(db, artisan, k, type, text, value, artisanLink, x.request_id);

      if (x.request_status === 'CANCELLED') {
        if (x.request_changed && ['ACCEPTED', 'QUOTED', 'SELECTED'].includes(x.status)) {
          created += await toArtisan(`${key}:CANCELLED`, 'artisan.request.cancelled', T.cancelled, x.specialty);
        }
        continue;
      }

      // Réponse de l'artisan ou choix du client (ligne de l'artisan modifiée).
      if (x.invitation_changed) {
        if (x.status === 'INVITED') {
          created += await toArtisan(`${key}:INVITED`, 'artisan.request.invited', T.invited, x.specialty);
        } else if (x.status === 'ACCEPTED') {
          created += await toClient(`${key}:${x.artisan_user}:ACCEPTED`, 'artisan.request.accepted', T.accepted, x.artisan_name);
        } else if (x.status === 'SELECTED') {
          // Seul artisan demandé : il s'est confirmé lui-même en acceptant → le client est prévenu.
          // Sinon c'est le client qui l'a choisi → l'artisan est prévenu.
          created += x.invited === 1
            ? await toClient(`${key}:${x.artisan_user}:CONFIRMED`, 'artisan.request.confirmed', T.confirmedByArtisan, x.artisan_name)
            : await toArtisan(`${key}:SELECTED`, 'artisan.request.selected', T.selected, x.specialty);
        } else if (x.status === 'DECLINED') {
          created += await toClient(`${key}:${x.artisan_user}:DECLINED`, 'artisan.request.declined', T.declined, x.artisan_name);
        } else if (x.status === 'RELEASED') {
          created += await toArtisan(`${key}:RELEASED:${x.invitation_at}`, 'artisan.request.released', T.released, x.specialty);
        } else if (x.status === 'NOT_SELECTED') {
          created += await toArtisan(`${key}:NOT_SELECTED:${x.invitation_at}`, 'artisan.request.not_selected', T.notSelected, x.specialty);
        }
      }

      // Avancement du travail avec l'artisan retenu.
      if (x.status !== 'SELECTED' || !x.request_changed) continue;
      if (x.request_status === 'ACCEPTED' && x.artisan_done_at) {
        created += await toClient(`${key}:WORK_DONE:${x.artisan_done_at}`, 'artisan.request.work_done', T.workDone, x.artisan_name);
      } else if (x.request_status === 'ACCEPTED') {
        // « Pas encore » : la déclaration de fin a été retirée par le client.
        const declared = await sql<{ key: string }>`
          SELECT data->>'eventKey' AS key FROM notification.notifications
          WHERE data->>'eventKey' LIKE ${`${key}:WORK_DONE:%`} AND created_at < ${x.request_at}::timestamptz
          ORDER BY created_at DESC LIMIT 1`.execute(db);
        const last = declared.rows[0]?.key;
        if (last) created += await toArtisan(`${key}:NOT_DONE:${last}`, 'artisan.request.not_done', T.notDoneYet, x.specialty);
      } else if (x.request_status === 'DONE') {
        const byClient = x.closed_reason === 'CLIENT_CONFIRMED';
        created += await toArtisan(`${key}:DONE`, 'artisan.request.done', byClient ? T.validated : T.closed, x.specialty);
        if (!byClient) created += await toClient(`${key}:DONE:client`, 'artisan.request.done', T.closed, x.specialty);
      }
    }
    return created;
  }

  // ------------------------------------------------- travaux directs (délais)

  /**
   * Les actions d'un travail direct écrivent un message (déjà notifié). Les
   * délais automatiques n'en écrivent pas : 48 h sans réponse de l'artisan,
   * 7 jours sans réponse du client après « Travail terminé ».
   */
  private async jobs(db: Db): Promise<number> {
    const rows = await sql<{ id: string; conversation_id: string; status: string; artisan_user: string; artisan_name: string; customer_id: string; specialty: string }>`
      SELECT j.id, j.conversation_id, j.status, p.user_id AS artisan_user, p.business_name AS artisan_name, j.customer_id,
             coalesce(s.name_fr, 'Travail') AS specialty
      FROM artisan.jobs j
      JOIN artisan.artisan_profiles p ON p.id = j.artisan_id
      LEFT JOIN artisan.specialties s ON s.id = j.specialty_id
      WHERE j.closed_at > now() - ${sql.raw(`interval '${WINDOW}'`)}
        AND (j.status = 'EXPIRED' OR (j.status = 'DONE' AND j.auto_closed))
      LIMIT 300`.execute(db);
    let created = 0;
    for (const j of rows.rows) {
      const artisan = await this.users(db, [j.artisan_user]);
      const clientLink = `/client/discussion?id=${j.conversation_id}`;
      const artisanLink = `/artisan/discussion?id=${j.conversation_id}`;
      if (j.status === 'EXPIRED') {
        created += await this.once(db, await this.clientUsers(db, j.customer_id), `job:${j.id}:EXPIRED`, 'artisan.job.expired', T.jobExpired, j.artisan_name, clientLink, j.id);
        created += await this.once(db, artisan, `job:${j.id}:EXPIRED:artisan`, 'artisan.job.expired', T.jobExpiredArtisan, j.specialty, artisanLink, j.id);
      } else {
        created += await this.once(db, artisan, `job:${j.id}:AUTO_DONE`, 'artisan.job.auto_done', T.jobAutoDone, j.specialty, artisanLink, j.id);
      }
    }
    return created;
  }

  private async once(
    db: Db,
    to: readonly Recipient[],
    eventKey: string,
    type: string,
    text: Text,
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
