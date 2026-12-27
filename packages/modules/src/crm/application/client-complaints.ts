import { Injectable } from '@nestjs/common';
import type { Crm } from '@erp/contracts';
import { AppError, type RequestContext, requireUserId } from '@erp/kernel';
import { sql } from 'kysely';
import { NotificationApi } from '../../notification';
import { notFound, type TxContext, UnitOfWork } from '../../platform';

type Db = Pick<TxContext, 'db'>['db'];
type Status = Crm.Complaint['status'];
type Reason = Crm.ClientComplaintReason;

/** Libellé lisible par l'équipe : il ouvre le sujet de la réclamation dans l'ERP (« [Colis abîmé] … »). */
const REASON_LABEL: Record<Reason, string> = {
  MISSING_ITEM: 'Article manquant',
  DAMAGED: 'Produit abîmé',
  WRONG_ITEM: 'Mauvais article',
  LATE: 'Livraison en retard',
  DELIVERY: 'Problème avec le livreur',
  PAYMENT: 'Problème de paiement',
  OTHER: 'Autre problème',
};
const LABEL_REASON = new Map(Object.entries(REASON_LABEL).map(([k, v]) => [v, k as Reason]));

/** Au plus trois réclamations en cours par client : au-delà, l'équipe le rappelle. */
const MAX_OPEN = 3;
const STATUSES: readonly Status[] = ['OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED', 'REJECTED'];

/**
 * Réclamations envoyées par le client depuis l'application. Elles entrent dans le
 * circuit CRM existant (crm.complaints, même journal d'historique) : l'équipe les
 * traite depuis l'ERP comme les autres, et le client suit leur état.
 *
 * Audience WEB : la RLS ne cloisonne pas les clients entre eux, chaque requête filtre
 * donc sur les fiches client de l'utilisateur et sur ses propres réclamations.
 */
@Injectable()
export class ClientComplaints {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly notifications: NotificationApi,
  ) {}

  mine(ctx: RequestContext): Promise<Crm.ClientComplaint[]> {
    const me = requireUserId(ctx);
    return this.uow.read(ctx, async (db) => {
      const rows = await sql<Row>`
        SELECT ${columns} ${from}
        WHERE c.created_by = ${me}::uuid AND c.customer_id IN (${ownCustomers(me)})
        ORDER BY c.created_at DESC, c.id DESC LIMIT 50`.execute(db);
      return withHistory(db, rows.rows);
    });
  }

  create(ctx: RequestContext, body: Crm.CreateClientComplaintBody): Promise<Crm.ClientComplaint> {
    const me = requireUserId(ctx);
    return this.uow.run(ctx, { reason: 'Réclamation envoyée depuis l’application' }, async (tx) => {
      let customerId: string;
      let orderNumber: string | null = null;
      if (body.orderId) {
        const o = (
          await sql<{ customer_id: string; number: string }>`
            SELECT o.customer_id, o.number FROM sales.orders o
            WHERE o.id = ${body.orderId}::uuid AND o.status <> 'DRAFT' AND o.customer_id IN (${ownCustomers(me)})`.execute(tx.db)
        ).rows[0];
        if (!o) throw notFound('order');
        const open = await sql`
          SELECT 1 FROM crm.complaints WHERE order_id = ${body.orderId}::uuid AND status IN ('OPEN','IN_PROGRESS')`.execute(tx.db);
        if (open.rows.length) {
          throw new AppError('CONFLICT', 'Une réclamation est déjà en cours pour cette commande', { reason: 'COMPLAINT_ALREADY_OPEN' });
        }
        customerId = o.customer_id;
        orderNumber = o.number;
      } else {
        // Sans commande : la fiche du particulier en priorité.
        const c = (
          await sql<{ id: string }>`
            SELECT c.id FROM sales.customer_users cu JOIN sales.customers c ON c.id = cu.customer_id
            WHERE cu.user_id = ${me}::uuid AND c.status <> 'ARCHIVED'
            ORDER BY (c.type = 'INDIVIDUAL') DESC, c.created_at LIMIT 1`.execute(tx.db)
        ).rows[0];
        if (!c) throw notFound('customer');
        customerId = c.id;
      }

      const openCount = (
        await sql<{ n: number }>`
          SELECT count(*)::int AS n FROM crm.complaints
          WHERE created_by = ${me}::uuid AND status IN ('OPEN','IN_PROGRESS')`.execute(tx.db)
      ).rows[0]!.n;
      if (openCount >= MAX_OPEN) {
        throw new AppError('BUSINESS_RULE_VIOLATED', 'Trois réclamations sont déjà en cours : l’équipe vous recontacte', { reason: 'TOO_MANY_OPEN_COMPLAINTS' });
      }

      const subject = `[${REASON_LABEL[body.reason]}] ${body.message}`;
      const id = (
        await sql<{ id: string }>`
          INSERT INTO crm.complaints (company_id, customer_id, order_id, subject)
          VALUES (${ctx.companyId}::uuid, ${customerId}::uuid, ${body.orderId ?? null}::uuid, ${subject}) RETURNING id`.execute(tx.db)
      ).rows[0]!.id;
      await trace(tx, id, 'OPEN');

      const customer = (await sql<{ name: string }>`SELECT display_name AS name FROM sales.customers WHERE id = ${customerId}::uuid`.execute(tx.db)).rows[0]!.name;
      await this.notifications.notify(tx, {
        userIds: await crmManagers(tx.db, ctx),
        code: 'crm.complaint.new',
        data: { customer, subject: subject.slice(0, 120), order: orderNumber ? ` (${orderNumber})` : '' },
        link: `/crm/reclamations/${id}`,
      });

      const row = (await sql<Row>`SELECT ${columns} ${from} WHERE c.id = ${id}::uuid`.execute(tx.db)).rows[0]!;
      return (await withHistory(tx.db, [row]))[0]!;
    });
  }
}

