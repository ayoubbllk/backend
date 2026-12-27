import { Injectable } from '@nestjs/common';
import type { Crm } from '@erp/contracts';
import { AppError, type RequestContext, requireUserId } from '@erp/kernel';
import { sql } from 'kysely';
import { NotificationApi } from '../../notification';
import { decodeCursor, encodeCursor, likePattern, notFound, type TxContext, UnitOfWork } from '../../platform';
import { SalesApi } from '../../sales';
import { notifyComplaintClient } from './client-complaints';

type Db = Pick<TxContext, 'db'>['db'];
type ComplaintStatus = Crm.Complaint['status'];

/** Circuit d'une réclamation (la base ne le porte pas : contrôlé ici, tracé au journal d'audit). */
const COMPLAINT_FLOW: Record<ComplaintStatus, ComplaintStatus[]> = {
  OPEN: ['IN_PROGRESS', 'REJECTED'],
  IN_PROGRESS: ['RESOLVED', 'REJECTED'],
  RESOLVED: ['CLOSED', 'IN_PROGRESS'],
  CLOSED: [],
  REJECTED: [],
};

const userLabel = (col: string) => sql<string | null>`(SELECT coalesce(u.email::text, u.phone) FROM core.users u WHERE u.id = ${sql.ref(col)})`;

/**
 * Relation client : prospects (affectation, qualification, conversion en fiche client),
 * interactions, réclamations (affectation notifiée, circuit motivé), consentements par
 * canal historisés. Les tables CRM portent la société : la RLS les cloisonne.
 */
