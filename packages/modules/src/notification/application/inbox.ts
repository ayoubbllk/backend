import { Injectable } from '@nestjs/common';
import type { Notification } from '@erp/contracts';
import { type RequestContext, requireUserId } from '@erp/kernel';
import { sql } from 'kysely';
import { decodeCursor, encodeCursor, notFound, UnitOfWork } from '../../platform';

/** Boîte de réception in-app de l'utilisateur connecté (ERP, boutique, applications). */
@Injectable()
export class Inbox {
  constructor(private readonly uow: UnitOfWork) {}

  list(ctx: RequestContext, query: { unread?: boolean; cursor?: string; limit: number }): Promise<{ items: Notification.NotificationItem[]; nextCursor: string | null }> {
    const userId = requireUserId(ctx);
    return this.uow.read(ctx, async (db) => {
      const after = decodeCursor(query.cursor, 2);
      const rows = await sql<{ id: string; type: string; title: string; body: string; data: Record<string, unknown>; created_at: Date; read_at: Date | null; k: string }>`
        SELECT id, type, title, body, data, created_at, read_at, created_at::text AS k FROM notification.notifications
        WHERE user_id = ${userId}::uuid AND created_at > now() - interval '180 days'
          ${query.unread ? sql`AND read_at IS NULL` : sql``}
          ${after ? sql`AND (created_at, id) < (${after[0]}::timestamptz, ${after[1]}::uuid)` : sql``}
        ORDER BY created_at DESC, id DESC LIMIT ${query.limit + 1}`.execute(db);
      const page = rows.rows.slice(0, query.limit);
      const last = page[page.length - 1];
      return {
        items: page.map((n) => ({
          id: n.id,
          type: n.type,
          title: n.title,
          body: n.body,
          link: typeof n.data.link === 'string' ? n.data.link : null,
          createdAt: new Date(n.created_at).toISOString(),
          readAt: n.read_at ? new Date(n.read_at).toISOString() : null,
        })),
        nextCursor: rows.rows.length > query.limit && last ? encodeCursor([last.k, last.id]) : null,
      };
    });
  }

  unread(ctx: RequestContext): Promise<{ unread: number }> {
    const userId = requireUserId(ctx);
    return this.uow.read(ctx, async (db) => {
      const r = await sql<{ n: number }>`
        SELECT count(*)::int AS n FROM notification.notifications
        WHERE user_id = ${userId}::uuid AND read_at IS NULL AND created_at > now() - interval '180 days'`.execute(db);
      return { unread: r.rows[0]!.n };
    });
  }

  markRead(ctx: RequestContext, id: string): Promise<{ unread: number }> {
    const userId = requireUserId(ctx);
    return this.uow.run(ctx, {}, async (tx) => {
      const r = await sql`UPDATE notification.notifications SET read_at = coalesce(read_at, now()) WHERE id = ${id}::uuid AND user_id = ${userId}::uuid`.execute(tx.db);
      if (!r.numAffectedRows) throw notFound('notification');
      return this.count(tx.db, userId);
    });
  }

  markAllRead(ctx: RequestContext): Promise<{ unread: number }> {
    const userId = requireUserId(ctx);
    return this.uow.run(ctx, {}, async (tx) => {
      await sql`UPDATE notification.notifications SET read_at = now() WHERE user_id = ${userId}::uuid AND read_at IS NULL`.execute(tx.db);
      return this.count(tx.db, userId);
    });
  }

  private async count(db: Parameters<Parameters<UnitOfWork['read']>[1]>[0], userId: string) {
    const r = await sql<{ n: number }>`SELECT count(*)::int AS n FROM notification.notifications WHERE user_id = ${userId}::uuid AND read_at IS NULL AND created_at > now() - interval '180 days'`.execute(db);
    return { unread: r.rows[0]!.n };
  }
}
