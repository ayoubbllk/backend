import { Injectable } from '@nestjs/common';
import type { Page, Sales } from '@erp/contracts';
import { AppError, Money, newId, type RequestContext } from '@erp/kernel';
import { sql } from 'kysely';
import { decodeCursor, DocumentNumbering, encodeCursor, likePattern, notFound, type TxContext, UnitOfWork } from '../../platform';

const CUSTOMER_COLUMNS = [
  'id', 'code', 'type', 'display_name', 'phone', 'email', 'segment', 'nif', 'nis', 'rc', 'art_imposition',
  'default_price_list_id', 'credit_limit', 'payment_terms_days', 'status', 'version', 'created_at', 'updated_at',
] as const;

type CustomerRow = {
  id: string; code: string; type: string; display_name: string; phone: string | null; email: string | null;
  segment: string | null; nif: string | null; nis: string | null; rc: string | null; art_imposition: string | null;
  default_price_list_id: string | null; credit_limit: string; payment_terms_days: number; status: string;
  version: number; created_at: Date; updated_at: Date;
};

function toDto(r: CustomerRow): Sales.Customer {
  return {
    id: r.id,
    code: r.code,
    type: r.type as Sales.Customer['type'],
    displayName: r.display_name,
    phone: r.phone,
    email: r.email,
    segment: r.segment,
    nif: r.nif,
    nis: r.nis,
    rc: r.rc,
    artImposition: r.art_imposition,
    defaultPriceListId: r.default_price_list_id,
    creditLimit: Money.of(r.credit_limit).toString(),
    paymentTermsDays: r.payment_terms_days,
    status: r.status as Sales.Customer['status'],
    version: r.version,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}

/** Fiches clients : création, modification sous concurrence optimiste, plafond de crédit. */
@Injectable()
export class Customers {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly numbering: DocumentNumbering,
  ) {}

  create(ctx: RequestContext, body: Sales.CreateCustomerBody): Promise<Sales.Customer> {
    return this.uow.run(ctx, {}, async (tx) => {
      await this.assertPriceList(tx, body.defaultPriceListId ?? null);
      const code = await this.numbering.next(tx, 'CUSTOMER', 'A');
      const row = await tx.db
        .insertInto('sales.customers')
        .values({
          id: newId(),
          company_id: ctx.companyId!,
          code,
          type: body.type,
          display_name: body.displayName,
          phone: body.phone ?? null,
          email: body.email ?? null,
          segment: body.segment ?? null,
          nif: body.nif ?? null,
          nis: body.nis ?? null,
          rc: body.rc ?? null,
          art_imposition: body.artImposition ?? null,
          default_price_list_id: body.defaultPriceListId ?? null,
          payment_terms_days: body.paymentTermsDays,
        })
        .returning(CUSTOMER_COLUMNS)
        .executeTakeFirstOrThrow();
      return toDto(row);
    });
  }

  /** Modification partielle : la version lue (If-Match) doit être la version courante. */
  update(ctx: RequestContext, id: string, expectedVersion: number, body: Sales.UpdateCustomerBody): Promise<Sales.Customer> {
    return this.uow.run(ctx, {}, async (tx) => {
      if (body.defaultPriceListId !== undefined) await this.assertPriceList(tx, body.defaultPriceListId);
      const patch = {
        ...(body.displayName !== undefined ? { display_name: body.displayName } : {}),
        ...(body.phone !== undefined ? { phone: body.phone } : {}),
        ...(body.email !== undefined ? { email: body.email } : {}),
        ...(body.segment !== undefined ? { segment: body.segment } : {}),
        ...(body.nif !== undefined ? { nif: body.nif } : {}),
        ...(body.nis !== undefined ? { nis: body.nis } : {}),
        ...(body.rc !== undefined ? { rc: body.rc } : {}),
        ...(body.artImposition !== undefined ? { art_imposition: body.artImposition } : {}),
        ...(body.defaultPriceListId !== undefined ? { default_price_list_id: body.defaultPriceListId } : {}),
        ...(body.paymentTermsDays !== undefined ? { payment_terms_days: body.paymentTermsDays } : {}),
        ...(body.status !== undefined ? { status: body.status } : {}),
      };
      const row = await tx.db
        .updateTable('sales.customers')
        .set(patch)
        .where('id', '=', id)
        .where('version', '=', expectedVersion)
        .returning(CUSTOMER_COLUMNS)
        .executeTakeFirst();
      if (!row) throw await this.versionConflictOrNotFound(tx, id);
      tx.outbox.publish('sales.customer.updated', { customerId: id }, { aggregateId: id });
      return toDto(row);
    });
  }

  /** Plafond de crédit : action sensible, motif enregistré dans l'audit (app.reason). */
  setCreditLimit(ctx: RequestContext, id: string, expectedVersion: number, body: Sales.SetCreditLimitBody): Promise<Sales.Customer> {
    return this.uow.run(ctx, { reason: body.reason }, async (tx) => {
      const row = await tx.db
        .updateTable('sales.customers')
        .set({ credit_limit: body.creditLimit })
        .where('id', '=', id)
        .where('version', '=', expectedVersion)
        .returning(CUSTOMER_COLUMNS)
        .executeTakeFirst();
      if (!row) throw await this.versionConflictOrNotFound(tx, id);
      tx.outbox.publish('sales.customer.updated', { customerId: id }, { aggregateId: id });
      return toDto(row);
    });
  }

  get(ctx: RequestContext, id: string): Promise<Sales.Customer> {
    return this.uow.read(ctx, async (db) => {
      const row = await db.selectFrom('sales.customers').select(CUSTOMER_COLUMNS).where('id', '=', id).executeTakeFirst();
      if (!row) throw notFound('customer');
      return toDto(row);
    });
  }

  list(ctx: RequestContext, query: Sales.CustomerListQuery): Promise<Page<Sales.Customer>> {
    const after = decodeCursor(query.cursor, 2);
    return this.uow.read(ctx, async (db) => {
      let q = db
        .selectFrom('sales.customers')
        .select(CUSTOMER_COLUMNS)
        .orderBy('display_name')
        .orderBy('id')
        .limit(query.limit + 1);
      if (query.type) q = q.where('type', '=', query.type);
      if (query.status) q = q.where('status', '=', query.status);
      if (query.withoutArtisan) q = q.where(sql<boolean>`NOT EXISTS (SELECT 1 FROM artisan.artisan_profiles ap WHERE ap.customer_id = sales.customers.id)`);
      if (query.search) {
        const pattern = likePattern(query.search);
        q = q.where((eb) => eb.or([eb('display_name', 'ilike', pattern), eb('phone', 'ilike', pattern), eb('code', 'ilike', pattern)]));
      }
      if (after) q = q.where(sql<boolean>`(display_name, id) > (${after[0]}, ${after[1]}::uuid)`);
      const rows = await q.execute();
      const page = rows.slice(0, query.limit);
      const last = page[page.length - 1];
      return { items: page.map(toDto), nextCursor: rows.length > query.limit && last ? encodeCursor([last.display_name, last.id]) : null };
    });
  }

  balance(ctx: RequestContext, id: string): Promise<Sales.CustomerBalance> {
    return this.uow.read(ctx, async (db) => {
      const row = await db
        .selectFrom('sales.customers as c')
        .innerJoin('sales.customer_balances as b', 'b.customer_id', 'c.id')
        .select(['c.id', 'c.credit_limit', 'b.balance'])
        .where('c.id', '=', id)
        .executeTakeFirst();
      if (!row) throw notFound('customer');
      const balance = Money.of(row.balance);
      const limit = Money.of(row.credit_limit);
      return { customerId: row.id, balance: balance.toString(), creditLimit: limit.toString(), availableCredit: limit.sub(balance).toString() };
    });
  }

  private async assertPriceList(tx: TxContext, priceListId: string | null): Promise<void> {
    if (!priceListId) return;
    const list = await tx.db.selectFrom('catalog.price_lists').select('status').where('id', '=', priceListId).executeTakeFirst();
    if (!list || list.status !== 'ACTIVE') throw new AppError('INVALID_REFERENCE', 'Liste de prix inconnue ou inactive', { priceListId });
  }

  private async versionConflictOrNotFound(tx: TxContext, id: string): Promise<AppError> {
    const current = await tx.db.selectFrom('sales.customers').select('version').where('id', '=', id).executeTakeFirst();
    return current ? new AppError('PRECONDITION_FAILED', 'If-Match périmé', { currentVersion: current.version }) : notFound('customer');
  }
}
