import { randomUUID } from 'node:crypto';
import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { AppError, Grants, type Locale, type RequestContext, requireUserId } from '@erp/kernel';
import { sql } from 'kysely';
import { Database } from '../../platform';
import { PushSender } from './push-sender';
import { RouteNotifications } from './route-notifications';

const EVERY_MS = 15_000;

/**
 * Notifications push des tournées, même application fermée : toutes les 15 s, le
 * serveur crée les notifications de tournée de chaque compte mobile qui a un jeton
 * push (comme le fait l'application ouverte), puis envoie par Firebase toute
 * notification non lue récente pas encore poussée. Chaque envoi est noté dans
 * notification.notification_deliveries (canal PUSH, fournisseur fcm).
 */
@Injectable()
export class RoutePush implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(RoutePush.name);
  private timer: NodeJS.Timeout | null = null;
  private busy = false;

  constructor(
    private readonly database: Database,
    private readonly sender: PushSender,
    private readonly notes: RouteNotifications,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.sender.enabled) return;
    this.timer = setInterval(() => void this.tick(), EVERY_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** Jeton Firebase de l'appareil de la session (envoyé par l'app à chaque ouverture). */
  async savePushToken(ctx: RequestContext, token: string | null): Promise<void> {
    const userId = requireUserId(ctx);
    const deviceId = ctx.actor.kind === 'user' ? ctx.actor.deviceId : null;
    if (!deviceId) throw new AppError('FORBIDDEN');
    const db = this.database.ops;
    if (token) {
      // Un jeton n'appartient qu'à un appareil : il change de compte à la reconnexion.
      await db.updateTable('core.devices').set({ push_token: null }).where('push_token', '=', token).where('id', '<>', deviceId).execute();
    }
    await db.updateTable('core.devices').set({ push_token: token }).where('id', '=', deviceId).where('user_id', '=', userId).execute();
  }

  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      await this.createRouteNotes();
      await this.sendPending();
    } catch (e) {
      this.logger.warn(`Notifications push : ${(e as Error).message}`);
    } finally {
      this.busy = false;
    }
  }

  /** Comptes avec un téléphone joignable : notifications de tournée à jour. */
  private async createRouteNotes(): Promise<void> {
    const db = this.database.ops;
    const users = await sql<{ user_id: string; session_id: string; device_id: string; company_id: string; locale: string }>`
      SELECT DISTINCT ON (d.user_id) d.user_id, s.id AS session_id, d.id AS device_id, s.company_id, u.locale
      FROM core.devices d
      JOIN core.sessions s ON s.device_id = d.id AND s.audience = 'MOBILE'
                          AND s.revoked_at IS NULL AND s.expires_at > now() AND s.company_id IS NOT NULL
      JOIN core.users u ON u.id = d.user_id AND u.status = 'ACTIVE'
      WHERE d.push_token IS NOT NULL AND d.revoked_at IS NULL
      ORDER BY d.user_id, s.created_at DESC`.execute(db);
    for (const u of users.rows) {
      try {
        const grants = await sql<{ permission: string; branch_id: string | null; store_id: string | null; warehouse_id: string | null }>`
          SELECT permission, branch_id, store_id, warehouse_id
          FROM core.user_grants(${u.user_id}::uuid, ${u.company_id}::uuid, 'MOBILE')`.execute(db);
        const g = Grants.of(grants.rows.map((r) => ({ permission: r.permission, branchId: r.branch_id, storeId: r.store_id, warehouseId: r.warehouse_id })));
        const id = randomUUID();
        const ctx: RequestContext = {
          requestId: id,
          traceId: id.replace(/-/g, ''),
          traceparent: null,
          actor: { kind: 'user', userId: u.user_id, sessionId: u.session_id, deviceId: u.device_id },
          audience: 'MOBILE',
          surface: 'ops',
          locale: (['fr', 'ar', 'en'].includes(u.locale) ? u.locale : 'fr') as Locale,
          companyId: u.company_id,
          branchIds: g.rlsBranches(),
          grants: g,
        };
        await this.notes.sync(ctx);
      } catch (e) {
        this.logger.debug(`Notifications de tournée (${u.user_id}) : ${(e as Error).message}`);
      }
    }
  }

  /** Notifications non lues des 30 dernières minutes, pas encore poussées. */
  private async sendPending(): Promise<void> {
    const db = this.database.ops;
    const pending = await sql<{ id: string; created_at: string; user_id: string; type: string; title: string; body: string; link: string | null }>`
      SELECT n.id, n.created_at::text, n.user_id, n.type, n.title, n.body, n.data->>'link' AS link
      FROM notification.notifications n
      WHERE n.created_at > now() - interval '30 minutes' AND n.read_at IS NULL
        AND EXISTS (SELECT 1 FROM core.devices d WHERE d.user_id = n.user_id AND d.push_token IS NOT NULL AND d.revoked_at IS NULL
                      AND EXISTS (SELECT 1 FROM core.sessions s WHERE s.device_id = d.id AND s.revoked_at IS NULL AND s.expires_at > now()))
        AND NOT EXISTS (SELECT 1 FROM notification.notification_deliveries x
                        WHERE x.notification_id = n.id AND x.channel = 'PUSH' AND x.status IN ('SENT', 'FAILED'))
      ORDER BY n.created_at
      LIMIT 200`.execute(db);
    for (const n of pending.rows) {
      // Appareils avec une session ouverte : rien après une déconnexion.
      const devices = (
        await sql<{ id: string; push_token: string }>`
          SELECT d.id, d.push_token FROM core.devices d
          WHERE d.user_id = ${n.user_id}::uuid AND d.push_token IS NOT NULL AND d.revoked_at IS NULL
            AND EXISTS (SELECT 1 FROM core.sessions s WHERE s.device_id = d.id AND s.revoked_at IS NULL AND s.expires_at > now())`.execute(db)
      ).rows;
      let ok = false;
      let error: string | null = null;
      for (const d of devices) {
        const r = await this.sender.send({
          token: d.push_token,
          title: n.title,
          body: n.body,
          data: { id: n.id, type: n.type, link: n.link ?? '' },
        });
        if (r === 'sent') ok = true;
        else if (r === 'invalid') await db.updateTable('core.devices').set({ push_token: null }).where('id', '=', d.id).execute();
        else error = 'Envoi Firebase refusé';
      }
      const status = ok ? 'SENT' : 'FAILED';
      const updated = await sql`
        UPDATE notification.notification_deliveries
        SET provider = 'fcm', status = ${status}, error = ${ok ? null : error ?? 'Aucun appareil joignable'},
            sent_at = ${ok ? sql`now()` : null}, updated_at = now()
        WHERE notification_id = ${n.id}::uuid AND channel = 'PUSH' AND status IN ('QUEUED', 'SKIPPED')`.execute(db);
      if (!Number(updated.numAffectedRows ?? 0)) {
        await sql`
          INSERT INTO notification.notification_deliveries (notification_id, notification_created_at, channel, provider, status, error, sent_at)
          VALUES (${n.id}::uuid, ${n.created_at}::timestamptz, 'PUSH', 'fcm', ${status},
                  ${ok ? null : error ?? 'Aucun appareil joignable'}, ${ok ? sql`now()` : null})`.execute(db);
      }
    }
  }
}
