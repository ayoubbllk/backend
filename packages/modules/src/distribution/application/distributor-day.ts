import { Injectable } from '@nestjs/common';
import type { Distribution } from '@erp/contracts';
import { AppError, Money, Quantity, type RequestContext, requireUserId } from '@erp/kernel';
import type { DB } from '@erp/db';
import { sql, type Transaction } from 'kysely';
import { notFound, type TxContext, UnitOfWork } from '../../platform';
import { Deliveries } from './deliveries';
import { deviceTime, pointInRoute } from './device-time';

type Db = Transaction<DB>;

/** Fuseau des tournées : « aujourd'hui » est la date en Algérie, pas en UTC. */
const TODAY = sql<string>`(now() AT TIME ZONE 'Africa/Algiers')::date`;

interface RouteRow {
  id: string;
  status: string;
  started_at: Date | null;
  ended_at: Date | null;
}

/**
 * Journée du distributeur dans l'application mobile : sa tournée, les arrêts chez
 * les clients, les événements et les positions GPS, le stock de son camion.
 *
 * Le distributeur est retrouvé à partir du compte connecté (fonction V028, l'API
 * ne lit pas les données RH). Chaque route vérifie que la tournée est la sienne :
 * une tournée d'un autre distributeur répond 404, comme une tournée inexistante.
 *
 * Les envois peuvent être rejoués (réseau coupé) : une action déjà faite répond
 * OK sans rien changer, un point GPS ou un événement déjà reçu est ignoré.
 */