@Injectable()
export class CrmService {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly sales: SalesApi,
    private readonly notifications: NotificationApi,
  ) {}

  summary(ctx: RequestContext) {
    const me = requireUserId(ctx);
    return this.uow.read(ctx, async (db) => {
      const r = (
        await sql<{ new_leads: number; my_leads: number; open: number; mine: number; overdue: number; converted: number }>`
          SELECT
            (SELECT count(*)::int FROM crm.leads WHERE status = 'NEW') AS new_leads,
            (SELECT count(*)::int FROM crm.leads WHERE owner_user_id = ${me}::uuid AND status IN ('NEW','CONTACTED','QUALIFIED')) AS my_leads,
            (SELECT count(*)::int FROM crm.complaints WHERE status IN ('OPEN','IN_PROGRESS')) AS open,
            (SELECT count(*)::int FROM crm.complaints WHERE assigned_to = ${me}::uuid AND status IN ('OPEN','IN_PROGRESS')) AS mine,
            (SELECT count(*)::int FROM crm.complaints WHERE status IN ('OPEN','IN_PROGRESS') AND created_at < now() - interval '72 hours') AS overdue,
            (SELECT count(*)::int FROM crm.leads WHERE status = 'CONVERTED' AND updated_at >= date_trunc('month', now())) AS converted`.execute(db)
      ).rows[0]!;
      return { newLeads: r.new_leads, myLeads: r.my_leads, openComplaints: r.open, myComplaints: r.mine, overdueComplaints: r.overdue, convertedThisMonth: r.converted };
    });
  }

  /** Comptes pouvant recevoir un prospect ou une réclamation (droit crm.manage dans la société). */
  assignees(ctx: RequestContext): Promise<Crm.CrmUser[]> {
    return this.uow.read(ctx, (db) => assignable(db, ctx));
  }

  // ------------------------------------------------------------ prospects

  leads(ctx: RequestContext, query: { status?: Crm.Lead['status']; mine?: boolean; q?: string; cursor?: string; limit: number }): Promise<{ items: Crm.Lead[]; nextCursor: string | null }> {
    const me = requireUserId(ctx);
    return this.uow.read(ctx, async (db) => {
      const after = decodeCursor(query.cursor, 2);
      const q = query.q ? likePattern(query.q) : null;
      const rows = await sql<LeadRow & { k: string }>`
        SELECT ${leadColumns}, l.created_at::text AS k FROM crm.leads l
        WHERE true
          ${query.status ? sql`AND l.status = ${query.status}` : sql``}
          ${query.mine ? sql`AND l.owner_user_id = ${me}::uuid` : sql``}
          ${q ? sql`AND (l.name ILIKE ${q} OR coalesce(l.phone, '') ILIKE ${q})` : sql``}
          ${after ? sql`AND (l.created_at, l.id) < (${after[0]}::timestamptz, ${after[1]}::uuid)` : sql``}
        ORDER BY l.created_at DESC, l.id DESC LIMIT ${query.limit + 1}`.execute(db);
      const page = rows.rows.slice(0, query.limit);
      const last = page[page.length - 1];
      return { items: page.map(toLead), nextCursor: rows.rows.length > query.limit && last ? encodeCursor([last.k, last.id]) : null };
    });
  }

  lead(ctx: RequestContext, id: string): Promise<Crm.Lead> {
    return this.uow.read(ctx, (db) => this.loadLead(db, id));
  }

  createLead(ctx: RequestContext, body: { name: string; phone?: string; source: Crm.Lead['source']; ownerUserId?: string; note?: string }): Promise<Crm.Lead> {
    const me = requireUserId(ctx);
    return this.uow.run(ctx, { reason: `Prospect ${body.name}` }, async (tx) => {
      if (body.ownerUserId) await assertAssignable(tx.db, ctx, body.ownerUserId);
      if (body.phone) {
        const dup = await sql<{ name: string }>`SELECT name FROM crm.leads WHERE phone = ${body.phone} AND status IN ('NEW','CONTACTED','QUALIFIED')`.execute(tx.db);
        if (dup.rows.length) throw new AppError('CONFLICT', `Prospect déjà suivi pour ce téléphone : ${dup.rows[0]!.name}`);
      }
      const r = await sql<{ id: string }>`
        INSERT INTO crm.leads (company_id, name, phone, source, owner_user_id)
        VALUES (${ctx.companyId}::uuid, ${body.name}, ${body.phone ?? null}, ${body.source}, ${body.ownerUserId ?? null}::uuid) RETURNING id`.execute(tx.db);
      const id = r.rows[0]!.id;
      if (body.note) {
        await sql`INSERT INTO crm.interactions (company_id, lead_id, channel, type, notes, user_id) VALUES (${ctx.companyId}::uuid, ${id}::uuid, 'OTHER', 'NOTE', ${body.note}, ${me}::uuid)`.execute(tx.db);
      }
      if (body.ownerUserId && body.ownerUserId !== me) await this.notifyLead(tx, body.ownerUserId, id, body.name);
      return this.loadLead(tx.db, id);
    });
  }

  updateLead(ctx: RequestContext, id: string, body: { name?: string; phone?: string | null; status?: 'NEW' | 'CONTACTED' | 'QUALIFIED' | 'LOST'; ownerUserId?: string | null; reason?: string }): Promise<Crm.Lead> {
    const me = requireUserId(ctx);
    if (body.status === 'LOST' && !body.reason) throw new AppError('VALIDATION_FAILED', 'Motif obligatoire pour un prospect perdu', { field: 'reason' });
    return this.uow.run(ctx, { reason: body.reason ?? 'Mise à jour du prospect' }, async (tx) => {
      const l = (await sql<{ status: Crm.Lead['status']; owner_user_id: string | null; name: string }>`SELECT status, owner_user_id, name FROM crm.leads WHERE id = ${id}::uuid FOR UPDATE`.execute(tx.db)).rows[0];
      if (!l) throw notFound('lead');
      if (l.status === 'CONVERTED') throw new AppError('INVALID_TRANSITION', 'Prospect converti : suivre la fiche client', { status: l.status });
      if (body.ownerUserId) await assertAssignable(tx.db, ctx, body.ownerUserId);
      await sql`
        UPDATE crm.leads SET
          name = coalesce(${body.name ?? null}, name),
          status = coalesce(${body.status ?? null}, status)
          ${body.phone !== undefined ? sql`, phone = ${body.phone}` : sql``}
          ${body.ownerUserId !== undefined ? sql`, owner_user_id = ${body.ownerUserId}::uuid` : sql``}
        WHERE id = ${id}::uuid`.execute(tx.db);
      if (body.status === 'LOST') {
        await sql`INSERT INTO crm.interactions (company_id, lead_id, channel, type, notes, user_id) VALUES (${ctx.companyId}::uuid, ${id}::uuid, 'OTHER', 'NOTE', ${`Prospect perdu : ${body.reason!}`}, ${me}::uuid)`.execute(tx.db);
      }
      if (body.ownerUserId && body.ownerUserId !== l.owner_user_id && body.ownerUserId !== me) await this.notifyLead(tx, body.ownerUserId, id, body.name ?? l.name);
      return this.loadLead(tx.db, id);
    });
  }

  /** Conversion : fiche client existante (même téléphone) ou nouvelle fiche ; le prospect pointe vers elle. */
  convert(ctx: RequestContext, id: string, type: 'INDIVIDUAL' | 'BUSINESS'): Promise<Crm.Lead> {
    return this.uow.run(ctx, { reason: 'Prospect converti en client' }, async (tx) => {
      const l = (await sql<{ status: Crm.Lead['status']; name: string; phone: string | null }>`SELECT status, name, phone FROM crm.leads WHERE id = ${id}::uuid FOR UPDATE`.execute(tx.db)).rows[0];
      if (!l) throw notFound('lead');
      if (l.status === 'CONVERTED' || l.status === 'LOST') throw new AppError('INVALID_TRANSITION', undefined, { status: l.status });
      const customer = await this.sales.findOrCreateCustomer(tx, { type, displayName: l.name, phone: l.phone });
      await sql`UPDATE crm.leads SET status = 'CONVERTED', converted_customer_id = ${customer.id}::uuid WHERE id = ${id}::uuid`.execute(tx.db);
      return this.loadLead(tx.db, id);
    });
  }

  // ------------------------------------------------------------ interactions

  interactions(ctx: RequestContext, query: { customerId?: string; leadId?: string; cursor?: string; limit: number }): Promise<{ items: Crm.Interaction[]; nextCursor: string | null }> {
    return this.uow.read(ctx, async (db) => {
      const after = decodeCursor(query.cursor, 2);
      const rows = await sql<InteractionRow & { k: string }>`
        SELECT ${interactionColumns}, i.occurred_at::text AS k ${interactionFrom}
        WHERE true
          ${query.customerId ? sql`AND (i.customer_id = ${query.customerId}::uuid OR i.lead_id IN (SELECT id FROM crm.leads WHERE converted_customer_id = ${query.customerId}::uuid))` : sql``}
          ${query.leadId ? sql`AND i.lead_id = ${query.leadId}::uuid` : sql``}
          ${after ? sql`AND (i.occurred_at, i.id) < (${after[0]}::timestamptz, ${after[1]}::uuid)` : sql``}
        ORDER BY i.occurred_at DESC, i.id DESC LIMIT ${query.limit + 1}`.execute(db);
      const page = rows.rows.slice(0, query.limit);
      const last = page[page.length - 1];
      return { items: page.map(toInteraction), nextCursor: rows.rows.length > query.limit && last ? encodeCursor([last.k, last.id]) : null };
    });
  }

  addInteraction(ctx: RequestContext, body: { customerId?: string; leadId?: string; channel: Crm.Interaction['channel']; type: Crm.Interaction['type']; notes: string; occurredAt?: string }): Promise<Crm.Interaction> {
    const me = requireUserId(ctx);
    if (body.occurredAt && Date.parse(body.occurredAt) > Date.now() + 60_000) throw new AppError('BUSINESS_RULE_VIOLATED', 'Interaction future : utiliser une relance planifiée');
    return this.uow.run(ctx, { reason: 'Interaction enregistrée' }, async (tx) => {
      if (body.customerId) await this.sales.customerForSale(tx, body.customerId);
      if (body.leadId) {
        const lead = (await sql<{ status: string }>`SELECT status FROM crm.leads WHERE id = ${body.leadId}::uuid`.execute(tx.db)).rows[0];
        if (!lead) throw new AppError('INVALID_REFERENCE', undefined, { field: 'leadId' });
      }
      const r = await sql<{ id: string }>`
        INSERT INTO crm.interactions (company_id, customer_id, lead_id, channel, type, notes, user_id, occurred_at)
        VALUES (${ctx.companyId}::uuid, ${body.customerId ?? null}::uuid, ${body.leadId ?? null}::uuid, ${body.channel}, ${body.type}, ${body.notes}, ${me}::uuid, coalesce(${body.occurredAt ?? null}::timestamptz, now()))
        RETURNING id`.execute(tx.db);
      // Un premier échange avec un nouveau prospect le fait passer à « contacté ».
      if (body.leadId && body.type !== 'NOTE') await sql`UPDATE crm.leads SET status = 'CONTACTED' WHERE id = ${body.leadId}::uuid AND status = 'NEW'`.execute(tx.db);
      return toInteraction((await sql<InteractionRow>`SELECT ${interactionColumns} ${interactionFrom} WHERE i.id = ${r.rows[0]!.id}::uuid`.execute(tx.db)).rows[0]!);
    });
  }

  // ------------------------------------------------------------ réclamations

  complaints(ctx: RequestContext, query: { status?: ComplaintStatus; mine?: boolean; customerId?: string; cursor?: string; limit: number }): Promise<{ items: Crm.Complaint[]; nextCursor: string | null }> {
    const me = requireUserId(ctx);
    return this.uow.read(ctx, async (db) => {
      const after = decodeCursor(query.cursor, 2);
      const rows = await sql<ComplaintRow & { k: string }>`
        SELECT ${complaintColumns}, c.created_at::text AS k ${complaintFrom}
        WHERE true
          ${query.status ? sql`AND c.status = ${query.status}` : sql``}
          ${query.mine ? sql`AND c.assigned_to = ${me}::uuid` : sql``}
          ${query.customerId ? sql`AND c.customer_id = ${query.customerId}::uuid` : sql``}
          ${after ? sql`AND (c.created_at, c.id) < (${after[0]}::timestamptz, ${after[1]}::uuid)` : sql``}
        ORDER BY c.created_at DESC, c.id DESC LIMIT ${query.limit + 1}`.execute(db);
      const page = rows.rows.slice(0, query.limit);
      const last = page[page.length - 1];
      return { items: page.map(toComplaint), nextCursor: rows.rows.length > query.limit && last ? encodeCursor([last.k, last.id]) : null };
    });
  }

  complaint(ctx: RequestContext, id: string): Promise<Crm.ComplaintDetail> {
    return this.uow.read(ctx, (db) => this.complaintDetail(db, id));
  }

  createComplaint(ctx: RequestContext, body: { customerId: string; orderId?: string; subject: string; assignedTo?: string }): Promise<Crm.ComplaintDetail> {
    const me = requireUserId(ctx);
    return this.uow.run(ctx, { reason: 'Réclamation enregistrée' }, async (tx) => {
      const customer = await this.sales.customerForSale(tx, body.customerId);
      if (body.orderId) {
        const o = await sql`SELECT 1 FROM sales.orders WHERE id = ${body.orderId}::uuid AND customer_id = ${body.customerId}::uuid`.execute(tx.db);
        if (!o.rows.length) throw new AppError('INVALID_REFERENCE', 'Commande d’un autre client', { field: 'orderId' });
      }
      if (body.assignedTo) await assertAssignable(tx.db, ctx, body.assignedTo);
      const r = await sql<{ id: string }>`
        INSERT INTO crm.complaints (company_id, customer_id, order_id, subject, assigned_to)
        VALUES (${ctx.companyId}::uuid, ${body.customerId}::uuid, ${body.orderId ?? null}::uuid, ${body.subject}, ${body.assignedTo ?? null}::uuid) RETURNING id`.execute(tx.db);
      const id = r.rows[0]!.id;
      await trace(tx, id, 'OPEN', null);
      if (body.assignedTo) {
        await trace(tx, id, 'ASSIGNED', null);
        if (body.assignedTo !== me) await this.notifyComplaint(tx, body.assignedTo, id, body.subject, customer.displayName);
      }
      return this.complaintDetail(tx.db, id);
    });
  }

  assignComplaint(ctx: RequestContext, id: string, userId: string): Promise<Crm.ComplaintDetail> {
    const me = requireUserId(ctx);
    return this.uow.run(ctx, { reason: 'Réclamation assignée' }, async (tx) => {
      const c = await lockComplaint(tx.db, id);
      if (c.status === 'CLOSED' || c.status === 'REJECTED') throw new AppError('INVALID_TRANSITION', undefined, { status: c.status });
      await assertAssignable(tx.db, ctx, userId);
      await sql`UPDATE crm.complaints SET assigned_to = ${userId}::uuid WHERE id = ${id}::uuid`.execute(tx.db);
      await trace(tx, id, 'ASSIGNED', null);
      if (userId !== me && userId !== c.assigned_to) await this.notifyComplaint(tx, userId, id, c.subject, c.customer_name);
      return this.complaintDetail(tx.db, id);
    });
  }

  /** Prise en charge, résolution, clôture, réouverture, rejet : motif obligatoire, tracé. */
  setComplaintStatus(ctx: RequestContext, id: string, status: Exclude<ComplaintStatus, 'OPEN'>, reason: string): Promise<Crm.ComplaintDetail> {
    const me = requireUserId(ctx);
    return this.uow.run(ctx, { reason }, async (tx) => {
      const c = await lockComplaint(tx.db, id);
      if (!COMPLAINT_FLOW[c.status].includes(status)) throw new AppError('INVALID_TRANSITION', undefined, { status: c.status, to: status });
      await sql`
        UPDATE crm.complaints SET status = ${status},
          resolved_at = CASE WHEN ${status} = 'RESOLVED' THEN now() WHEN ${status} = 'IN_PROGRESS' THEN NULL ELSE resolved_at END,
          assigned_to = CASE WHEN ${status} = 'IN_PROGRESS' THEN coalesce(assigned_to, ${me}::uuid) ELSE assigned_to END
        WHERE id = ${id}::uuid`.execute(tx.db);
      await trace(tx, id, status, reason);
      await notifyComplaintClient(tx, this.notifications, id, status);
      return this.complaintDetail(tx.db, id);
    });
  }

  // ------------------------------------------------------------ consentements et vue client

  consents(ctx: RequestContext, customerId: string): Promise<Crm.Consent[]> {
    return this.uow.read(ctx, async (db) => {
      const c = await sql`SELECT 1 FROM sales.customers WHERE id = ${customerId}::uuid`.execute(db);
      if (!c.rows.length) throw notFound('customer');
      return consentsOf(db, customerId);
    });
  }

  /** Accord (nouvelle ligne) ou retrait (revoked_at) : l'historique n'est jamais réécrit. */
  setConsent(ctx: RequestContext, customerId: string, body: { channel: Crm.Consent['channel']; granted: boolean; reason: string }): Promise<Crm.Consent[]> {
    const me = requireUserId(ctx);
    return this.uow.run(ctx, { reason: body.reason }, async (tx) => {
      await this.sales.customerForSale(tx, customerId);
      const active = (await sql<{ id: string }>`SELECT id FROM crm.consents WHERE customer_id = ${customerId}::uuid AND channel = ${body.channel} AND revoked_at IS NULL FOR UPDATE`.execute(tx.db)).rows[0];
      if (body.granted && active) throw new AppError('CONFLICT', 'Consentement déjà actif sur ce canal');
      if (!body.granted && !active) throw new AppError('CONFLICT', 'Aucun consentement actif à retirer sur ce canal');
      if (body.granted) await sql`INSERT INTO crm.consents (customer_id, channel) VALUES (${customerId}::uuid, ${body.channel})`.execute(tx.db);
      else await sql`UPDATE crm.consents SET revoked_at = now() WHERE id = ${active!.id}::uuid`.execute(tx.db);
      await sql`
        INSERT INTO crm.interactions (company_id, customer_id, channel, type, notes, user_id)
        VALUES (${ctx.companyId}::uuid, ${customerId}::uuid, 'OTHER', 'NOTE', ${`Consentement ${body.channel} ${body.granted ? 'accordé' : 'retiré'} : ${body.reason}`}, ${me}::uuid)`.execute(tx.db);
      return consentsOf(tx.db, customerId);
    });
  }

  relation(ctx: RequestContext, customerId: string): Promise<Crm.CustomerRelation> {
    return this.uow.read(ctx, async (db) => {
      const customer = (await sql<{ display_name: string }>`SELECT display_name FROM sales.customers WHERE id = ${customerId}::uuid`.execute(db)).rows[0];
      if (!customer) throw notFound('customer');
      const interactions = await sql<InteractionRow>`
        SELECT ${interactionColumns} ${interactionFrom}
        WHERE i.customer_id = ${customerId}::uuid OR i.lead_id IN (SELECT id FROM crm.leads WHERE converted_customer_id = ${customerId}::uuid)
        ORDER BY i.occurred_at DESC, i.id DESC LIMIT 30`.execute(db);
      const complaints = await sql<ComplaintRow>`SELECT ${complaintColumns} ${complaintFrom} WHERE c.customer_id = ${customerId}::uuid ORDER BY c.created_at DESC LIMIT 20`.execute(db);
      return {
        customerId,
        customerName: customer.display_name,
        interactions: interactions.rows.map(toInteraction),
        complaints: complaints.rows.map(toComplaint),
        consents: await consentsOf(db, customerId),
      };
    });
  }

  // ------------------------------------------------------------ interne

  private async notifyLead(tx: TxContext, userId: string, id: string, name: string) {
    await this.notifications.notify(tx, { userIds: [userId], code: 'crm.lead.assigned', data: { name }, link: `/crm/prospects/${id}` });
  }

  private async notifyComplaint(tx: TxContext, userId: string, id: string, subject: string, customer: string) {
    await this.notifications.notify(tx, { userIds: [userId], code: 'crm.complaint.assigned', data: { subject: subject.slice(0, 80), customer }, link: `/crm/reclamations/${id}` });
  }

  private async loadLead(db: Db, id: string): Promise<Crm.Lead> {
    const r = (await sql<LeadRow>`SELECT ${leadColumns} FROM crm.leads l WHERE l.id = ${id}::uuid`.execute(db)).rows[0];
    if (!r) throw notFound('lead');
    return toLead(r);
  }

  private async complaintDetail(db: Db, id: string): Promise<Crm.ComplaintDetail> {
    const c = (await sql<ComplaintRow>`SELECT ${complaintColumns} ${complaintFrom} WHERE c.id = ${id}::uuid`.execute(db)).rows[0];
    if (!c) throw notFound('complaint');
    const history = await sql<{ at: Date; user: string | null; event: string; reason: string | null }>`
      SELECT l.occurred_at AS at, ${userLabel('l.user_id')} AS user, l.new_values->>'event' AS event, l.reason
      FROM audit.audit_logs l WHERE l.entity_type = 'crm.complaints' AND l.entity_id = ${id}::uuid ORDER BY l.occurred_at, l.id`.execute(db);
    return { ...toComplaint(c), history: history.rows.map((h) => ({ at: new Date(h.at).toISOString(), user: h.user, event: h.event, reason: h.reason })) };
  }
}

