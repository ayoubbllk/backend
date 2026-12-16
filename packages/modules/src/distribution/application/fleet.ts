import { Injectable } from '@nestjs/common';
import type { Distribution } from '@erp/contracts';
import { AppError, Decimal, Money, type RequestContext } from '@erp/kernel';
import { sql } from 'kysely';
import { assertAllowed, notFound, UnitOfWork } from '../../platform';

/**
 * Flotte de distribution : véhicules (leur stock vit dans un emplacement VEHICLE créé
 * avec eux par distribution.create_vehicle), distributeurs (un salarié + un portefeuille
 * de trésorerie ; création avec le module RH), zones.
 */
@Injectable()
export class Fleet {
  constructor(private readonly uow: UnitOfWork) {}

  vehicles(ctx: RequestContext): Promise<Distribution.Vehicle[]> {
    const branches = ctx.grants.branchesFor('distribution.read');
    return this.uow.read(ctx, async (db) => {
      if (branches !== '*' && branches.length === 0) return [];
      const rows = await sql<{
        id: string; plate: string; model: string | null; capacity_kg: string | null; status: Distribution.Vehicle['status']; branch_id: string; branch_name: string;
        location_id: string; location_code: string; stock_value: string; stock_lines: number; today_route: string | null;
      }>`
        SELECT v.id, v.plate, v.model, v.capacity_kg::text, v.status, v.branch_id, b.name AS branch_name, v.stock_location_id AS location_id, l.code AS location_code,
               (SELECT coalesce(sum(x.on_hand * x.avg_cost), 0)::numeric(14,2)::text FROM inventory.stock_balances x WHERE x.location_id = v.stock_location_id) AS stock_value,
               (SELECT count(*)::int FROM inventory.stock_balances x WHERE x.location_id = v.stock_location_id AND x.on_hand > 0) AS stock_lines,
               (SELECT r.number FROM distribution.routes r WHERE r.vehicle_id = v.id AND r.planned_date = current_date AND r.status <> 'CANCELLED' LIMIT 1) AS today_route
        FROM distribution.vehicles v JOIN core.branches b ON b.id = v.branch_id JOIN inventory.stock_locations l ON l.id = v.stock_location_id
        WHERE v.status <> 'ARCHIVED' ${branches === '*' ? sql`` : sql`AND v.branch_id = ANY(${branches}::uuid[])`}
        ORDER BY b.name, v.plate`.execute(db);
      return rows.rows.map((r) => ({
        id: r.id,
        plate: r.plate,
        model: r.model,
        capacityKg: r.capacity_kg,
        status: r.status,
        branchId: r.branch_id,
        branchName: r.branch_name,
        stockLocationId: r.location_id,
        stockLocationCode: r.location_code,
        stockValue: r.stock_value,
        stockLines: r.stock_lines,
        todayRoute: r.today_route,
      }));
    });
  }

  createVehicle(ctx: RequestContext, body: Distribution.CreateVehicleBody): Promise<Distribution.Vehicle[]> {
    return this.uow
      .run(ctx, { reason: `Véhicule ${body.plate}` }, async (tx) => {
        assertAllowed(ctx, 'distribution.plan', { branchId: body.branchId });
        const plate = body.plate.toUpperCase();
        const exists = await tx.db.selectFrom('distribution.vehicles').select('id').where('plate', '=', plate).executeTakeFirst();
        if (exists) throw new AppError('CONFLICT', 'Immatriculation déjà enregistrée', { field: 'plate' });
        await sql`SELECT distribution.create_vehicle(${ctx.companyId}::uuid, ${body.branchId}::uuid, ${plate}, ${body.model ?? null}, ${body.capacityKg ?? null}::numeric)`.execute(tx.db);
      })
      .then(() => this.vehicles(ctx));
  }

  /** Mise en maintenance ou hors service : refusée si une tournée non clôturée utilise le véhicule. */
  updateVehicle(ctx: RequestContext, id: string, body: Distribution.UpdateVehicleBody): Promise<Distribution.Vehicle[]> {
    return this.uow
      .run(ctx, { reason: body.reason }, async (tx) => {
        const v = await tx.db.selectFrom('distribution.vehicles').select(['id', 'branch_id']).where('id', '=', id).forUpdate().executeTakeFirst();
        if (!v) throw notFound('vehicle');
        assertAllowed(ctx, 'distribution.plan', { branchId: v.branch_id });
        if (body.status !== 'ACTIVE') {
          const open = await tx.db.selectFrom('distribution.routes').select('number').where('vehicle_id', '=', id).where('status', 'in', ['LOADED', 'IN_PROGRESS', 'SUBMITTED']).executeTakeFirst();
          if (open) throw new AppError('BUSINESS_RULE_VIOLATED', `Véhicule engagé dans la tournée ${open.number}`);
        }
        await tx.db.updateTable('distribution.vehicles').set({ status: body.status }).where('id', '=', id).execute();
      })
      .then(() => this.vehicles(ctx));
  }

