import { Injectable } from '@nestjs/common';
import type { Organization } from '@erp/contracts';
import { AppError, type RequestContext } from '@erp/kernel';
import { sql } from 'kysely';
import { assertAllowed, notFound, UnitOfWork } from '../../platform';

function requireCompany(ctx: RequestContext): string {
  if (!ctx.companyId) throw new AppError('COMPANY_REQUIRED');
  return ctx.companyId;
}

/**
 * Organisation multi-sites : société, agences, magasins, entrepôts, départements.
 * Les sites se créent par les fonctions de la base (core.create_*) qui créent en
 * même temps leurs emplacements de stock (magasin, entrepôt, quarantaine, transit).
 */
@Injectable()
export class OrganizationService {
  constructor(private readonly uow: UnitOfWork) {}

  company(ctx: RequestContext): Promise<Organization.Company> {
    const companyId = requireCompany(ctx);
    return this.uow.read(ctx, async (db) => {
      const c = await db.selectFrom('core.companies').selectAll().where('id', '=', companyId).executeTakeFirst();
      if (!c) throw notFound('company');
      return toCompany(c);
    });
  }

  updateCompany(ctx: RequestContext, body: Organization.UpdateCompanyBody): Promise<Organization.Company> {
    const companyId = requireCompany(ctx);
    assertAllowed(ctx, 'org.manage', {});
    return this.uow.run(ctx, { reason: 'Mise à jour de l’identité de la société' }, async ({ db }) => {
      const c = await db
        .updateTable('core.companies')
        .set({
          ...(body.legalName !== undefined && { legal_name: body.legalName }),
          ...(body.tradeName !== undefined && { trade_name: body.tradeName }),
          ...(body.nif !== undefined && { nif: body.nif }),
          ...(body.nis !== undefined && { nis: body.nis }),
          ...(body.rc !== undefined && { rc: body.rc }),
          ...(body.artImposition !== undefined && { art_imposition: body.artImposition }),
          ...(body.address !== undefined && { address: body.address }),
        })
        .where('id', '=', companyId)
        .returningAll()
        .executeTakeFirstOrThrow();
      return toCompany(c);
    });
  }

  branches(ctx: RequestContext): Promise<Organization.Branch[]> {
    return this.uow.read(ctx, async (db) => {
      const rows = await db
        .selectFrom('core.branches as b')
        .select([
          'b.id', 'b.code', 'b.name', 'b.wilaya_code', 'b.address', 'b.phone', 'b.status',
          sql<string>`(SELECT count(*) FROM core.stores s WHERE s.branch_id = b.id)`.as('store_count'),
          sql<string>`(SELECT count(*) FROM core.warehouses w WHERE w.branch_id = b.id)`.as('warehouse_count'),
        ])
        .orderBy('b.code')
        .execute();
      return rows.map((b) => ({
        id: b.id,
        code: b.code,
        name: b.name,
        wilayaCode: b.wilaya_code,
        address: b.address,
        phone: b.phone,
        status: b.status as Organization.Branch['status'],
        storeCount: Number(b.store_count),
        warehouseCount: Number(b.warehouse_count),
      }));
    });
  }

  createBranch(ctx: RequestContext, body: Organization.CreateBranchBody): Promise<Organization.Branch> {
    const companyId = requireCompany(ctx);
    assertAllowed(ctx, 'org.manage', {});
    return this.uow.run(ctx, { reason: `Création de l’agence ${body.code}` }, async ({ db }) => {
      const created = await sql<{ id: string }>`SELECT core.create_branch(${companyId}::uuid, ${body.code}, ${body.name}, ${body.wilayaCode}::smallint) AS id`.execute(db);
      const id = created.rows[0]!.id;
      if (body.address || body.phone) {
        await db.updateTable('core.branches').set({ address: body.address ?? null, phone: body.phone ?? null }).where('id', '=', id).execute();
      }
      return { id, code: body.code, name: body.name, wilayaCode: body.wilayaCode, address: body.address ?? null, phone: body.phone ?? null, status: 'ACTIVE' as const, storeCount: 0, warehouseCount: 0 };
    });
  }

  updateBranch(ctx: RequestContext, id: string, body: Organization.UpdateBranchBody): Promise<void> {
    assertAllowed(ctx, 'org.manage', {});
    return this.uow.run(ctx, { reason: 'Modification d’une agence' }, async ({ db }) => {
      const r = await db
        .updateTable('core.branches')
        .set({
          ...(body.name !== undefined && { name: body.name }),
          ...(body.address !== undefined && { address: body.address }),
          ...(body.phone !== undefined && { phone: body.phone }),
          ...(body.status !== undefined && { status: body.status }),
        })
        .where('id', '=', id)
        .executeTakeFirst();
      if (!r.numUpdatedRows) throw notFound('branch');
    });
  }

  sites(ctx: RequestContext): Promise<Organization.Site[]> {
    return this.uow.read(ctx, async (db) => {
      const rows = await sql<{
        id: string; kind: 'STORE' | 'WAREHOUSE'; branch_id: string; branch_name: string; code: string; name: string;
        status: string; location_id: string | null; terminal_count: string;
      }>`
        SELECT s.id, 'STORE' AS kind, s.branch_id, b.name AS branch_name, s.code, s.name, s.status, s.default_location_id AS location_id,
               (SELECT count(*) FROM pos.pos_terminals t WHERE t.store_id = s.id) AS terminal_count
        FROM core.stores s JOIN core.branches b ON b.id = s.branch_id
        UNION ALL
        SELECT w.id, 'WAREHOUSE', w.branch_id, b.name, w.code, w.name, w.status,
               (SELECT l.id FROM inventory.stock_locations l WHERE l.warehouse_id = w.id AND l.type = 'WAREHOUSE' LIMIT 1), 0
        FROM core.warehouses w JOIN core.branches b ON b.id = w.branch_id
        ORDER BY branch_name, kind DESC, code`.execute(db);
      return rows.rows.map((r) => ({
        id: r.id,
        kind: r.kind,
        branchId: r.branch_id,
        branchName: r.branch_name,
        code: r.code,
        name: r.name,
        status: r.status as Organization.Site['status'],
        locationId: r.location_id,
        terminalCount: Number(r.terminal_count),
      }));
    });
  }