async function trace(tx: TxContext, id: string, event: string, reason: string | null) {
  await sql`
    INSERT INTO audit.audit_logs (occurred_at, company_id, user_id, action, entity_type, entity_id, new_values, reason, request_id)
    VALUES (now(), ${tx.ctx.companyId}::uuid, ${requireUserId(tx.ctx)}::uuid, 'CUSTOM', 'crm.complaints', ${id}::uuid, ${JSON.stringify({ event })}::jsonb, ${reason}, ${tx.ctx.requestId}::uuid)`.execute(tx.db);
}

async function assignable(db: Db, ctx: RequestContext): Promise<Crm.CrmUser[]> {
  const rows = await sql<{ id: string; label: string }>`
    SELECT DISTINCT u.id, coalesce(u.email::text, u.phone) AS label
    FROM core.users u JOIN core.user_role_assignments a ON a.user_id = u.id AND a.company_id = ${ctx.companyId}::uuid
    JOIN core.role_permissions rp ON rp.role_id = a.role_id JOIN core.permissions p ON p.id = rp.permission_id AND p.code = 'crm.manage'
    WHERE u.status = 'ACTIVE' ORDER BY 2`.execute(db);
  return rows.rows;
}

async function assertAssignable(db: Db, ctx: RequestContext, userId: string) {
  if (!(await assignable(db, ctx)).some((u) => u.id === userId)) throw new AppError('BUSINESS_RULE_VIOLATED', 'Ce compte n’a pas le droit de suivre la relation client (crm.manage)');
}