  distributors(ctx: RequestContext): Promise<Distribution.Distributor[]> {
    const branches = ctx.grants.branchesFor('distribution.read');
    return this.uow.read(ctx, async (db) => {
      if (branches !== '*' && branches.length === 0) return [];
      const rows = await sql<{
        id: string; account_name: string; user_label: string | null; license_no: string | null; max_credit: string; status: Distribution.Distributor['status']; wallet_id: string;
        balance: string; branch_name: string | null; routes_month: number;
      }>`
        SELECT d.id, a.name AS account_name, coalesce(u.email, u.phone) AS user_label, d.license_no, d.max_credit_per_sale::text AS max_credit, d.status,
               d.wallet_account_id AS wallet_id, coalesce(bal.balance, 0)::text AS balance, b.name AS branch_name,
               (SELECT count(*)::int FROM distribution.routes r WHERE r.distributor_id = d.id AND r.planned_date >= date_trunc('month', current_date) AND r.status <> 'CANCELLED') AS routes_month
        FROM distribution.distributors d
        JOIN finance.cash_accounts a ON a.id = d.wallet_account_id
        LEFT JOIN finance.cash_account_balances bal ON bal.cash_account_id = a.id
        LEFT JOIN core.users u ON u.id = a.owner_user_id
        LEFT JOIN core.branches b ON b.id = a.branch_id
        WHERE d.status <> 'ARCHIVED' ${branches === '*' ? sql`` : sql`AND a.branch_id = ANY(${branches}::uuid[])`}
        ORDER BY a.name`.execute(db);
      return rows.rows.map((r) => ({
        id: r.id,
        name: r.account_name.replace(/^Portefeuille\s+/, ''),
        userLabel: r.user_label,
        licenseNo: r.license_no,
        maxCreditPerSale: Money.of(r.max_credit).toString(),
        status: r.status,
        walletAccountId: r.wallet_id,
        walletBalance: new Decimal(r.balance).toFixed(2),
        branchName: r.branch_name,
        routesThisMonth: r.routes_month,
      }));
    });
  }

  zones(ctx: RequestContext): Promise<Distribution.Zone[]> {
    const branches = ctx.grants.branchesFor('distribution.read');
    return this.uow.read(ctx, async (db) => {
      if (branches !== '*' && branches.length === 0) return [];
      const rows = await sql<{ id: string; name: string; branch_id: string; branch_name: string; n: number }>`
        SELECT z.id, z.name, z.branch_id, b.name AS branch_name, (SELECT count(*)::int FROM distribution.routes r WHERE r.zone_id = z.id) AS n
        FROM distribution.zones z JOIN core.branches b ON b.id = z.branch_id
        WHERE true ${branches === '*' ? sql`` : sql`AND z.branch_id = ANY(${branches}::uuid[])`}
        ORDER BY b.name, z.name`.execute(db);
      return rows.rows.map((r) => ({ id: r.id, name: r.name, branchId: r.branch_id, branchName: r.branch_name, routeCount: r.n }));
    });
  }

  createZone(ctx: RequestContext, body: Distribution.CreateZoneBody): Promise<Distribution.Zone[]> {
    return this.uow
      .run(ctx, { reason: `Zone ${body.name}` }, async (tx) => {
        assertAllowed(ctx, 'distribution.plan', { branchId: body.branchId });
        const exists = await tx.db.selectFrom('distribution.zones').select('id').where('branch_id', '=', body.branchId).where('name', '=', body.name).executeTakeFirst();
        if (exists) throw new AppError('CONFLICT', 'Zone déjà définie dans cette agence', { field: 'name' });
        await tx.db.insertInto('distribution.zones').values({ company_id: ctx.companyId!, branch_id: body.branchId, name: body.name }).execute();
      })
      .then(() => this.zones(ctx));
  }
}