/**
 * Prévient le client quand l'équipe change l'état d'une réclamation qu'il a envoyée
 * depuis l'application (prise en charge, résolue, non retenue). Sans effet pour une
 * réclamation saisie par l'équipe.
 */
export async function notifyComplaintClient(tx: Pick<TxContext, 'db'>, notifications: NotificationApi, id: string, status: Status): Promise<void> {
  const code = status === 'IN_PROGRESS' ? 'crm.complaint.in_progress' : status === 'RESOLVED' ? 'crm.complaint.resolved' : status === 'REJECTED' ? 'crm.complaint.rejected' : null;
  if (!code) return;
  const c = (
    await sql<{ created_by: string | null; order_number: string | null }>`
      SELECT c.created_by, o.number AS order_number
      FROM crm.complaints c LEFT JOIN sales.orders o ON o.id = c.order_id
      WHERE c.id = ${id}::uuid
        AND EXISTS (SELECT 1 FROM sales.customer_users cu WHERE cu.customer_id = c.customer_id AND cu.user_id = c.created_by)`.execute(tx.db)
  ).rows[0];
  if (!c?.created_by) return;
  await notifications.notify(tx, {
    userIds: [c.created_by],
    code,
    data: { order: c.order_number ? ` ${c.order_number}` : '' },
    link: '/client/reclamations',
    channels: ['PUSH'],
  });
}

const ownCustomers = (userId: string) => sql`
  SELECT cu.customer_id FROM sales.customer_users cu JOIN sales.customers sc ON sc.id = cu.customer_id
  WHERE cu.user_id = ${userId}::uuid AND sc.status <> 'ARCHIVED'`;

async function crmManagers(db: Db, ctx: RequestContext): Promise<string[]> {
  const rows = await sql<{ id: string }>`
    SELECT DISTINCT u.id
    FROM core.users u JOIN core.user_role_assignments a ON a.user_id = u.id AND a.company_id = ${ctx.companyId}::uuid
    JOIN core.role_permissions rp ON rp.role_id = a.role_id JOIN core.permissions p ON p.id = rp.permission_id AND p.code = 'crm.manage'
    WHERE u.status = 'ACTIVE'`.execute(db);
  return rows.rows.map((r) => r.id);
}

async function trace(tx: TxContext, id: string, event: Status) {
  await sql`
    INSERT INTO audit.audit_logs (occurred_at, company_id, user_id, action, entity_type, entity_id, new_values, reason, request_id)
    VALUES (now(), ${tx.ctx.companyId}::uuid, ${requireUserId(tx.ctx)}::uuid, 'CUSTOM', 'crm.complaints', ${id}::uuid, ${JSON.stringify({ event })}::jsonb, NULL, ${tx.ctx.requestId}::uuid)`.execute(tx.db);
}

const from = sql`FROM crm.complaints c LEFT JOIN sales.orders o ON o.id = c.order_id`;
const columns = sql`c.id, c.order_id, o.number AS order_number, c.subject, c.status, c.created_at, c.resolved_at`;
interface Row {
  id: string; order_id: string | null; order_number: string | null; subject: string; status: Status; created_at: Date; resolved_at: Date | null;
}

/** Historique visible du client : les changements d'état seulement (ni affectations, ni motifs internes). */
async function withHistory(db: Db, rows: Row[]): Promise<Crm.ClientComplaint[]> {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const events = await sql<{ id: string; at: Date; event: string }>`
    SELECT l.entity_id AS id, l.occurred_at AS at, l.new_values->>'event' AS event
    FROM audit.audit_logs l
    WHERE l.entity_type = 'crm.complaints' AND l.entity_id = ANY(${ids}::uuid[])
    ORDER BY l.occurred_at, l.id`.execute(db);
  return rows.map((r) => {
    const m = /^\[([^\]]+)\] ([\s\S]*)$/.exec(r.subject);
    const reason = (m && LABEL_REASON.get(m[1]!)) || 'OTHER';
    const history = events.rows
      .filter((e) => e.id === r.id && (STATUSES as readonly string[]).includes(e.event))
      .map((e) => ({ at: new Date(e.at).toISOString(), status: e.event as Status }));
    if (!history.length) history.push({ at: new Date(r.created_at).toISOString(), status: 'OPEN' });
    return {
      id: r.id,
      orderId: r.order_id,
      orderNumber: r.order_number,
      reason,
      message: m && LABEL_REASON.has(m[1]!) ? m[2]! : r.subject,
      status: r.status,
      createdAt: new Date(r.created_at).toISOString(),
      resolvedAt: r.resolved_at ? new Date(r.resolved_at).toISOString() : null,
      history,
    };
  });
}