async function lockComplaint(db: Db, id: string) {
  const c = (
    await sql<{ status: ComplaintStatus; assigned_to: string | null; subject: string; customer_name: string }>`
      SELECT c.status, c.assigned_to, c.subject, s.display_name AS customer_name
      FROM crm.complaints c JOIN sales.customers s ON s.id = c.customer_id WHERE c.id = ${id}::uuid FOR UPDATE OF c`.execute(db)
  ).rows[0];
  if (!c) throw notFound('complaint');
  return c;
}

async function consentsOf(db: Db, customerId: string): Promise<Crm.Consent[]> {
  const rows = await sql<{ channel: Crm.Consent['channel']; granted_at: Date; revoked_at: Date | null }>`
    SELECT channel, granted_at, revoked_at FROM crm.consents WHERE customer_id = ${customerId}::uuid ORDER BY granted_at DESC`.execute(db);
  return (['SMS', 'EMAIL', 'PUSH', 'WHATSAPP'] as const).map((channel) => {
    const history = rows.rows.filter((r) => r.channel === channel);
    const active = history.find((h) => h.revoked_at === null);
    return {
      channel,
      active: !!active,
      grantedAt: active ? new Date(active.granted_at).toISOString() : null,
      revokedAt: !active && history[0]?.revoked_at ? new Date(history[0].revoked_at).toISOString() : null,
      history: history.map((h) => ({ grantedAt: new Date(h.granted_at).toISOString(), revokedAt: h.revoked_at ? new Date(h.revoked_at).toISOString() : null })),
    };
  });
}