  createSite(ctx: RequestContext, body: Organization.CreateSiteBody): Promise<{ id: string }> {
    const companyId = requireCompany(ctx);
    assertAllowed(ctx, 'org.manage', { branchId: body.branchId });
    return this.uow.run(ctx, { reason: `Création ${body.kind === 'STORE' ? 'du magasin' : 'de l’entrepôt'} ${body.code}` }, async ({ db }) => {
      const fn = body.kind === 'STORE' ? sql`core.create_store` : sql`core.create_warehouse`;
      const created = await sql<{ id: string }>`SELECT ${fn}(${companyId}::uuid, ${body.branchId}::uuid, ${body.code}, ${body.name}) AS id`.execute(db);
      return { id: created.rows[0]!.id };
    });
  }

  updateSite(ctx: RequestContext, kind: 'STORE' | 'WAREHOUSE', id: string, body: Organization.UpdateSiteBody): Promise<void> {
    assertAllowed(ctx, 'org.manage', {});
    return this.uow.run(ctx, { reason: 'Modification d’un site' }, async ({ db }) => {
      const table = kind === 'STORE' ? 'core.stores' : 'core.warehouses';
      const r = await db
        .updateTable(table)
        .set({ ...(body.name !== undefined && { name: body.name }), ...(body.status !== undefined && { status: body.status }) })
        .where('id', '=', id)
        .executeTakeFirst();
      if (!r.numUpdatedRows) throw notFound(kind === 'STORE' ? 'store' : 'warehouse');
    });
  }

  departments(ctx: RequestContext): Promise<Organization.Department[]> {
    return this.uow.read(ctx, async (db) => {
      const rows = await db
        .selectFrom('core.departments as d')
        .leftJoin('core.branches as b', 'b.id', 'd.branch_id')
        .select(['d.id', 'd.branch_id', 'b.name as branch_name', 'd.parent_id', 'd.code', 'd.name'])
        .orderBy('d.code')
        .execute();
      return rows.map((d) => ({ id: d.id, branchId: d.branch_id, branchName: d.branch_name, parentId: d.parent_id, code: d.code, name: d.name }));
    });
  }

  createDepartment(ctx: RequestContext, body: Organization.CreateDepartmentBody): Promise<{ id: string }> {
    const companyId = requireCompany(ctx);
    assertAllowed(ctx, 'org.manage', body.branchId ? { branchId: body.branchId } : {});
    return this.uow.run(ctx, { reason: `Création du département ${body.code}` }, async ({ db }) => {
      const row = await db
        .insertInto('core.departments')
        .values({ company_id: companyId, code: body.code, name: body.name, branch_id: body.branchId ?? null, parent_id: body.parentId ?? null })
        .returning('id')
        .executeTakeFirstOrThrow();
      return { id: row.id };
    });
  }

  sequences(ctx: RequestContext): Promise<Organization.DocumentSequence[]> {
    return this.uow.read(ctx, async (db) => {
      const rows = await db
        .selectFrom('core.document_sequences')
        .select(['doc_type', 'series', 'year', 'prefix', 'next_value'])
        .orderBy('year', 'desc')
        .orderBy('doc_type')
        .orderBy('series')
        .execute();
      return rows.map((r) => ({ docType: r.doc_type, series: r.series, year: r.year, prefix: r.prefix, nextValue: Number(r.next_value) }));
    });
  }

  settings(ctx: RequestContext): Promise<Organization.Setting[]> {
    return this.uow.read(ctx, async (db) => {
      const rows = await db.selectFrom('core.settings').select(['key', 'value', 'updated_at']).orderBy('key').execute();
      return rows.map((r) => ({ key: r.key, value: r.value, updatedAt: r.updated_at.toISOString() }));
    });
  }

  putSetting(ctx: RequestContext, key: string, value: unknown): Promise<Organization.Setting> {
    const companyId = requireCompany(ctx);
    assertAllowed(ctx, 'settings.manage', {});
    return this.uow.run(ctx, { reason: `Paramètre ${key}` }, async ({ db }) => {
      const row = await db
        .insertInto('core.settings')
        .values({ company_id: companyId, key, value: JSON.stringify(value) })
        .onConflict((oc) => oc.columns(['company_id', 'key']).doUpdateSet({ value: JSON.stringify(value) }))
        .returning(['key', 'value', 'updated_at'])
        .executeTakeFirstOrThrow();
      return { key: row.key, value: row.value, updatedAt: row.updated_at.toISOString() };
    });
  }
}

function toCompany(c: {
  id: string; code: string; legal_name: string; trade_name: string | null; nif: string | null; nis: string | null; rc: string | null;
  art_imposition: string | null; address: string | null; currency_code: string; timezone: string; status: string; updated_at: Date;
}): Organization.Company {
  return {
    id: c.id,
    code: c.code,
    legalName: c.legal_name,
    tradeName: c.trade_name,
    nif: c.nif,
    nis: c.nis,
    rc: c.rc,
    artImposition: c.art_imposition,
    address: c.address,
    currencyCode: c.currency_code,
    timezone: c.timezone,
    status: c.status as Organization.Company['status'],
    updatedAt: c.updated_at.toISOString(),
  };
}
