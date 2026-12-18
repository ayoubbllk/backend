import { Injectable } from '@nestjs/common';
import type { Reporting } from '@erp/contracts';
import { AppError, businessDate, Decimal, Money, type RequestContext, requireUserId } from '@erp/kernel';
import { type RawBuilder, sql } from 'kysely';
import { type TxContext, UnitOfWork } from '../../platform';

type Db = Pick<TxContext, 'db'>['db'];
type Tone = 'action' | 'warning' | 'danger';

interface TaskDef {
  key: string;
  permissions: readonly string[];
  label: string;
  link: string;
  tone: Tone;
  hr?: boolean;
  /** `scope(colonne)` : agences où la permission de la tâche s'exerce (tables sans RLS d'agence). */
  count: (me: string, scope: (column: RawBuilder<unknown>) => RawBuilder<unknown>) => RawBuilder<{ n: number }>;
}

/**
 * Travail en attente, par droit : chaque compteur n'est calculé que si l'utilisateur a la
 * permission qui permet d'agir. La RLS limite déjà les lignes à son périmètre d'agences.
 */
/** Agence de rattachement du salarié (alias e) : affectation en cours, sinon la plus récente. */
const EMPLOYEE_BRANCH = sql`(SELECT a.branch_id FROM hr.employee_assignments a WHERE a.employee_id = e.id ORDER BY (a.validity @> current_date) DESC, lower(a.validity) DESC LIMIT 1)`;

const TASKS: readonly TaskDef[] = [
  { key: 'expenses', permissions: ['expenses.approve'], label: 'Dépenses à approuver', link: '/depenses', tone: 'action', count: () => sql`SELECT count(*)::int AS n FROM finance.expenses WHERE status = 'SUBMITTED'` },
  { key: 'purchase-orders', permissions: ['purchasing.approve'], label: 'Bons de commande à approuver', link: '/achats/commandes', tone: 'action', count: () => sql`SELECT count(*)::int AS n FROM purchasing.purchase_orders WHERE status = 'SUBMITTED'` },
  {
    key: 'supplier-payments',
    permissions: ['payments.approve'],
    label: 'Paiements fournisseurs à approuver',
    link: '/achats/paiements',
    tone: 'action',
    count: () => sql`SELECT count(*)::int AS n FROM finance.payments WHERE direction = 'OUT' AND party_type = 'SUPPLIER' AND status = 'PENDING'`,
  },
  { key: 'adjustments', permissions: ['stock.approve_adjustment'], label: 'Ajustements de stock à valider', link: '/stock', tone: 'action', count: () => sql`SELECT count(*)::int AS n FROM inventory.stock_adjustments WHERE status = 'SUBMITTED'` },
  { key: 'overrides', permissions: ['prices.approve_override'], label: 'Dérogations de prix à décider', link: '/prix/derogations', tone: 'action', count: () => sql`SELECT count(*)::int AS n FROM catalog.price_override_requests r JOIN sales.order_lines l ON l.id = r.order_line_id JOIN sales.orders o ON o.id = l.order_id WHERE r.status = 'PENDING'` },
  { key: 'refunds', permissions: ['refunds.approve'], label: 'Remboursements à approuver', link: '/remboursements', tone: 'action', count: () => sql`SELECT count(*)::int AS n FROM sales.refunds WHERE status = 'REQUESTED'` },
  { key: 'pos-sessions', permissions: ['pos.approve_difference'], label: 'Clôtures de caisse à valider', link: '/caisses', tone: 'warning', count: () => sql`SELECT count(*)::int AS n FROM pos.pos_sessions s JOIN pos.pos_terminals t ON t.id = s.terminal_id JOIN core.stores st ON st.id = t.store_id WHERE s.status = 'CLOSED'` },
  { key: 'routes', permissions: ['routes.reconcile'], label: 'Tournées à rapprocher', link: '/tournees', tone: 'warning', count: () => sql`SELECT count(*)::int AS n FROM distribution.routes WHERE status = 'SUBMITTED'` },
  {
    key: 'online-orders',
    permissions: ['ecommerce.manage'],
    label: 'Commandes en ligne à confirmer',
    link: '/boutique',
    tone: 'danger',
    count: () => sql`SELECT count(*)::int AS n FROM sales.orders WHERE sales_channel IN ('WEB', 'MOBILE') AND status = 'PENDING'`,
  },
  {
    key: 'shipments',
    permissions: ['shipments.manage'],
    label: 'Commandes en ligne à expédier',
    link: '/boutique',
    tone: 'action',
    count: () =>
      sql`SELECT count(*)::int AS n FROM sales.orders o WHERE o.sales_channel IN ('WEB', 'MOBILE') AND o.status IN ('CONFIRMED', 'PREPARING', 'READY')
            AND NOT EXISTS (SELECT 1 FROM ecommerce.shipments s WHERE s.order_id = o.id AND s.status NOT IN ('FAILED', 'RETURNED'))`,
  },
  {
    key: 'artisans',
    permissions: ['artisans.verify'],
    label: 'Artisans à vérifier',
    link: '/artisans',
    tone: 'action',
    count: () => sql`SELECT count(*)::int AS n FROM artisan.artisan_profiles p JOIN sales.customers c ON c.id = p.customer_id WHERE p.status = 'PENDING'`,
  },
  {
    key: 'complaints',
    permissions: ['crm.manage'],
    label: 'Réclamations à traiter (les miennes ou sans responsable)',
    link: '/crm/reclamations',
    tone: 'danger',
    count: (me) => sql`SELECT count(*)::int AS n FROM crm.complaints WHERE status IN ('OPEN', 'IN_PROGRESS') AND (assigned_to = ${me}::uuid OR assigned_to IS NULL)`,
  },
  { key: 'leads', permissions: ['crm.manage'], label: 'Prospects à suivre', link: '/crm', tone: 'action', count: (me) => sql`SELECT count(*)::int AS n FROM crm.leads WHERE owner_user_id = ${me}::uuid AND status IN ('NEW', 'CONTACTED', 'QUALIFIED')` },
  { key: 'leaves', permissions: ['leave.approve'], label: 'Congés à approuver', link: '/rh/conges', tone: 'action', hr: true, count: (_, scope) => sql`SELECT count(*)::int AS n FROM hr.leave_requests x JOIN hr.employees e ON e.id = x.employee_id WHERE x.status = 'SUBMITTED' ${scope(EMPLOYEE_BRANCH)}` },
  { key: 'overtime', permissions: ['hr.manage'], label: 'Heures supplémentaires à valider', link: '/rh/presences', tone: 'action', hr: true, count: (_, scope) => sql`SELECT count(*)::int AS n FROM hr.overtime_records x JOIN hr.employees e ON e.id = x.employee_id WHERE x.approved_by IS NULL ${scope(EMPLOYEE_BRANCH)}` },
  { key: 'advances-approve', permissions: ['payroll.approve'], label: 'Avances à approuver', link: '/rh/avances', tone: 'action', hr: true, count: (_, scope) => sql`SELECT count(*)::int AS n FROM hr.employee_advances x JOIN hr.employees e ON e.id = x.employee_id WHERE x.status = 'REQUESTED' ${scope(EMPLOYEE_BRANCH)}` },
  { key: 'payroll-review', permissions: ['payroll.approve'], label: 'Lots de paie à approuver', link: '/paie', tone: 'warning', hr: true, count: (_, scope) => sql`SELECT count(*)::int AS n FROM hr.payroll_runs r JOIN hr.payroll_periods p ON p.id = r.period_id WHERE r.status = 'UNDER_REVIEW' ${scope(sql`r.branch_id`)}` },
  { key: 'advances-pay', permissions: ['payroll.pay'], label: 'Avances à verser', link: '/rh/avances', tone: 'action', hr: true, count: (_, scope) => sql`SELECT count(*)::int AS n FROM hr.employee_advances x JOIN hr.employees e ON e.id = x.employee_id WHERE x.status = 'APPROVED' ${scope(EMPLOYEE_BRANCH)}` },
  { key: 'payroll-pay', permissions: ['payroll.pay'], label: 'Salaires à verser', link: '/paie', tone: 'warning', hr: true, count: (_, scope) => sql`SELECT count(*)::int AS n FROM hr.payroll_runs r JOIN hr.payroll_periods p ON p.id = r.period_id WHERE r.status = 'CLOSED' ${scope(sql`r.branch_id`)}` },
];