const leadColumns = sql`
  l.id, l.name, l.phone, l.source, l.status, l.owner_user_id, ${userLabel('l.owner_user_id')} AS owner_name, l.converted_customer_id,
  (SELECT s.display_name FROM sales.customers s WHERE s.id = l.converted_customer_id) AS customer_name,
  (SELECT max(i.occurred_at) FROM crm.interactions i WHERE i.lead_id = l.id) AS last_at, l.created_at`;
interface LeadRow {
  id: string; name: string; phone: string | null; source: Crm.Lead['source']; status: Crm.Lead['status']; owner_user_id: string | null; owner_name: string | null;
  converted_customer_id: string | null; customer_name: string | null; last_at: Date | null; created_at: Date;
}
const toLead = (r: LeadRow): Crm.Lead => ({
  id: r.id,
  name: r.name,
  phone: r.phone,
  source: r.source,
  status: r.status,
  ownerUserId: r.owner_user_id,
  ownerName: r.owner_name,
  convertedCustomerId: r.converted_customer_id,
  convertedCustomerName: r.customer_name,
  lastInteractionAt: r.last_at ? new Date(r.last_at).toISOString() : null,
  createdAt: new Date(r.created_at).toISOString(),
});

const interactionFrom = sql`FROM crm.interactions i LEFT JOIN sales.customers s ON s.id = i.customer_id LEFT JOIN crm.leads ld ON ld.id = i.lead_id`;
const interactionColumns = sql`i.id, i.customer_id, i.lead_id, coalesce(s.display_name, ld.name) AS target_name, i.channel, i.type, i.notes, ${userLabel('i.user_id')} AS user_name, i.occurred_at`;
interface InteractionRow {
  id: string; customer_id: string | null; lead_id: string | null; target_name: string; channel: Crm.Interaction['channel']; type: Crm.Interaction['type']; notes: string; user_name: string | null; occurred_at: Date;
}
const toInteraction = (r: InteractionRow): Crm.Interaction => ({
  id: r.id,
  customerId: r.customer_id,
  leadId: r.lead_id,
  targetName: r.target_name,
  channel: r.channel,
  type: r.type,
  notes: r.notes,
  userName: r.user_name,
  occurredAt: new Date(r.occurred_at).toISOString(),
});

