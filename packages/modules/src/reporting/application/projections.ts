import { Injectable } from '@nestjs/common';
import { businessDate, newId, systemContext } from '@erp/kernel';
import { sql } from 'kysely';
import { UnitOfWork } from '../../platform';

/**
 * Agrégats planifiés (worker, rôle app_worker) : photo quotidienne du stock valorisé au CMUP
 * et indicateurs des tournées. Recalculs idempotents : une exécution répétée réécrit les
 * mêmes lignes.
 */
@Injectable()
export class ReportingProjections {
  constructor(private readonly uow: UnitOfWork) {}

  private context(job: string) {
    const id = newId();
    return systemContext(job, { requestId: id, traceId: id.replace(/-/g, ''), traceparent: null, companyId: null });
  }

  /** Photo du stock du jour (toutes sociétés) : quantité et valeur par emplacement physique et variante. */
  snapshotStock(day: string = businessDate(new Date())): Promise<number> {
    return this.uow.run(this.context('reporting.stock-snapshot'), { retry: true, statementTimeoutMs: 120_000 }, async (tx) => {
      await sql`DELETE FROM reporting.daily_stock_snapshot WHERE day = ${day}::date`.execute(tx.db);
      const r = await sql`
        INSERT INTO reporting.daily_stock_snapshot (day, location_id, variant_id, on_hand, value)
        SELECT ${day}::date, b.location_id, b.variant_id, sum(b.on_hand), sum(round(b.on_hand * b.avg_cost, 2))
        FROM inventory.stock_balances b JOIN inventory.stock_locations l ON l.id = b.location_id
        WHERE l.type IN ('WAREHOUSE', 'STORE', 'VEHICLE') AND b.on_hand <> 0
        GROUP BY b.location_id, b.variant_id`.execute(tx.db);
      return Number(r.numAffectedRows ?? 0);
    });
  }

  /**
   * Indicateurs des tournées des N derniers jours, et de celles modifiées depuis (rapprochement
   * tardif d'une tournée plus ancienne) : arrêts prévus et faits, ventes terrain et
   * livraisons, espèces déclarées et écart du rapprochement, kilomètres parcourus (GPS).
   */
  refreshRoutes(sinceDays = 7): Promise<number> {
    return this.uow.run(this.context('reporting.route-performance'), { retry: true, statementTimeoutMs: 120_000 }, async (tx) => {
      const r = await sql`
        INSERT INTO reporting.route_performance (route_id, distributor_id, day, stops_planned, stops_done, sales_total, collected, cash_difference, km, refreshed_at)
        SELECT r.id, r.distributor_id, r.planned_date,
               (SELECT count(*)::int FROM distribution.route_stops s WHERE s.route_id = r.id),
               (SELECT count(*)::int FROM distribution.route_stops s WHERE s.route_id = r.id AND s.status = 'DONE'),
               coalesce((SELECT sum(o.grand_total) FROM distribution.field_sales f JOIN sales.orders o ON o.id = f.order_id WHERE f.route_id = r.id AND o.status <> 'CANCELLED'), 0)
                 + coalesce((SELECT sum(o.grand_total) FROM distribution.delivery_assignments da JOIN sales.orders o ON o.id = da.order_id WHERE da.route_id = r.id AND da.status IN ('DELIVERED', 'PARTIAL')), 0),
               coalesce((SELECT rc.cash_declared FROM distribution.reconciliations rc WHERE rc.route_id = r.id), 0),
               coalesce((SELECT rc.cash_difference FROM distribution.reconciliations rc WHERE rc.route_id = r.id), 0),
               coalesce((SELECT round((ST_Length(ST_MakeLine(g.position::geometry ORDER BY g.recorded_at)::geography) / 1000)::numeric, 2)
                         FROM tracking.gps_positions g WHERE g.route_id = r.id AND g.accuracy_m <= 100), 0),
               now()
        FROM distribution.routes r
        WHERE r.status <> 'CANCELLED'
          AND ((r.planned_date >= current_date - ${sinceDays}::int AND r.planned_date <= current_date)
               OR r.updated_at >= now() - make_interval(days => ${sinceDays}::int))
        ON CONFLICT (route_id) DO UPDATE SET
          stops_planned = EXCLUDED.stops_planned, stops_done = EXCLUDED.stops_done, sales_total = EXCLUDED.sales_total,
          collected = EXCLUDED.collected, cash_difference = EXCLUDED.cash_difference, km = EXCLUDED.km, refreshed_at = now()`.execute(tx.db);
      return Number(r.numAffectedRows ?? 0);
    });
  }
}
