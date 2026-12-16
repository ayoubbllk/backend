import { Injectable } from '@nestjs/common';
import type { Finance } from '@erp/contracts';
import { AppError, Decimal, Money, type RequestContext, requireUserId } from '@erp/kernel';
import { sql } from 'kysely';
import { assertAllowedInBranch, decodeCursor, encodeCursor, likePattern, notFound, type TxContext, UnitOfWork } from '../../platform';

const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);

/**
 * Trésorerie (cadrage §5.6) : comptes (coffres, banques ; les tiroirs naissent avec les
 * postes de caisse, les portefeuilles avec les distributeurs), solde d'ouverture,
 * registre par compte avec la pièce d'origine, journal de tous les paiements.
 * Le registre est en insertion seule ; le solde est la projection tenue par la base.
 */
@Injectable()
export class Treasury {
  constructor(private readonly uow: UnitOfWork) {}

  accounts(ctx: RequestContext): Promise<Finance.CashAccount[]> {
    const branches = ctx.grants.branchesFor('finance.read');
    return this.uow.read(ctx, async (db) => {
      if (branches !== '*' && branches.length === 0) return [];
      const rows = await sql<AccountRow>`
        ${accountSelect()}
        WHERE true ${branches === '*' ? sql`` : sql`AND a.branch_id = ANY(${branches as string[]}::uuid[])`}
        ORDER BY a.status = 'CLOSED', b.name NULLS FIRST, a.type, a.name`.execute(db);
      return rows.rows.map(mapAccount);
    });
  }