const complaintFrom = sql`FROM crm.complaints c JOIN sales.customers s ON s.id = c.customer_id LEFT JOIN sales.orders o ON o.id = c.order_id`;
const complaintColumns = sql`
  c.id, c.customer_id, s.display_name AS customer_name, c.order_id, o.number AS order_number, c.subject, c.status, c.assigned_to, ${userLabel('c.assigned_to')} AS assigned_name,
  c.created_at, ${userLabel('c.created_by')} AS created_name, c.resolved_at, floor(extract(epoch FROM (coalesce(c.resolved_at, now()) - c.created_at)) / 3600)::int AS age`;
interface ComplaintRow {
  id: string; customer_id: string; customer_name: string; order_id: string | null; order_number: string | null; subject: string; status: ComplaintStatus;
  assigned_to: string | null; assigned_name: string | null; created_at: Date; created_name: string | null; resolved_at: Date | null; age: number;
}
const toComplaint = (r: ComplaintRow): Crm.Complaint => ({
  id: r.id,
  customerId: r.customer_id,
  customerName: r.customer_name,
  orderId: r.order_id,
  orderNumber: r.order_number,
  subject: r.subject,
  status: r.status,
  assignedTo: r.assigned_to,
  assignedName: r.assigned_name,
  createdAt: new Date(r.created_at).toISOString(),
  createdByName: r.created_name,
  resolvedAt: r.resolved_at ? new Date(r.resolved_at).toISOString() : null,
  ageHours: r.age,
});