/** Tableau de bord par profil : indicateurs et travail en attente selon les droits de l'utilisateur. */
@Injectable()
export class Home {
  constructor(private readonly uow: UnitOfWork) {}

  async get(ctx: RequestContext): Promise<Reporting.Home> {
    const me = requireUserId(ctx);
    const has = (p: string) => {
      const b = ctx.grants.branchesFor(p);
      return b === '*' || b.length > 0;
    };
    const allowed = TASKS.filter((t) => t.permissions.some(has));
    const main = await this.uow.read(
      ctx,
      async (db) => {
        const label = (await sql<{ label: string | null }>`SELECT coalesce(email::text, phone) AS label FROM core.users WHERE id = ${me}::uuid`.execute(db)).rows[0]?.label ?? '';
        const tasks = await counts(db, ctx, allowed.filter((t) => !t.hr), me);
        const kpis: Reporting.Home['kpis'] = [];
        let salesTrend: Reporting.Home['salesTrend'] = null;
        const today = businessDate(new Date());
        if (has('sales.read')) {
          const s = (
            await sql<{ revenue: string; orders: number }>`
              SELECT coalesce(sum(grand_total), 0)::text AS revenue, count(*)::int AS orders FROM sales.orders
              WHERE status NOT IN ('DRAFT', 'CANCELLED') AND (created_at AT TIME ZONE 'Africa/Algiers')::date = ${today}::date`.execute(db)
          ).rows[0]!;
          kpis.push({ key: 'sales-today', label: 'Ventes du jour (TTC)', value: Money.of(s.revenue).toString(), unit: 'DA', hint: `${s.orders} commande(s)`, link: '/' });
          const trend = await sql<{ day: string; revenue: string }>`
            SELECT d::date::text AS day, coalesce((SELECT sum(o.grand_total) FROM sales.orders o
              WHERE o.status NOT IN ('DRAFT', 'CANCELLED') AND (o.created_at AT TIME ZONE 'Africa/Algiers')::date = d::date), 0)::text AS revenue
            FROM generate_series(${today}::date - 13, ${today}::date, interval '1 day') d ORDER BY 1`.execute(db);
          salesTrend = trend.rows.map((t) => ({ day: t.day, revenue: Money.of(t.revenue).toString() }));
        }
        if (has('finance.read')) {
          const c = (await sql<{ total: string }>`SELECT coalesce(sum(balance), 0)::text AS total FROM finance.cash_account_balances`.execute(db)).rows[0]!;
          kpis.push({ key: 'cash', label: 'Trésorerie (coffres, caisses, banques)', value: Money.of(c.total).toString(), unit: 'DA', hint: null, link: '/tresorerie' });
        }
        if (has('stock.read')) {
          const v = (
            await sql<{ value: string; low: number }>`
              SELECT coalesce(sum(round(b.on_hand * b.avg_cost, 2)), 0)::text AS value,
                     (SELECT count(*)::int FROM inventory.stock_balances x JOIN inventory.stock_locations xl ON xl.id = x.location_id AND xl.type IN ('WAREHOUSE', 'STORE')
                       WHERE x.on_hand - x.reserved <= 0 AND x.on_hand > 0) AS low
              FROM inventory.stock_balances b JOIN inventory.stock_locations l ON l.id = b.location_id AND l.type IN ('WAREHOUSE', 'STORE', 'VEHICLE')`.execute(db)
          ).rows[0]!;
          kpis.push({ key: 'stock', label: 'Valeur du stock (CMUP)', value: Money.of(v.value).toString(), unit: 'DA', hint: v.low ? `${v.low} article(s) entièrement réservé(s)` : null, link: '/stock' });
        }
        if (has('reports.read')) {
          const m = (
            await sql<{ revenue: string; cost: string }>`
              SELECT coalesce(sum(revenue), 0)::text AS revenue, coalesce(sum(cost), 0)::text AS cost FROM reporting.daily_sales_summary
              WHERE company_id = ${ctx.companyId}::uuid AND day >= date_trunc('month', ${today}::date)`.execute(db)
          ).rows[0]!;
          const revenue = new Decimal(m.revenue);
          kpis.push({
            key: 'margin-month',
            label: 'Marge du mois (HT)',
            value: revenue.minus(m.cost).toFixed(2),
            unit: 'DA',
            hint: revenue.isZero() ? null : `${revenue.minus(m.cost).div(revenue).times(100).toFixed(1).replace(".", ",")} % du CA HT`,
            link: '/rapports',
          });
        }
        return { label, tasks, kpis, salesTrend };
      },
      { pool: 'read' },
    );
    const hrTasks = allowed.filter((t) => t.hr);
    let hr: Reporting.Home['tasks'] = [];
    let headcount: Reporting.Home['kpis'] = [];
    if (hrTasks.length || has('hr.read')) {
      try {
        const res = await this.uow.read(
          ctx,
          async (db) => ({
            tasks: await counts(db, ctx, hrTasks, me),
            headcount: has('hr.read') ? (await sql<{ n: number }>`SELECT count(*)::int AS n FROM hr.employees WHERE status <> 'EXITED'`.execute(db)).rows[0]!.n : null,
          }),
          { pool: 'hr' },
        );
        hr = res.tasks;
        if (res.headcount !== null) headcount = [{ key: 'headcount', label: 'Effectif', value: String(res.headcount), unit: 'count', hint: null, link: '/rh' }];
      } catch (error) {
        // Sans pool RH (DATABASE_URL_HR absente), le tableau de bord reste utilisable.
        if (!(error instanceof AppError && error.code === 'CONFIG_MISSING')) throw error;
      }
    }
    return {
      greeting: main.label,
      kpis: [...main.kpis, ...headcount],
      tasks: [...main.tasks, ...hr].sort((a, b) => b.count - a.count),
      salesTrend: main.salesTrend,
    };
  }
}

async function counts(db: Db, ctx: RequestContext, defs: readonly TaskDef[], me: string): Promise<Reporting.Home['tasks']> {
  const out: Reporting.Home['tasks'] = [];
  for (const t of defs) {
    const sets = t.permissions.map((p) => ctx.grants.branchesFor(p));
    const branches = [...new Set(sets.flatMap((b) => (b === '*' ? [] : b)))];
    const scope = (column: RawBuilder<unknown>) => (sets.includes('*') ? sql`` : sql`AND ${column} = ANY(${branches}::uuid[])`);
    const n = (await t.count(me, scope).execute(db)).rows[0]?.n ?? 0;
    if (n > 0) out.push({ key: t.key, label: t.label, count: n, link: t.link, tone: t.tone });
  }
  return out;
}