  create(ctx: RequestContext, body: Finance.CreateCashAccountBody): Promise<Finance.CashAccount> {
    return this.uow.run(ctx, { reason: `Création du compte ${body.name}` }, async (tx) => {
      assertAllowedInBranch(ctx, 'payments.approve', body.branchId ?? null);
      if (body.type === 'SAFE' && body.branchId) {
        const safe = await tx.db.selectFrom('finance.cash_accounts').select('id').where('branch_id', '=', body.branchId).where('type', '=', 'SAFE').where('status', '=', 'ACTIVE').executeTakeFirst();
        if (safe) throw new AppError('CONFLICT', 'Un coffre actif existe déjà pour cette agence (il reçoit les espèces des caisses et des tournées)');
      }
      const row = await tx.db
        .insertInto('finance.cash_accounts')
        .values({
          company_id: ctx.companyId!,
          branch_id: body.branchId ?? null,
          type: body.type,
          name: body.name,
          bank_name: body.bankName ?? null,
          account_ref_masked: body.accountRefMasked ?? null,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      return this.load(tx, row.id);
    });
  }

  /** Renommer, geler ou clôturer ; une clôture exige un solde nul. */
  update(ctx: RequestContext, id: string, body: Finance.UpdateCashAccountBody): Promise<Finance.CashAccount> {
    return this.uow.run(ctx, { reason: body.reason }, async (tx) => {
      const account = await tx.db.selectFrom('finance.cash_accounts').select(['id', 'branch_id', 'status', 'type']).where('id', '=', id).forUpdate().executeTakeFirst();
      if (!account) throw notFound('cash_account');
      assertAllowedInBranch(ctx, 'payments.approve', account.branch_id);
      if (account.status === 'CLOSED') throw new AppError('INVALID_TRANSITION', 'Compte clôturé', { status: account.status });
      if (body.status === 'CLOSED') {
        const balance = await tx.db.selectFrom('finance.cash_account_balances').select('balance').where('cash_account_id', '=', id).executeTakeFirst();
        if (!Money.of(balance?.balance ?? '0').isZero()) throw new AppError('BUSINESS_RULE_VIOLATED', 'Clôture impossible : le solde doit être nul (transférez-le d’abord)');
        if (account.type === 'POS_DRAWER') {
          const terminal = await sql<{ n: number }>`SELECT count(*)::int AS n FROM pos.pos_terminals WHERE cash_account_id = ${id}::uuid AND status = 'ACTIVE'`.execute(tx.db);
          if ((terminal.rows[0]?.n ?? 0) > 0) throw new AppError('BUSINESS_RULE_VIOLATED', 'Tiroir rattaché à un poste de caisse actif');
        }
      }
      await tx.db
        .updateTable('finance.cash_accounts')
        .set({ ...(body.name ? { name: body.name } : {}), ...(body.status ? { status: body.status } : {}) })
        .where('id', '=', id)
        .execute();
      return this.load(tx, id);
    });
  }

  /** Solde d'ouverture : une seule fois, sur un compte sans aucune écriture (reprise des soldes au démarrage). */
  opening(ctx: RequestContext, id: string, body: Finance.OpeningBalanceBody): Promise<Finance.CashAccount> {
    return this.uow.run(ctx, { reason: body.reason }, async (tx) => {
      const account = await tx.db.selectFrom('finance.cash_accounts').select(['id', 'branch_id', 'status']).where('id', '=', id).forUpdate().executeTakeFirst();
      if (!account) throw notFound('cash_account');
      assertAllowedInBranch(ctx, 'payments.approve', account.branch_id);
      if (account.status !== 'ACTIVE') throw new AppError('INVALID_REFERENCE', 'Compte inactif');
      const used = await sql<{ n: number }>`SELECT count(*)::int AS n FROM finance.cash_ledger_entries WHERE cash_account_id = ${id}::uuid`.execute(tx.db);
      if ((used.rows[0]?.n ?? 0) > 0) throw new AppError('BUSINESS_RULE_VIOLATED', 'Le compte a déjà des écritures : un solde d’ouverture n’est plus possible');
      await tx.db
        .insertInto('finance.cash_ledger_entries')
        .values({ company_id: ctx.companyId!, cash_account_id: id, direction: 'IN', amount: Money.of(body.amount).toString(), source_type: 'OPENING', source_id: id, created_by: requireUserId(ctx) })
        .execute();
      return this.load(tx, id);
    });
  }

  ledger(ctx: RequestContext, id: string, query: Finance.LedgerQuery): Promise<Finance.LedgerPage> {
    return this.uow.read(ctx, async (db) => {
      const [account] = (await sql<AccountRow>`${accountSelect()} WHERE a.id = ${id}::uuid`.execute(db)).rows;
      if (!account) throw notFound('cash_account');
      assertAllowedInBranch(ctx, 'finance.read', account.branch_id);
      const from = query.from ?? daysAgo(30);
      const to = query.to ?? daysAgo(0);
      const after = decodeCursor(query.cursor, 2);
      const sums = await sql<{ before: string; period_in: string; period_out: string }>`
        SELECT coalesce(sum(CASE direction WHEN 'IN' THEN amount ELSE -amount END) FILTER (WHERE entry_at < ${from}::date), 0)::text AS before,
               coalesce(sum(amount) FILTER (WHERE direction = 'IN' AND entry_at >= ${from}::date AND entry_at < ${to}::date + 1), 0)::text AS period_in,
               coalesce(sum(amount) FILTER (WHERE direction = 'OUT' AND entry_at >= ${from}::date AND entry_at < ${to}::date + 1), 0)::text AS period_out
        FROM finance.cash_ledger_entries WHERE cash_account_id = ${id}::uuid`.execute(db);
      const rows = await sql<{
        id: string; entry_at: Date; direction: 'IN' | 'OUT'; amount: string; source_type: string; source_id: string; reference: string | null; label: string | null; counterpart: string | null; created_name: string;
      }>`
        SELECT e.id, e.entry_at, e.direction, e.amount::text, e.source_type, e.source_id,
               CASE e.source_type
                 WHEN 'PAYMENT' THEN p.number
                 WHEN 'POS_SESSION' THEN (SELECT t.code FROM pos.pos_sessions s JOIN pos.pos_terminals t ON t.id = s.terminal_id WHERE s.id = e.source_id)
                 ELSE NULL END AS reference,
               CASE e.source_type
                 WHEN 'PAYMENT' THEN concat_ws(' · ', CASE p.party_type WHEN 'CUSTOMER' THEN 'Client' WHEN 'SUPPLIER' THEN 'Fournisseur' WHEN 'EMPLOYEE' THEN 'Salarié' ELSE 'Paiement' END,
                                               coalesce(c.display_name, s.name))
                 WHEN 'EXPENSE' THEN (SELECT concat_ws(' · ', 'Dépense', ec.name, x.description) FROM finance.expenses x JOIN finance.expense_categories ec ON ec.id = x.category_id WHERE x.id = e.source_id)
                 WHEN 'TRANSFER' THEN 'Transfert'
                 WHEN 'POS_SESSION' THEN CASE
                   WHEN e.transfer_group_id IS NULL THEN 'Écart de caisse constaté à la clôture'
                   WHEN e.direction = 'IN' AND a.type = 'POS_DRAWER' THEN 'Fond de caisse reçu'
                   WHEN e.direction = 'OUT' AND a.type = 'POS_DRAWER' THEN 'Versement de fin de session'
                   WHEN e.direction = 'IN' THEN 'Versement de fin de session reçu'
                   ELSE 'Fond de caisse remis' END
                 WHEN 'ROUTE' THEN 'Tournée'
                 WHEN 'OPENING' THEN 'Solde d’ouverture'
                 WHEN 'ADJUSTMENT' THEN 'Régularisation'
               END AS label,
               (SELECT a2.name FROM finance.cash_ledger_entries e2 JOIN finance.cash_accounts a2 ON a2.id = e2.cash_account_id
                WHERE e.transfer_group_id IS NOT NULL AND e2.transfer_group_id = e.transfer_group_id AND e2.id <> e.id LIMIT 1) AS counterpart,
               coalesce(u.email, u.phone, '—') AS created_name
        FROM finance.cash_ledger_entries e
        JOIN finance.cash_accounts a ON a.id = e.cash_account_id
        LEFT JOIN finance.payments p ON e.source_type = 'PAYMENT' AND p.id = e.payment_id
        LEFT JOIN sales.customers c ON c.id = p.customer_id
        LEFT JOIN purchasing.suppliers s ON s.id = p.supplier_id
        LEFT JOIN core.users u ON u.id = e.created_by
        WHERE e.cash_account_id = ${id}::uuid AND e.entry_at >= ${from}::date AND e.entry_at < ${to}::date + 1
          ${query.direction ? sql`AND e.direction = ${query.direction}` : sql``}
          ${query.sourceType ? sql`AND e.source_type = ${query.sourceType}` : sql``}
          ${after ? sql`AND (e.entry_at, e.id) < (${after[0]}::timestamptz, ${after[1]}::uuid)` : sql``}
        ORDER BY e.entry_at DESC, e.id DESC
        LIMIT ${query.limit + 1}`.execute(db);
      const page = rows.rows.slice(0, query.limit);
      const last = page[page.length - 1];
      const s = sums.rows[0]!;
      return {
        account: mapAccount(account),
        openingBalance: new Decimal(s.before).toFixed(2),
        periodIn: Money.of(s.period_in).toString(),
        periodOut: Money.of(s.period_out).toString(),
        items: page.map((r) => ({
          id: r.id,
          at: r.entry_at.toISOString(),
          direction: r.direction,
          amount: Money.of(r.amount).toString(),
          sourceType: r.source_type,
          sourceId: r.source_id,
          reference: r.reference,
          label: r.label ?? r.source_type,
          counterpartAccount: r.counterpart,
          createdByName: r.created_name,
        })),
        nextCursor: rows.rows.length > query.limit && last ? encodeCursor([last.entry_at.toISOString(), last.id]) : null,
      };
    });
  }

  payments(ctx: RequestContext, query: Finance.PaymentJournalQuery): Promise<Finance.PaymentJournal> {
    const branches = ctx.grants.branchesFor('finance.read');
    return this.uow.read(ctx, async (db) => {
      if (branches !== '*' && branches.length === 0) return { items: [], nextCursor: null, totals: { confirmedIn: '0.00', confirmedOut: '0.00' } };
      const after = decodeCursor(query.cursor, 2);
      const where = sql`
        WHERE true
          ${branches === '*' ? sql`` : sql`AND (a.branch_id IS NULL OR a.branch_id = ANY(${branches as string[]}::uuid[]))`}
          ${query.direction ? sql`AND p.direction = ${query.direction}` : sql``}
          ${query.partyType ? sql`AND p.party_type = ${query.partyType}` : sql``}
          ${query.method ? sql`AND p.method = ${query.method}` : sql``}
          ${query.status ? sql`AND p.status = ${query.status}` : sql``}
          ${query.cashAccountId ? sql`AND p.cash_account_id = ${query.cashAccountId}::uuid` : sql``}
          ${query.from ? sql`AND p.created_at >= ${query.from}::date` : sql``}
          ${query.to ? sql`AND p.created_at < ${query.to}::date + 1` : sql``}
          ${query.search ? sql`AND (p.number ILIKE ${likePattern(query.search)} OR p.reference ILIKE ${likePattern(query.search)} OR c.display_name ILIKE ${likePattern(query.search)} OR s.name ILIKE ${likePattern(query.search)})` : sql``}`;
      const from = sql`
        FROM finance.payments p
        JOIN finance.cash_accounts a ON a.id = p.cash_account_id
        LEFT JOIN sales.customers c ON c.id = p.customer_id
        LEFT JOIN purchasing.suppliers s ON s.id = p.supplier_id`;
      const rows = await sql<{
        id: string; number: string; direction: 'IN' | 'OUT'; party_type: string; party_name: string | null; method: string; amount: string; status: string; account_name: string;
        reference: string | null; documents: string[] | null; created_at: Date; created_name: string;
      }>`
        SELECT p.id, p.number, p.direction, p.party_type, coalesce(c.display_name, s.name) AS party_name, p.method, p.amount::text, p.status, a.name AS account_name,
               p.reference, p.created_at, coalesce(u.email, u.phone, '—') AS created_name,
               (SELECT array_agg(coalesce(i.number, o.number, si.number) ORDER BY pa.created_at) FROM finance.payment_allocations pa
                LEFT JOIN sales.invoices i ON i.id = pa.invoice_id LEFT JOIN sales.orders o ON o.id = pa.order_id
                LEFT JOIN purchasing.supplier_invoices si ON si.id = pa.supplier_invoice_id WHERE pa.payment_id = p.id) AS documents
        ${from}
        LEFT JOIN core.users u ON u.id = p.created_by
        ${where}
          ${after ? sql`AND (p.created_at, p.id) < (${after[0]}::timestamptz, ${after[1]}::uuid)` : sql``}
        ORDER BY p.created_at DESC, p.id DESC
        LIMIT ${query.limit + 1}`.execute(db);
      const totals = await sql<{ confirmed_in: string; confirmed_out: string }>`
        SELECT coalesce(sum(p.amount) FILTER (WHERE p.status = 'CONFIRMED' AND p.direction = 'IN'), 0)::text AS confirmed_in,
               coalesce(sum(p.amount) FILTER (WHERE p.status = 'CONFIRMED' AND p.direction = 'OUT'), 0)::text AS confirmed_out
        ${from} ${where}`.execute(db);
      const page = rows.rows.slice(0, query.limit);
      const last = page[page.length - 1];
      return {
        items: page.map((r) => ({
          id: r.id,
          number: r.number,
          direction: r.direction,
          partyType: r.party_type,
          partyName: r.party_name,
          method: r.method,
          amount: Money.of(r.amount).toString(),
          status: r.status,
          cashAccountName: r.account_name,
          reference: r.reference,
          documents: (r.documents ?? []).filter((d): d is string => !!d),
          createdAt: r.created_at.toISOString(),
          createdByName: r.created_name,
        })),
        nextCursor: rows.rows.length > query.limit && last ? encodeCursor([last.created_at.toISOString(), last.id]) : null,
        totals: { confirmedIn: Money.of(totals.rows[0]!.confirmed_in).toString(), confirmedOut: Money.of(totals.rows[0]!.confirmed_out).toString() },
      };
    });
  }

  private async load(tx: Pick<TxContext, 'db'>, id: string): Promise<Finance.CashAccount> {
    const row = (await sql<AccountRow>`${accountSelect()} WHERE a.id = ${id}::uuid`.execute(tx.db)).rows[0];
    if (!row) throw notFound('cash_account');
    return mapAccount(row);
  }
}

interface AccountRow {
  id: string; type: Finance.CashAccount['type']; name: string; status: Finance.CashAccount['status']; branch_id: string | null; branch_name: string | null; bank_name: string | null;
  account_ref_masked: string | null; currency_code: string; balance: string; in_today: string; out_today: string; last_at: Date | null; entry_count: number;
}

function accountSelect() {
  return sql`
    SELECT a.id, a.type, a.name, a.status, a.branch_id, b.name AS branch_name, a.bank_name, a.account_ref_masked, a.currency_code,
           coalesce(bal.balance, 0)::text AS balance, st.in_today, st.out_today, st.last_at, st.entry_count
    FROM finance.cash_accounts a
    LEFT JOIN core.branches b ON b.id = a.branch_id
    LEFT JOIN finance.cash_account_balances bal ON bal.cash_account_id = a.id
    CROSS JOIN LATERAL (
      SELECT coalesce(sum(e.amount) FILTER (WHERE e.direction = 'IN' AND e.entry_at >= current_date), 0)::text AS in_today,
             coalesce(sum(e.amount) FILTER (WHERE e.direction = 'OUT' AND e.entry_at >= current_date), 0)::text AS out_today,
             max(e.entry_at) AS last_at, count(*)::int AS entry_count
      FROM finance.cash_ledger_entries e WHERE e.cash_account_id = a.id) st`;
}

function mapAccount(r: AccountRow): Finance.CashAccount {
  return {
    id: r.id,
    type: r.type,
    name: r.name,
    status: r.status,
    branchId: r.branch_id,
    branchName: r.branch_name,
    bankName: r.bank_name,
    accountRefMasked: r.account_ref_masked,
    currencyCode: r.currency_code,
    balance: new Decimal(r.balance).toFixed(2),
    inToday: Money.of(r.in_today).toString(),
    outToday: Money.of(r.out_today).toString(),
    lastMovementAt: r.last_at?.toISOString() ?? null,
    entryCount: r.entry_count,
  };
}