@Injectable()
export class DistributorDay {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly deliveries: Deliveries,
  ) {}

  today(ctx: RequestContext): Promise<Distribution.MyRoute> {
    return this.uow.read(ctx, async (db) => {
      const distributorId = await this.distributorId(db, ctx);
      const route =
        (await this.unfinished(db, distributorId)) ??
        (await db
          .selectFrom('distribution.routes')
          .select('id')
          .where('distributor_id', '=', distributorId)
          .where('planned_date', '=', TODAY)
          .where('status', '<>', 'CANCELLED')
          .orderBy('id')
          .executeTakeFirst());
      if (!route) throw notFound('route');
      return this.view(db, route.id);
    });
  }

  /**
   * Tournée démarrée un jour passé et pas encore terminée : elle reste la tournée
   * du distributeur (après minuit aussi) jusqu'à ce qu'il la termine.
   */
  private unfinished(db: Db, distributorId: string): Promise<{ id: string } | undefined> {
    return db
      .selectFrom('distribution.routes')
      .select('id')
      .where('distributor_id', '=', distributorId)
      .where('status', '=', 'IN_PROGRESS')
      .where('planned_date', '<', TODAY)
      .orderBy('planned_date')
      .orderBy('id')
      .executeTakeFirst();
  }

  route(ctx: RequestContext, routeId: string): Promise<Distribution.MyRoute> {
    return this.uow.read(ctx, async (db) => {
      await this.ownRoute(db, ctx, routeId, false);
      return this.view(db, routeId);
    });
  }

  async start(ctx: RequestContext, routeId: string, body: Distribution.StartRouteBody): Promise<Distribution.MyRoute> {
    await this.uow.run(ctx, { reason: 'Démarrage de tournée' }, async (tx) => {
      const route = await this.ownRoute(tx.db, ctx, routeId, true);
      if (route.status === 'IN_PROGRESS') return; // déjà démarrée : renvoi
      if (route.status !== 'LOADED') {
        throw new AppError('INVALID_TRANSITION', 'Le chargement du camion doit être validé avant le départ', { status: route.status });
      }
      const at = deviceTime(body.occurredAt, new Date());
      await tx.db.updateTable('distribution.routes').set({ status: 'IN_PROGRESS', started_at: at }).where('id', '=', routeId).execute();
      await this.event(tx, routeId, 'START', at, body.location);
    });
    return this.route(ctx, routeId);
  }

  async arrive(ctx: RequestContext, stopId: string, body: Distribution.ArriveStopBody): Promise<void> {
    await this.uow.run(ctx, {}, async (tx) => {
      const stop = await this.ownStop(tx, ctx, stopId);
      if (stop.status === 'ARRIVED') return;
      if (stop.status !== 'PENDING') throw new AppError('INVALID_TRANSITION', 'Arrêt déjà terminé', { status: stop.status });
      const at = deviceTime(body.occurredAt, new Date());
      await tx.db.updateTable('distribution.route_stops').set({ status: 'ARRIVED', arrived_at: at }).where('id', '=', stopId).execute();
      await this.event(tx, stop.route_id, 'STOP_ARRIVAL', at, body.location, { stopId });
    });
  }

  async complete(ctx: RequestContext, stopId: string, body: Distribution.CompleteStopBody): Promise<void> {
    await this.uow.run(ctx, {}, async (tx) => {
      const stop = await this.ownStop(tx, ctx, stopId);
      if (stop.status === body.outcome) return;
      if (stop.status !== 'PENDING' && stop.status !== 'ARRIVED') {
        throw new AppError('INVALID_TRANSITION', 'Arrêt déjà terminé', { status: stop.status });
      }
      if (body.outcome === 'DONE') {
        const pending = await this.deliveries.pendingCount(tx, stopId);
        if (pending > 0) {
          throw new AppError('INVALID_TRANSITION', 'Confirmer ou déclarer en échec les livraisons de l’arrêt', { pendingDeliveries: pending });
        }
      } else {
        // Une vente a déjà été faite à cet arrêt : la visite a réussi, pas d'échec possible.
        const sold = await tx.db.selectFrom('distribution.field_sales').select('order_id').where('stop_id', '=', stopId).executeTakeFirst();
        if (sold) {
          throw new AppError('BUSINESS_RULE_VIOLATED', 'Une vente a été faite à cet arrêt : terminez la visite au lieu de déclarer un échec', { orderId: sold.order_id });
        }
        // Échec ou report : les commandes non remises reviennent « prêtes » pour une autre tournée.
        await this.deliveries.failPending(tx, stopId, body.failureReason ?? 'SKIPPED');
      }
      let at = deviceTime(body.occurredAt, new Date());
      // Départ jamais avant l'arrivée (ck_route_stops_dates).
      if (stop.arrived_at && at < stop.arrived_at) at = stop.arrived_at;
      await tx.db
        .updateTable('distribution.route_stops')
        .set({
          status: body.outcome,
          departed_at: at,
          // Fait sans « arrivée » envoyée (oubli, hors ligne) : arrivée = départ.
          ...(body.outcome === 'DONE' && !stop.arrived_at ? { arrived_at: at } : {}),
        })
        .where('id', '=', stopId)
        .execute();
      await this.event(tx, stop.route_id, 'STOP_DEPARTURE', at, body.location, {
        stopId,
        outcome: body.outcome,
        ...(body.failureReason ? { failureReason: body.failureReason } : {}),
        ...(body.note ? { note: body.note } : {}),
      });
    });
  }

  async events(ctx: RequestContext, routeId: string, body: Distribution.RouteEventsBody): Promise<void> {
    await this.uow.run(ctx, {}, async (tx) => {
      const route = await this.ownRoute(tx.db, ctx, routeId, false);
      if (route.status !== 'IN_PROGRESS') throw new AppError('INVALID_TRANSITION', 'Tournée non démarrée', { status: route.status });
      const now = new Date();
      for (const e of body.events) await this.event(tx, routeId, e.type, deviceTime(e.occurredAt, now), e.location);
    });
  }

  async positions(ctx: RequestContext, routeId: string, body: Distribution.PositionsBody): Promise<Distribution.PositionsResult> {
    return this.uow.run(ctx, {}, async (tx) => {
      const route = await this.ownRoute(tx.db, ctx, routeId, false);
      // Points envoyés après la fin (réseau revenu) : acceptés s'ils datent de la tournée.
      if (!route.started_at || !['IN_PROGRESS', 'SUBMITTED', 'RECONCILED'].includes(route.status)) {
        throw new AppError('INVALID_TRANSITION', 'Tournée non démarrée', { status: route.status });
      }
      const distributorId = await this.distributorId(tx.db, ctx);
      const now = new Date();
      const points = body.points.filter((p) => pointInRoute(new Date(p.recordedAt), route.started_at!, route.ended_at, now));
      if (points.length === 0) return { accepted: 0, ignored: body.points.length };

      const inserted = await tx.db
        .insertInto('tracking.gps_positions')
        .values(
          points.map((p) => ({
            route_id: routeId,
            distributor_id: distributorId,
            recorded_at: new Date(p.recordedAt),
            position: sql<string>`ST_SetSRID(ST_MakePoint(${p.lng}, ${p.lat}), 4326)::geography`,
            accuracy_m: p.accuracyM,
            speed_kmh: p.speedKmh ?? null,
            battery: p.battery ?? null,
          })),
        )
        // Lot renvoyé après une coupure : un point déjà reçu (même tournée, même heure) est ignoré.
        .onConflict((oc) => oc.columns(['route_id', 'recorded_at']).doNothing())
        .returning('id')
        .execute();
      return { accepted: inserted.length, ignored: body.points.length - inserted.length };
    });
  }

  vehicleStock(ctx: RequestContext): Promise<Distribution.VehicleStockLine[]> {
    return this.uow.read(ctx, async (db) => {
      const distributorId = await this.distributorId(db, ctx);
      const open = await this.unfinished(db, distributorId);
      const vehicle = await db
        .selectFrom('distribution.routes as r')
        .innerJoin('distribution.vehicles as v', 'v.id', 'r.vehicle_id')
        .select('v.stock_location_id')
        .where('r.distributor_id', '=', distributorId)
        .$if(!!open, (q) => q.where('r.id', '=', open!.id))
        .$if(!open, (q) => q.where('r.planned_date', '=', TODAY))
        .where('r.status', '<>', 'CANCELLED')
        .orderBy('r.id')
        .executeTakeFirst();
      if (!vehicle) throw notFound('route');
      const rows = await db
        .selectFrom('inventory.stock_balances as b')
        .innerJoin('catalog.product_variants as pv', 'pv.id', 'b.variant_id')
        .innerJoin('catalog.products as p', 'p.id', 'pv.product_id')
        // Nom dans la langue de l'application, sinon en français, sinon le code produit.
        .leftJoin('catalog.product_translations as t', (join) => join.onRef('t.product_id', '=', 'p.id').on('t.locale', '=', ctx.locale))
        .leftJoin('catalog.product_translations as tf', (join) => join.onRef('tf.product_id', '=', 'p.id').on('tf.locale', '=', 'fr'))
        .select([
          'b.variant_id',
          'pv.sku',
          sql<string>`coalesce(t.name, tf.name, p.code)`.as('name'),
          sql<string>`sum(b.on_hand)`.as('on_hand'),
          sql<string>`sum(b.reserved)`.as('reserved'),
        ])
        .where('b.location_id', '=', vehicle.stock_location_id)
        .groupBy(['b.variant_id', 'pv.sku', 't.name', 'tf.name', 'p.code'])
        .having(sql`sum(b.on_hand)`, '>', 0)
        .orderBy(sql`3`)
        .execute();
      return rows.map((r) => ({
        variantId: r.variant_id,
        sku: r.sku,
        productName: r.name,
        onHand: Quantity.of(r.on_hand).toString(),
        reserved: Quantity.of(r.reserved).toString(),
        available: Quantity.of(r.on_hand).sub(Quantity.of(r.reserved)).toString(),
      }));
    });
  }

  /** Profil distributeur ACTIF du compte connecté ; sinon 403. */
  private async distributorId(db: Db, ctx: RequestContext): Promise<string> {
    const userId = requireUserId(ctx);
    const { rows } = await sql<{ id: string | null }>`SELECT distribution.distributor_of_user(${userId}) AS id`.execute(db);
    const id = rows[0]?.id;
    if (!id) throw new AppError('FORBIDDEN', 'Ce compte n’est pas un distributeur actif');
    return id;
  }

  /** Tournée du distributeur connecté (RLS : sa société et ses agences), sinon 404. */
  private async ownRoute(db: Db, ctx: RequestContext, routeId: string, lock: boolean): Promise<RouteRow> {
    const distributorId = await this.distributorId(db, ctx);
    let q = db
      .selectFrom('distribution.routes')
      .select(['id', 'status', 'started_at', 'ended_at'])
      .where('id', '=', routeId)
      .where('distributor_id', '=', distributorId);
    if (lock) q = q.forUpdate();
    const route = await q.executeTakeFirst();
    if (!route) throw notFound('route');
    return route;
  }

  /** Arrêt d'une tournée EN COURS du distributeur connecté, verrouillé. */
  private async ownStop(tx: TxContext, ctx: RequestContext, stopId: string) {
    const distributorId = await this.distributorId(tx.db, ctx);
    const stop = await tx.db
      .selectFrom('distribution.route_stops as s')
      .innerJoin('distribution.routes as r', 'r.id', 's.route_id')
      .select(['s.id', 's.route_id', 's.status', 's.arrived_at', 'r.status as route_status'])
      .where('s.id', '=', stopId)
      .where('r.distributor_id', '=', distributorId)
      .forUpdate('s')
      .executeTakeFirst();
    if (!stop) throw notFound('route_stop');
    if (stop.route_status !== 'IN_PROGRESS') {
      throw new AppError('INVALID_TRANSITION', 'Tournée non démarrée', { status: stop.route_status });
    }
    return stop;
  }

  private async event(
    tx: TxContext,
    routeId: string,
    type: string,
    at: Date,
    location: Distribution.GeoPoint | undefined,
    payload?: Record<string, unknown>,
  ): Promise<void> {
    await tx.db
      .insertInto('tracking.route_events')
      .values({
        route_id: routeId,
        type,
        occurred_at: at,
        position: location ? sql<string>`ST_SetSRID(ST_MakePoint(${location.lng}, ${location.lat}), 4326)::geography` : null,
        payload: payload ? JSON.stringify(payload) : null,
      })
      // Événement renvoyé (même tournée, type et heure) : ignoré.
      .onConflict((oc) => oc.columns(['route_id', 'type', 'occurred_at']).doNothing())
      .execute();
  }

  private async view(db: Db, routeId: string): Promise<Distribution.MyRoute> {
    const route = await db
      .selectFrom('distribution.routes as r')
      .innerJoin('distribution.vehicles as v', 'v.id', 'r.vehicle_id')
      .leftJoin('distribution.zones as z', 'z.id', 'r.zone_id')
      .select(['r.id', 'r.number', 'r.planned_date', 'r.status', 'r.started_at', 'r.ended_at', 'v.id as vehicle_id', 'v.plate', 'v.model', 'z.name as zone_name'])
      .where('r.id', '=', routeId)
      .executeTakeFirstOrThrow();
    const stops = await db
      .selectFrom('distribution.route_stops as s')
      .leftJoin('sales.customers as c', 'c.id', 's.customer_id')
      // Adresse de l'arrêt, sinon l'adresse par défaut du client (visites).
      .leftJoin('sales.customer_addresses as a', (join) =>
        join.on((eb) =>
          eb.or([
            eb('a.id', '=', eb.ref('s.address_id')),
            eb.and([
              eb('s.address_id', 'is', null),
              eb('a.customer_id', '=', eb.ref('s.customer_id')),
              eb('a.is_default', '=', true),
            ]),
          ]),
        ),
      )
      .select([
        's.id',
        's.seq',
        's.stop_type',
        's.status',
        's.planned_time',
        's.arrived_at',
        's.departed_at',
        'c.id as customer_id',
        'c.display_name',
        'c.phone as customer_phone',
        'a.id as address_id',
        'a.address_line',
        'a.commune',
        'a.wilaya_code',
        'a.phone as address_phone',
        sql<number | null>`ST_Y(a.geo::geometry)`.as('lat'),
        sql<number | null>`ST_X(a.geo::geometry)`.as('lng'),
      ])
      .where('s.route_id', '=', routeId)
      .orderBy('s.seq')
      .execute();
    const deliveries = await this.stopDeliveries(db, routeId);
    // Ventes directes par arrêt : une visite avec vente ne peut plus être déclarée en échec.
    const salesRows = await db
      .selectFrom('distribution.field_sales')
      .select(['stop_id', sql<number>`count(*)::int`.as('n')])
      .where('route_id', '=', routeId)
      .where('stop_id', 'is not', null)
      .groupBy('stop_id')
      .execute();
    const salesByStop = new Map(salesRows.map((r) => [r.stop_id!, Number(r.n)]));
    return {
      id: route.id,
      number: route.number,
      plannedDate: route.planned_date,
      status: route.status as Distribution.MyRoute['status'],
      startedAt: route.started_at?.toISOString() ?? null,
      endedAt: route.ended_at?.toISOString() ?? null,
      vehicle: { id: route.vehicle_id, plate: route.plate, model: route.model },
      zoneName: route.zone_name,
      stops: stops.map((s) => ({
        id: s.id,
        seq: s.seq,
        type: s.stop_type as Distribution.RouteStop['type'],
        status: s.status as Distribution.RouteStop['status'],
        plannedTime: s.planned_time,
        arrivedAt: s.arrived_at?.toISOString() ?? null,
        departedAt: s.departed_at?.toISOString() ?? null,
        customer: s.customer_id ? { id: s.customer_id, name: s.display_name!, phone: s.customer_phone } : null,
        address: s.address_id
          ? {
              line: s.address_line!,
              commune: s.commune!,
              wilayaCode: s.wilaya_code!,
              phone: s.address_phone,
              location: s.lat !== null && s.lng !== null ? { lat: s.lat, lng: s.lng } : null,
            }
          : null,
        deliveries: deliveries.get(s.id) ?? [],
        salesCount: salesByStop.get(s.id) ?? 0,
      })),
    };
  }

  /** Commandes à livrer, par arrêt, avec leurs lignes (une requête pour toute la tournée). */
  private async stopDeliveries(db: Db, routeId: string): Promise<Map<string, Distribution.StopDelivery[]>> {
    const rows = await db
      .selectFrom('distribution.delivery_assignments as da')
      .innerJoin('sales.orders as o', 'o.id', 'da.order_id')
      .select([
        'da.id',
        'da.stop_id',
        'da.status',
        'da.failure_reason',
        'o.id as order_id',
        'o.number',
        'o.payment_status',
        'o.grand_total',
        sql<string>`(SELECT coalesce(sum(a.amount), 0) FROM finance.payment_allocations a
                     JOIN finance.payments p ON p.id = a.payment_id
                     WHERE a.order_id = o.id AND p.status = 'CONFIRMED')`.as('paid'),
      ])
      .where('da.route_id', '=', routeId)
      .where('da.status', '<>', 'CANCELLED')
      .orderBy('da.id')
      .execute();
    if (rows.length === 0) return new Map();
    const lines = await db
      .selectFrom('sales.order_lines')
      .select(['id', 'order_id', 'variant_id', 'sku_snapshot', 'name_snapshot', 'quantity', 'unit_price', 'line_total'])
      .where('order_id', 'in', rows.map((r) => r.order_id))
      .orderBy('order_id')
      .orderBy('line_no')
      .execute();
    const out = new Map<string, Distribution.StopDelivery[]>();
    for (const r of rows) {
      const list = out.get(r.stop_id) ?? [];
      list.push({
        id: r.id,
        status: r.status as Distribution.StopDelivery['status'],
        failureReason: r.failure_reason,
        orderId: r.order_id,
        orderNumber: r.number,
        paymentStatus: r.payment_status,
        grandTotal: Money.of(r.grand_total).toString(),
        alreadyPaid: Money.of(r.paid).toString(),
        lines: lines
          .filter((l) => l.order_id === r.order_id)
          .map((l) => ({
            orderLineId: l.id,
            variantId: l.variant_id,
            sku: l.sku_snapshot,
            productName: l.name_snapshot,
            quantity: Quantity.of(l.quantity).toString(),
            unitPrice: Money.of(l.unit_price).toString(),
            lineTotal: Money.of(l.line_total).toString(),
          })),
      });
      out.set(r.stop_id, list);
    }
    return out;
  }
}
