import { Injectable } from '@nestjs/common';
import type { Distribution } from '@erp/contracts';
import { AppError, Decimal, Money, Quantity, type RequestContext, requireUserId } from '@erp/kernel';
import { sql } from 'kysely';
import { FinanceApi } from '../../finance';
import { InventoryApi } from '../../inventory';
import { assertAllowed, decodeCursor, DocumentNumbering, encodeCursor, notFound, type TxContext, UnitOfWork } from '../../platform';
import { SalesApi } from '../../sales';

type Status = Distribution.RouteSummary['status'];

/**
 * Tournées (cadrage §5.7 et §7.2) : planification (distributeur, véhicule, zone, jour),
 * arrêts et livraisons de commandes existantes (aucune vente créée), chargement du
 * véhicule (marchandise libre + marchandise réservée des commandes, la réservation suit),
 * départ, livraison (sortie DELIVERY depuis le véhicule, encaissement éventuel au
 * portefeuille) ou échec (commande revenue « prête »), déchargement, clôture : la base
 * calcule Chargé + Retours = Vendu + Livré + Casse + Déchargé + Restant et l'argent
 * attendu ; validation par une autre personne (routes.reconcile, contrainte ck_reco_sod),
 * écarts de stock et d'argent comptabilisés, espèces versées au coffre de l'agence.
 */
@Injectable()
export class Routes {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly numbering: DocumentNumbering,
    private readonly inventory: InventoryApi,
    private readonly finance: FinanceApi,
    private readonly sales: SalesApi,
  ) {}

  list(ctx: RequestContext, query: Distribution.RouteListQuery): Promise<{ items: Distribution.RouteSummary[]; nextCursor: string | null }> {
    const branches = ctx.grants.branchesFor('distribution.read');
    return this.uow.read(ctx, async (db) => {
      if (branches !== '*' && branches.length === 0) return { items: [], nextCursor: null };
      const after = decodeCursor(query.cursor, 2);
      const rows = await sql<{ id: string; planned_date: string }>`
        SELECT r.id, r.planned_date::text FROM distribution.routes r
        WHERE true
          ${branches === '*' ? sql`` : sql`AND r.branch_id = ANY(${branches}::uuid[])`}
          ${query.status ? sql`AND r.status = ${query.status}` : sql``}
          ${query.from ? sql`AND r.planned_date >= ${query.from}::date` : sql``}
          ${query.to ? sql`AND r.planned_date <= ${query.to}::date` : sql``}
          ${after ? sql`AND (r.planned_date, r.id) < (${after[0]}::date, ${after[1]}::uuid)` : sql``}
        ORDER BY r.planned_date DESC, r.id DESC
        LIMIT ${query.limit + 1}`.execute(db);
      const page = rows.rows.slice(0, query.limit);
      const items = await this.summaries({ db }, page.map((r) => r.id));
      const last = page[page.length - 1];
      return { items, nextCursor: rows.rows.length > query.limit && last ? encodeCursor([last.planned_date, last.id]) : null };
    });
  }

  get(ctx: RequestContext, id: string): Promise<Distribution.RouteDetail> {
    return this.uow.read(ctx, async (db) => {
      const detail = await this.detail({ db }, id);
      if (!ctx.grants.allows('distribution.read', { branchId: detail.branchId })) throw notFound('route');
      return detail;
    });
  }

  create(ctx: RequestContext, body: Distribution.CreateRouteBody): Promise<Distribution.RouteDetail> {
    return this.uow.run(ctx, { reason: 'Planification d’une tournée' }, async (tx) => {
      const vehicle = await tx.db.selectFrom('distribution.vehicles').select(['id', 'branch_id', 'status', 'plate']).where('id', '=', body.vehicleId).executeTakeFirst();
      if (!vehicle) throw new AppError('INVALID_REFERENCE', undefined, { field: 'vehicleId' });
      assertAllowed(ctx, 'distribution.plan', { branchId: vehicle.branch_id });
      if (vehicle.status !== 'ACTIVE') throw new AppError('BUSINESS_RULE_VIOLATED', 'Véhicule en maintenance ou hors service');
      const distributor = await tx.db.selectFrom('distribution.distributors').select(['id', 'status']).where('id', '=', body.distributorId).executeTakeFirst();
      if (!distributor || distributor.status !== 'ACTIVE') throw new AppError('INVALID_REFERENCE', 'Distributeur inactif ou inconnu', { field: 'distributorId' });
      if (body.plannedDate < new Date().toISOString().slice(0, 10)) throw new AppError('BUSINESS_RULE_VIOLATED', 'Une tournée se planifie aujourd’hui ou plus tard');
      const busy = await sql<{ number: string; vehicle: boolean }>`
        SELECT number, vehicle_id = ${vehicle.id}::uuid AS vehicle FROM distribution.routes
        WHERE planned_date = ${body.plannedDate}::date AND status <> 'CANCELLED' AND (vehicle_id = ${vehicle.id}::uuid OR distributor_id = ${distributor.id}::uuid) LIMIT 1`.execute(tx.db);
      if (busy.rows[0]) throw new AppError('CONFLICT', `${busy.rows[0].vehicle ? 'Véhicule' : 'Distributeur'} déjà affecté à la tournée ${busy.rows[0].number} ce jour-là`);
      const branch = await tx.db.selectFrom('core.branches').select('code').where('id', '=', vehicle.branch_id).executeTakeFirstOrThrow();
      const number = await this.numbering.next(tx, 'ROUTE', branch.code);
      const row = await tx.db
        .insertInto('distribution.routes')
        .values({ company_id: ctx.companyId!, branch_id: vehicle.branch_id, number, distributor_id: distributor.id, vehicle_id: vehicle.id, zone_id: body.zoneId ?? null, planned_date: body.plannedDate })
        .returning('id')
        .executeTakeFirstOrThrow();
      return this.detail(tx, row.id);
    });
  }

  /** Arrêt : livraison d'une commande confirmée de l'agence, ou visite / enlèvement chez un client. */
  addStop(ctx: RequestContext, id: string, body: Distribution.AddStopBody): Promise<Distribution.RouteDetail> {
    return this.uow.run(ctx, { reason: 'Ajout d’un arrêt' }, async (tx) => {
      const route = await this.lock(tx, id, body.type === 'DELIVERY' ? ['PLANNED'] : ['PLANNED', 'LOADED', 'IN_PROGRESS']);
      assertAllowed(ctx, 'distribution.plan', { branchId: route.branch_id });
      let customerId = body.customerId ?? null;
      let addressId: string | null = null;
      let order: Awaited<ReturnType<SalesApi['deliverableOrder']>> | null = null;
      if (body.type === 'DELIVERY') {
        order = await this.sales.deliverableOrder(tx, body.orderId!);
        if (order.branch_id !== route.branch_id) throw new AppError('BUSINESS_RULE_VIOLATED', 'Commande d’une autre agence');
        const assigned = await tx.db.selectFrom('distribution.delivery_assignments').select('id').where('order_id', '=', order.id).where('status', 'in', ['ASSIGNED', 'DELIVERED']).executeTakeFirst();
        if (assigned) throw new AppError('CONFLICT', 'Commande déjà affectée à une tournée');
        customerId = order.customer_id;
        const snapshot = order.shipping_snapshot as { addressId?: string } | null;
        addressId = snapshot?.addressId ?? null;
      }
      // Visite / enlèvement : adresse choisie pour cet arrêt (doit être une adresse du client).
      if (body.type !== 'DELIVERY' && body.addressId) {
        const own = await tx.db.selectFrom('sales.customer_addresses').select('id').where('id', '=', body.addressId).where('customer_id', '=', customerId!).executeTakeFirst();
        if (!own) throw new AppError('INVALID_REFERENCE', 'Adresse inconnue pour ce client', { field: 'addressId' });
        addressId = own.id;
      }
      const next = await sql<{ seq: number }>`SELECT coalesce(max(seq), 0)::int + 1 AS seq FROM distribution.route_stops WHERE route_id = ${id}::uuid`.execute(tx.db);
      const stop = await tx.db
        .insertInto('distribution.route_stops')
        .values({ route_id: id, seq: next.rows[0]!.seq, customer_id: customerId, address_id: addressId, stop_type: body.type, planned_time: body.plannedTime ?? null })
        .returning('id')
        .executeTakeFirstOrThrow();
      if (order) await tx.db.insertInto('distribution.delivery_assignments').values({ route_id: id, stop_id: stop.id, order_id: order.id }).execute();
      return this.detail(tx, id);
    });
  }

  removeStop(ctx: RequestContext, id: string, stopId: string): Promise<Distribution.RouteDetail> {
    return this.uow.run(ctx, { reason: 'Retrait d’un arrêt' }, async (tx) => {
      const route = await this.lock(tx, id, ['PLANNED']);
      assertAllowed(ctx, 'distribution.plan', { branchId: route.branch_id });
      await tx.db.deleteFrom('distribution.delivery_assignments').where('stop_id', '=', stopId).where('route_id', '=', id).execute();
      const deleted = await tx.db.deleteFrom('distribution.route_stops').where('id', '=', stopId).where('route_id', '=', id).executeTakeFirst();
      if (Number(deleted.numDeletedRows) === 0) throw notFound('route_stop');
      return this.detail(tx, id);
    });
  }

  /**
   * Chargement exécuté en une fois : marchandise libre pour la vente directe (lignes)
   * depuis le dépôt ou le magasin, et marchandise réservée des commandes à livrer
   * (la réservation suit dans le véhicule). Tournée LOADED.
   */
  load(ctx: RequestContext, id: string, body: Distribution.LoadBody): Promise<Distribution.RouteDetail> {
    return this.uow.run(ctx, { reason: 'Chargement du véhicule' }, async (tx) => {
      const route = await this.lock(tx, id, ['PLANNED', 'LOADED']);
      assertAllowed(ctx, 'distribution.plan', { branchId: route.branch_id });
      const from = await tx.db.selectFrom('inventory.stock_locations').select(['id', 'type', 'branch_id', 'status']).where('id', '=', body.fromLocationId).executeTakeFirst();
      if (!from || from.status !== 'ACTIVE' || !['WAREHOUSE', 'STORE'].includes(from.type) || from.branch_id !== route.branch_id) {
        throw new AppError('INVALID_REFERENCE', 'Chargement depuis un dépôt ou un magasin actif de l’agence', { field: 'fromLocationId' });
      }
      const orderLines = await this.assignedOrderLines(tx, id);
      if (!body.lines.length && !orderLines.length) throw new AppError('BUSINESS_RULE_VIOLATED', 'Rien à charger : ajoutez des articles ou des livraisons');
      const transferId = await this.inventory.draftVehicleTransfer(tx, {
        type: 'VEHICLE_LOAD',
        number: await this.numbering.next(tx, 'STOCK_TRANSFER', route.branch_code),
        from: from.id,
        to: route.vehicle_location_id,
        lines: body.lines,
      });
      await this.inventory.completeVehicleTransfer(tx, transferId);
      await this.inventory.moveReserved(tx, { orderLineIds: orderLines, to: route.vehicle_location_id, reason: 'LOAD', sourceId: transferId });
      await tx.db.insertInto('distribution.loads').values({ route_id: id, transfer_id: transferId, type: 'LOAD', status: 'VALIDATED', validated_by: requireUserId(ctx) }).execute();
      if (route.status === 'PLANNED') await tx.db.updateTable('distribution.routes').set({ status: 'LOADED' }).where('id', '=', id).execute();
      return this.detail(tx, id);
    });
  }

  act(ctx: RequestContext, id: string, action: 'start' | 'cancel', reason?: string): Promise<Distribution.RouteDetail> {
    return this.uow.run(ctx, { reason: reason ?? `Tournée : ${action}` }, async (tx) => {
      if (action === 'start') {
        const route = await this.lock(tx, id, ['LOADED']);
        this.assertExecute(ctx, route.branch_id);
        await tx.db.updateTable('distribution.routes').set({ status: 'IN_PROGRESS', started_at: sql`now()` }).where('id', '=', id).execute();
        for (const orderId of await this.assignedOrders(tx, id, 'ASSIGNED')) await this.sales.setDeliveryStatus(tx, orderId, 'OUT_FOR_DELIVERY');
        await tx.db.insertInto('tracking.route_events').values({ route_id: id, type: 'START', occurred_at: sql`now()` }).execute();
      } else {
        const route = await this.lock(tx, id, ['PLANNED']);
        assertAllowed(ctx, 'distribution.plan', { branchId: route.branch_id });
        if (!reason) throw new AppError('VALIDATION_FAILED', undefined, { errors: [{ path: 'body.reason', message: 'Motif obligatoire', code: 'invalid' }] });
        await tx.db.updateTable('distribution.delivery_assignments').set({ status: 'CANCELLED' }).where('route_id', '=', id).where('status', '=', 'ASSIGNED').execute();
        await tx.db.updateTable('distribution.routes').set({ status: 'CANCELLED' }).where('id', '=', id).execute();
      }
      return this.detail(tx, id);
    });
  }

  /** Issue d'une livraison : livrée (sortie depuis le véhicule, encaissement éventuel) ou échouée. */
  deliveryOutcome(ctx: RequestContext, id: string, stopId: string, body: Distribution.DeliveryOutcomeBody): Promise<Distribution.RouteDetail> {
    return this.uow.run(ctx, { reason: body.failureReason ?? 'Livraison effectuée' }, async (tx) => {
      const route = await this.lock(tx, id, ['IN_PROGRESS']);
      if (!ctx.grants.allows('deliveries.execute', { branchId: route.branch_id }) && !ctx.grants.allows('distribution.plan', { branchId: route.branch_id })) throw new AppError('NOT_FOUND');
      const da = await tx.db
        .selectFrom('distribution.delivery_assignments')
        .select(['id', 'order_id', 'status'])
        .where('stop_id', '=', stopId)
        .where('route_id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (!da) throw notFound('delivery');
      if (da.status !== 'ASSIGNED') throw new AppError('INVALID_TRANSITION', undefined, { status: da.status });
      if (body.outcome === 'FAILED') {
        await tx.db.updateTable('distribution.delivery_assignments').set({ status: 'FAILED', failure_reason: body.failureReason! }).where('id', '=', da.id).execute();
        await tx.db.updateTable('distribution.route_stops').set({ status: 'FAILED', departed_at: sql`now()` }).where('id', '=', stopId).execute();
        await this.sales.setDeliveryStatus(tx, da.order_id, 'READY');
        return this.detail(tx, id);
      }
      const order = await tx.db.selectFrom('sales.orders').select(['id', 'customer_id', 'grand_total']).where('id', '=', da.order_id).executeTakeFirstOrThrow();
      const lines = await tx.db.selectFrom('sales.order_lines').select('id').where('order_id', '=', da.order_id).execute();
      const costs = await this.inventory.issueReserved(tx, { orderLineIds: lines.map((l) => l.id), sourceType: 'DELIVERY', sourceId: da.id });
      if (costs.size !== lines.length) throw new AppError('RESERVATION_INVALID', 'Marchandise de la commande absente du véhicule');
      await this.sales.markDelivered(tx, da.order_id, costs);
      if (body.collectedCash && Money.of(body.collectedCash).isPositive()) {
        const amount = Money.of(body.collectedCash);
        if (amount.gt(Money.of(order.grand_total))) throw new AppError('BUSINESS_RULE_VIOLATED', 'Encaissement supérieur au montant de la commande');
        const [payment] = await this.finance.recordOrderPayments(tx, {
          orderId: da.order_id,
          customerId: order.customer_id,
          idempotencyBase: `delivery:${da.id}`,
          series: route.branch_code,
          payments: [{ method: 'CASH', amount, cashAccountId: route.wallet_account_id }],
        });
        if (order.customer_id && payment) await this.sales.recordCollection(tx, { orderId: da.order_id, customerId: order.customer_id, paymentId: payment.id, amount });
      }
      await tx.db.updateTable('distribution.delivery_assignments').set({ status: 'DELIVERED', delivered_at: sql`now()` }).where('id', '=', da.id).execute();
      await tx.db.updateTable('distribution.route_stops').set({ status: 'DONE', arrived_at: sql`coalesce(arrived_at, now())`, departed_at: sql`now()` }).where('id', '=', stopId).execute();
      return this.detail(tx, id);
    });
  }

  /** Déchargement : restes vers le dépôt ; la marchandise des livraisons échouées y revient avec sa réservation. */
  unload(ctx: RequestContext, id: string, body: Distribution.UnloadBody): Promise<Distribution.RouteDetail> {
    return this.uow.run(ctx, { reason: 'Déchargement du véhicule' }, async (tx) => {
      const route = await this.lock(tx, id, ['IN_PROGRESS']);
      this.assertExecute(ctx, route.branch_id);
      const to = await tx.db.selectFrom('inventory.stock_locations').select(['id', 'type', 'branch_id', 'status']).where('id', '=', body.toLocationId).executeTakeFirst();
      if (!to || to.status !== 'ACTIVE' || !['WAREHOUSE', 'STORE', 'QUARANTINE'].includes(to.type) || to.branch_id !== route.branch_id) {
        throw new AppError('INVALID_REFERENCE', 'Déchargement vers un dépôt, un magasin ou la quarantaine de l’agence', { field: 'toLocationId' });
      }
      const failed = await sql<{ id: string }>`
        SELECT l.id FROM distribution.delivery_assignments da JOIN sales.order_lines l ON l.order_id = da.order_id
        WHERE da.route_id = ${id}::uuid AND da.status = 'FAILED'`.execute(tx.db);
      if (!body.lines.length && !failed.rows.length) throw new AppError('BUSINESS_RULE_VIOLATED', 'Rien à décharger');
      const transferId = await this.inventory.draftVehicleTransfer(tx, {
        type: 'VEHICLE_UNLOAD',
        number: await this.numbering.next(tx, 'STOCK_TRANSFER', route.branch_code),
        from: route.vehicle_location_id,
        to: to.id,
        lines: body.lines,
      });
      await this.inventory.completeVehicleTransfer(tx, transferId);
      await this.inventory.moveReserved(tx, { orderLineIds: failed.rows.map((r) => r.id), to: to.id, reason: 'UNLOAD', sourceId: transferId });
      await tx.db.insertInto('distribution.loads').values({ route_id: id, transfer_id: transferId, type: 'UNLOAD', status: 'VALIDATED', validated_by: requireUserId(ctx) }).execute();
      return this.detail(tx, id);
    });
  }

  /** Fin de tournée : la base fige le rapprochement de stock et l'argent attendu au portefeuille. */
  submit(ctx: RequestContext, id: string, body: Distribution.SubmitRouteBody): Promise<Distribution.RouteDetail> {
    return this.uow.run(ctx, { reason: 'Clôture de la tournée' }, async (tx) => {
      const route = await this.lock(tx, id, ['IN_PROGRESS']);
      this.assertExecute(ctx, route.branch_id);
      const open = await tx.db.selectFrom('distribution.delivery_assignments').select('id').where('route_id', '=', id).where('status', '=', 'ASSIGNED').executeTakeFirst();
      if (open) throw new AppError('BUSINESS_RULE_VIOLATED', 'Des livraisons ne sont pas clôturées (livrée ou échec)');
      await sql`SELECT distribution.submit_reconciliation(${id}::uuid, ${Money.of(body.cashDeclared).toString()}::numeric, ${requireUserId(ctx)}::uuid)`.execute(tx.db);
      await tx.db.insertInto('tracking.route_events').values({ route_id: id, type: 'END', occurred_at: sql`now()` }).execute();
      return this.detail(tx, id);
    });
  }

  /**
   * Validation de la clôture (autre personne) : restes comptés, écarts de stock du
   * véhicule régularisés, écart d'argent inscrit au portefeuille, espèces déclarées
   * versées au coffre de l'agence. Tournée RECONCILED.
   */
  validate(ctx: RequestContext, id: string, body: Distribution.ValidateReconciliationBody): Promise<Distribution.RouteDetail> {
    const userId = requireUserId(ctx);
    return this.uow.run(ctx, { reason: body.reason }, async (tx) => {
      const route = await this.lock(tx, id, ['SUBMITTED']);
      assertAllowed(ctx, 'routes.reconcile', { branchId: route.branch_id });
      const reco = await tx.db.selectFrom('distribution.reconciliations').select(['id', 'status', 'submitted_by', 'cash_expected', 'cash_declared']).where('route_id', '=', id).forUpdate().executeTakeFirstOrThrow();
      if (reco.status !== 'SUBMITTED') throw new AppError('INVALID_TRANSITION', undefined, { status: reco.status });
      if (reco.submitted_by === userId) throw new AppError('SEGREGATION_OF_DUTIES');
      const lines = await tx.db.selectFrom('distribution.reconciliation_lines').select(['id', 'variant_id', 'remaining_expected']).where('reconciliation_id', '=', reco.id).execute();
      const counted = new Map(body.counted.map((c) => [c.variantId, c.remainingCounted]));
      const surplus: Array<{ variantId: string; batchId: null; quantity: Quantity }> = [];
      const shortage: Array<{ variantId: string; batchId: null; quantity: Quantity }> = [];
      for (const l of lines) {
        const c = counted.get(l.variant_id) ?? l.remaining_expected;
        await tx.db.updateTable('distribution.reconciliation_lines').set({ remaining_counted: c }).where('id', '=', l.id).execute();
        const diff = new Decimal(c).minus(l.remaining_expected);
        if (diff.gt(0)) surplus.push({ variantId: l.variant_id, batchId: null, quantity: Quantity.of(diff) });
        if (diff.lt(0)) shortage.push({ variantId: l.variant_id, batchId: null, quantity: Quantity.of(diff.negated()) });
      }
      const adjustment = await this.inventory.virtualLocation(tx, 'ADJUSTMENT');
      if (surplus.length) await this.inventory.move(tx, { from: adjustment, to: route.vehicle_location_id, reason: 'ADJUSTMENT', sourceType: 'STOCK_ADJUSTMENT', sourceId: reco.id, lines: surplus });
      if (shortage.length) await this.inventory.move(tx, { from: route.vehicle_location_id, to: adjustment, reason: 'ADJUSTMENT', sourceType: 'STOCK_ADJUSTMENT', sourceId: reco.id, lines: shortage });

      const declared = Money.of(reco.cash_declared);
      const difference = declared.sub(Money.of(reco.cash_expected));
      await this.finance.recordDifference(tx, { accountId: route.wallet_account_id, difference, sourceType: 'ROUTE', sourceId: id });
      if (declared.isPositive()) {
        const safe = await this.finance.branchSafe(tx, route.branch_id);
        await this.finance.transfer(tx, { from: route.wallet_account_id, to: safe, amount: declared, sourceType: 'ROUTE', sourceId: id });
      }
      await tx.db.updateTable('distribution.reconciliations').set({ status: 'VALIDATED', validated_by: userId, validated_at: sql`now()` }).where('id', '=', reco.id).execute();
      await tx.db.updateTable('distribution.routes').set({ status: 'RECONCILED' }).where('id', '=', id).execute();
      return this.detail(tx, id);
    });
  }

  private assertExecute(ctx: RequestContext, branchId: string) {
    if (!ctx.grants.allows('routes.execute', { branchId }) && !ctx.grants.allows('distribution.plan', { branchId })) throw new AppError('NOT_FOUND');
  }

  private async assignedOrderLines(tx: TxContext, routeId: string): Promise<string[]> {
    const rows = await sql<{ id: string }>`
      SELECT l.id FROM distribution.delivery_assignments da JOIN sales.order_lines l ON l.order_id = da.order_id
      WHERE da.route_id = ${routeId}::uuid AND da.status = 'ASSIGNED'`.execute(tx.db);
    return rows.rows.map((r) => r.id);
  }

  private async assignedOrders(tx: TxContext, routeId: string, status: string): Promise<string[]> {
    const rows = await tx.db.selectFrom('distribution.delivery_assignments').select('order_id').where('route_id', '=', routeId).where('status', '=', status).execute();
    return rows.map((r) => r.order_id);
  }

  private async lock(tx: TxContext, id: string, allowed: Status[]) {
    const r = await sql<{ id: string; status: Status; branch_id: string; branch_code: string; vehicle_location_id: string; wallet_account_id: string }>`
      SELECT r.id, r.status, r.branch_id, b.code AS branch_code, v.stock_location_id AS vehicle_location_id, d.wallet_account_id
      FROM distribution.routes r JOIN core.branches b ON b.id = r.branch_id
      JOIN distribution.vehicles v ON v.id = r.vehicle_id JOIN distribution.distributors d ON d.id = r.distributor_id
      WHERE r.id = ${id}::uuid FOR UPDATE OF r`.execute(tx.db);
    const row = r.rows[0];
    if (!row) throw notFound('route');
    if (!allowed.includes(row.status)) throw new AppError('INVALID_TRANSITION', undefined, { status: row.status });
    return row;
  }

  private async summaries(tx: Pick<TxContext, 'db'>, ids: string[]): Promise<Distribution.RouteSummary[]> {
    if (!ids.length) return [];
    const rows = await sql<{
      id: string; number: string; status: Status; planned_date: string; branch_id: string; branch_name: string; distributor_id: string; distributor_name: string; vehicle_id: string;
      plate: string; zone_name: string | null; stops: number; done: number; deliveries: number; delivered: number; started_at: Date | null; ended_at: Date | null; cash_diff: string | null;
    }>`
      SELECT r.id, r.number, r.status, r.planned_date::text, r.branch_id, b.name AS branch_name, r.distributor_id, regexp_replace(a.name, '^Portefeuille\\s+', '') AS distributor_name,
             r.vehicle_id, v.plate, z.name AS zone_name,
             (SELECT count(*)::int FROM distribution.route_stops s WHERE s.route_id = r.id) AS stops,
             (SELECT count(*)::int FROM distribution.route_stops s WHERE s.route_id = r.id AND s.status IN ('DONE','FAILED','SKIPPED')) AS done,
             (SELECT count(*)::int FROM distribution.delivery_assignments da WHERE da.route_id = r.id AND da.status <> 'CANCELLED') AS deliveries,
             (SELECT count(*)::int FROM distribution.delivery_assignments da WHERE da.route_id = r.id AND da.status = 'DELIVERED') AS delivered,
             r.started_at, r.ended_at, (SELECT rc.cash_difference::text FROM distribution.reconciliations rc WHERE rc.route_id = r.id) AS cash_diff
      FROM distribution.routes r
      JOIN core.branches b ON b.id = r.branch_id
      JOIN distribution.vehicles v ON v.id = r.vehicle_id
      JOIN distribution.distributors d ON d.id = r.distributor_id
      JOIN finance.cash_accounts a ON a.id = d.wallet_account_id
      LEFT JOIN distribution.zones z ON z.id = r.zone_id
      WHERE r.id = ANY(${ids}::uuid[])`.execute(tx.db);
    const order = new Map(ids.map((id, i) => [id, i]));
    return rows.rows
      .sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0))
      .map((r) => ({
        id: r.id,
        number: r.number,
        status: r.status,
        plannedDate: r.planned_date,
        branchId: r.branch_id,
        branchName: r.branch_name,
        distributorId: r.distributor_id,
        distributorName: r.distributor_name,
        vehicleId: r.vehicle_id,
        vehiclePlate: r.plate,
        zoneName: r.zone_name,
        stopCount: r.stops,
        doneStops: r.done,
        deliveryCount: r.deliveries,
        deliveredCount: r.delivered,
        startedAt: r.started_at?.toISOString() ?? null,
        endedAt: r.ended_at?.toISOString() ?? null,
        cashDifference: r.cash_diff === null ? null : new Decimal(r.cash_diff).toFixed(2),
      }));
  }

  async detail(tx: Pick<TxContext, 'db'>, id: string): Promise<Distribution.RouteDetail> {
    const [summary] = await this.summaries(tx, [id]);
    if (!summary) throw notFound('route');
    const head = await sql<{ vehicle_location_id: string; wallet_id: string; balance: string }>`
      SELECT v.stock_location_id AS vehicle_location_id, d.wallet_account_id AS wallet_id, coalesce(bal.balance, 0)::text AS balance
      FROM distribution.routes r JOIN distribution.vehicles v ON v.id = r.vehicle_id JOIN distribution.distributors d ON d.id = r.distributor_id
      LEFT JOIN finance.cash_account_balances bal ON bal.cash_account_id = d.wallet_account_id WHERE r.id = ${id}::uuid`.execute(tx.db);
    const h = head.rows[0]!;
    const name = sql<string>`coalesce((SELECT t.name FROM catalog.product_translations t WHERE t.product_id = p.id AND t.locale = 'fr'), p.code)`;
    const [stops, loads, loadLines, stock, reco, live, gps] = await Promise.all([
      sql<{
        id: string; seq: number; type: 'DELIVERY' | 'VISIT' | 'PICKUP'; status: Distribution.RouteDetail['stops'][number]['status']; customer_id: string | null; customer_name: string | null;
        address: string | null; planned_time: string | null; da_id: string | null; da_status: string | null; order_id: string | null; order_number: string | null; order_total: string | null;
        failure_reason: string | null; delivered_at: Date | null; order_paid: string | null;
      }>`
        SELECT s.id, s.seq, s.stop_type AS type, s.status, s.customer_id, c.display_name AS customer_name,
               CASE WHEN ad.id IS NULL THEN NULL ELSE concat_ws(', ', ad.address_line, ad.commune) END AS address, to_char(s.planned_time, 'HH24:MI') AS planned_time,
               da.id AS da_id, da.status AS da_status, o.id AS order_id, o.number AS order_number, o.grand_total::text AS order_total, da.failure_reason, da.delivered_at,
               (SELECT coalesce(sum(pa.amount), 0)::text FROM finance.payment_allocations pa JOIN finance.payments p ON p.id = pa.payment_id
                WHERE p.status = 'CONFIRMED' AND (pa.order_id = o.id OR pa.invoice_id IN (SELECT i.id FROM sales.invoices i WHERE i.order_id = o.id))) AS order_paid
        FROM distribution.route_stops s
        LEFT JOIN sales.customers c ON c.id = s.customer_id
        LEFT JOIN sales.customer_addresses ad ON ad.id = s.address_id
        LEFT JOIN distribution.delivery_assignments da ON da.stop_id = s.id AND da.status <> 'CANCELLED'
        LEFT JOIN sales.orders o ON o.id = da.order_id
        WHERE s.route_id = ${id}::uuid ORDER BY s.seq`.execute(tx.db),
      sql<{ id: string; type: 'LOAD' | 'UNLOAD'; status: 'DRAFT' | 'VALIDATED' | 'CANCELLED'; transfer_id: string; number: string; from_code: string; to_code: string; validated_name: string | null }>`
        SELECT l.id, l.type, l.status, l.transfer_id, t.number, lf.code AS from_code, lt.code AS to_code, coalesce(u.email, u.phone) AS validated_name
        FROM distribution.loads l JOIN inventory.stock_transfers t ON t.id = l.transfer_id
        JOIN inventory.stock_locations lf ON lf.id = t.from_location_id JOIN inventory.stock_locations lt ON lt.id = t.to_location_id
        LEFT JOIN core.users u ON u.id = l.validated_by
        WHERE l.route_id = ${id}::uuid ORDER BY t.created_at`.execute(tx.db),
      sql<{ transfer_id: string; variant_id: string; sku: string; name: string; quantity: string; for_orders: boolean }>`
        SELECT x.transfer_id, x.variant_id, v.sku, ${name} AS name, x.qty_sent::text AS quantity, false AS for_orders
        FROM inventory.stock_transfer_lines x JOIN catalog.product_variants v ON v.id = x.variant_id JOIN catalog.products p ON p.id = v.product_id
        WHERE x.transfer_id IN (SELECT transfer_id FROM distribution.loads WHERE route_id = ${id}::uuid)
        UNION ALL
        SELECT m.source_id, m.variant_id, v.sku, ${name},
               (sum(m.quantity) - coalesce((SELECT sum(x.qty_sent) FROM inventory.stock_transfer_lines x WHERE x.transfer_id = m.source_id AND x.variant_id = m.variant_id), 0))::text, true
        FROM inventory.stock_movements m JOIN catalog.product_variants v ON v.id = m.variant_id JOIN catalog.products p ON p.id = v.product_id
        WHERE m.source_type = 'STOCK_TRANSFER' AND m.reason IN ('LOAD', 'UNLOAD') AND m.source_id IN (SELECT transfer_id FROM distribution.loads WHERE route_id = ${id}::uuid)
        GROUP BY m.source_id, m.variant_id, v.sku, p.id, p.code
        HAVING sum(m.quantity) > coalesce((SELECT sum(x.qty_sent) FROM inventory.stock_transfer_lines x WHERE x.transfer_id = m.source_id AND x.variant_id = m.variant_id), 0)`.execute(tx.db),
      sql<{ variant_id: string; sku: string; name: string; on_hand: string; reserved: string }>`
        SELECT b.variant_id, v.sku, ${name} AS name, b.on_hand::text, b.reserved::text
        FROM inventory.stock_balances b JOIN catalog.product_variants v ON v.id = b.variant_id JOIN catalog.products p ON p.id = v.product_id
        WHERE b.location_id = ${h.vehicle_location_id}::uuid AND b.on_hand > 0 ORDER BY v.sku`.execute(tx.db),
      sql<{ id: string; status: 'DRAFT' | 'SUBMITTED' | 'VALIDATED' | 'DISPUTED'; cash_expected: string; cash_declared: string; cash_difference: string; submitted_name: string | null; validated_name: string | null }>`
        SELECT rc.id, rc.status, rc.cash_expected::text, rc.cash_declared::text, rc.cash_difference::text, coalesce(us.email, us.phone) AS submitted_name, coalesce(uv.email, uv.phone) AS validated_name
        FROM distribution.reconciliations rc LEFT JOIN core.users us ON us.id = rc.submitted_by LEFT JOIN core.users uv ON uv.id = rc.validated_by
        WHERE rc.route_id = ${id}::uuid`.execute(tx.db),
      ['LOADED', 'IN_PROGRESS'].includes(summary.status)
        ? sql<RecoLine>`
            SELECT c.variant_id, v.sku, ${name} AS name, c.loaded::text, c.returned::text, c.sold_direct::text, c.delivered::text, c.damaged::text, c.unloaded::text,
                   c.remaining_expected::text, NULL::text AS remaining_counted, NULL::text AS difference
            FROM distribution.compute_route_reconciliation(${id}::uuid) c JOIN catalog.product_variants v ON v.id = c.variant_id JOIN catalog.products p ON p.id = v.product_id
            ORDER BY v.sku`.execute(tx.db)
        : sql<RecoLine>`
            SELECT l.variant_id, v.sku, ${name} AS name, l.loaded::text, l.returned::text, l.sold_direct::text, l.delivered::text, l.damaged::text, l.unloaded::text,
                   l.remaining_expected::text, l.remaining_counted::text, l.difference::text
            FROM distribution.reconciliation_lines l JOIN distribution.reconciliations rc ON rc.id = l.reconciliation_id
            JOIN catalog.product_variants v ON v.id = l.variant_id JOIN catalog.products p ON p.id = v.product_id
            WHERE rc.route_id = ${id}::uuid ORDER BY v.sku`.execute(tx.db),
      sql<{ lat: number; lng: number; recorded_at: Date; speed_kmh: number | null; battery: number | null }>`
        SELECT ST_Y(position::geometry) AS lat, ST_X(position::geometry) AS lng, recorded_at, speed_kmh, battery
        FROM tracking.gps_positions WHERE route_id = ${id}::uuid ORDER BY recorded_at DESC LIMIT 1`.execute(tx.db),
    ]);
    const q = (v: string | null) => (v === null ? null : Quantity.of(v).toString());
    const r = reco.rows[0];
    const recoLines = live.rows.map((l) => ({
      variantId: l.variant_id,
      sku: l.sku,
      name: l.name,
      loaded: q(l.loaded)!,
      returned: q(l.returned)!,
      soldDirect: q(l.sold_direct)!,
      delivered: q(l.delivered)!,
      damaged: q(l.damaged)!,
      unloaded: q(l.unloaded)!,
      remainingExpected: q(l.remaining_expected)!,
      remainingCounted: q(l.remaining_counted),
      difference: l.difference === null ? null : new Decimal(l.difference).toFixed(3),
    }));
    return {
      ...summary,
      vehicleLocationId: h.vehicle_location_id,
      walletAccountId: h.wallet_id,
      walletBalance: new Decimal(h.balance).toFixed(2),
      stops: stops.rows.map((s) => ({
        id: s.id,
        seq: s.seq,
        type: s.type,
        status: s.status,
        customerId: s.customer_id,
        customerName: s.customer_name,
        address: s.address,
        plannedTime: s.planned_time,
        delivery: s.da_id
          ? {
              id: s.da_id,
              status: s.da_status as 'ASSIGNED',
              orderId: s.order_id!,
              orderNumber: s.order_number!,
              orderTotal: Money.of(s.order_total!).toString(),
              orderPaid: Money.of(s.order_paid ?? '0').toString(),
              failureReason: s.failure_reason,
              deliveredAt: s.delivered_at?.toISOString() ?? null,
            }
          : null,
      })),
      loads: loads.rows.map((l) => ({
        id: l.id,
        type: l.type,
        status: l.status,
        transferNumber: l.number,
        fromCode: l.from_code,
        toCode: l.to_code,
        validatedByName: l.validated_name,
        lines: loadLines.rows.filter((x) => x.transfer_id === l.transfer_id).map((x) => ({ variantId: x.variant_id, sku: x.sku, name: x.name, quantity: Quantity.of(x.quantity).toString(), forOrders: x.for_orders })),
      })),
      vehicleStock: stock.rows.map((s) => ({ variantId: s.variant_id, sku: s.sku, name: s.name, onHand: Quantity.of(s.on_hand).toString(), reserved: Quantity.of(s.reserved).toString() })),
      reconciliation:
        r || recoLines.length
          ? {
              id: r?.id ?? null,
              status: r?.status ?? 'LIVE',
              cashExpected: Money.of(r?.cash_expected ?? '0').toString(),
              cashDeclared: Money.of(r?.cash_declared ?? '0').toString(),
              cashDifference: new Decimal(r?.cash_difference ?? '0').toFixed(2),
              submittedByName: r?.submitted_name ?? null,
              validatedByName: r?.validated_name ?? null,
              lines: recoLines,
            }
          : null,
      lastPosition: gps.rows[0]
        ? { lat: Number(gps.rows[0].lat), lng: Number(gps.rows[0].lng), recordedAt: gps.rows[0].recorded_at.toISOString(), speedKmh: gps.rows[0].speed_kmh, battery: gps.rows[0].battery }
        : null,
    };
  }
}

interface RecoLine {
  variant_id: string; sku: string; name: string; loaded: string; returned: string; sold_direct: string; delivered: string; damaged: string; unloaded: string;
  remaining_expected: string; remaining_counted: string | null; difference: string | null;
}
