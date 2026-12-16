import { Injectable } from '@nestjs/common';
import { AppError, Decimal, Quantity, requireUserId } from '@erp/kernel';
import { sql } from 'kysely';
import type { TxContext } from '../../platform';

export type MovementReason = 'RECEIPT' | 'SALE' | 'TRANSFER' | 'LOAD' | 'UNLOAD' | 'RETURN' | 'ADJUSTMENT' | 'DAMAGE' | 'COUNT';
export type MovementSource =
  | 'GOODS_RECEIPT'
  | 'ORDER'
  | 'POS_TICKET'
  | 'DELIVERY'
  | 'FIELD_SALE'
  | 'SHIPMENT'
  | 'STOCK_TRANSFER'
  | 'RETURN'
  | 'STOCK_ADJUSTMENT'
  | 'STOCK_COUNT'
  | 'SUPPLIER_RETURN'
  | 'OPENING';
export type VirtualLocation = 'SUPPLIER' | 'CUSTOMER' | 'ADJUSTMENT';

export interface StockLineRequest {
  /** Clé de l'appelant (numéro de ligne, id de ligne de commande) pour retrouver le résultat. */
  readonly key: string;
  readonly variantId: string;
  readonly quantityBase: Quantity;
}

export interface MoveLine {
  readonly variantId: string;
  readonly batchId: string | null;
  readonly quantity: Quantity;
  /** Coût imposé (réception, entrée d'ajustement) ; sinon CMUP de l'emplacement. */
  readonly unitCost?: string | null;
}

interface Allocation {
  readonly key: string;
  readonly variantId: string;
  readonly batchId: string | null;
  readonly quantity: Quantity;
}

/**
 * API publique du stock. Toute écriture passe par les fonctions SQL
 * (move_stock_many, reserve_stock_many, release_reservation) : le rôle de l'API
 * n'a aucun droit d'écriture direct sur les soldes ni sur le journal. Chaque
 * opération tient en un aller-retour et verrouille les soldes dans l'ordre fixe
 * (variante, lot) imposé par la base : aucun interblocage entre ventes.
 */
@Injectable()
export class InventoryApi {
  async virtualLocation(tx: TxContext, type: VirtualLocation): Promise<string> {
    const row = await tx.db
      .selectFrom('inventory.stock_locations')
      .select('id')
      .where('company_id', '=', tx.ctx.companyId!)
      .where('type', '=', type)
      .executeTakeFirst();
    if (!row) throw new Error(`Emplacement virtuel ${type} absent pour la société ${tx.ctx.companyId}`);
    return row.id;
  }

  /**
   * Sortie de stock vers le client (vente). Les articles suivis par lot sont
   * prélevés FEFO (péremption la plus proche d'abord). Une ligne en rupture
   * annule toute la transaction (STOCK_INSUFFICIENT). Renvoie, par clé, le coût
   * unitaire moyen de sortie (CMUP), figé dans la commande pour la marge.
   */
  async issueToCustomer(
    tx: TxContext,
    params: { fromLocationId: string; sourceType: MovementSource; sourceId: string; lines: readonly StockLineRequest[] },
  ): Promise<Map<string, string>> {
    const customer = await this.virtualLocation(tx, 'CUSTOMER');
    const allocations = await this.allocate(tx, params.fromLocationId, params.lines);
    const costs = await this.moveMany(tx, {
      from: params.fromLocationId,
      to: customer,
      reason: 'SALE',
      sourceType: params.sourceType,
      sourceId: params.sourceId,
      lines: allocations,
    });

    const perKey = new Map<string, { value: Decimal; qty: Decimal }>();
    allocations.forEach((a, i) => {
      const cost = new Decimal(costs[i] ?? '0');
      const entry = perKey.get(a.key) ?? { value: new Decimal(0), qty: new Decimal(0) };
      perKey.set(a.key, { value: entry.value.plus(cost.times(a.quantity.value)), qty: entry.qty.plus(a.quantity.value) });
    });
    return new Map(
      [...perKey].map(([key, { value, qty }]) => [key, qty.isZero() ? '0.0000' : value.dividedBy(qty).toFixed(4, Decimal.ROUND_HALF_UP)]),
    );
  }

  /** Mouvement de plusieurs lignes entre deux emplacements (ajustement, réception, transfert). */
  async move(
    tx: TxContext,
    params: { from: string; to: string; reason: MovementReason; sourceType: MovementSource; sourceId: string; lines: readonly MoveLine[] },
  ): Promise<void> {
    await this.moveMany(tx, params);
  }

  /**
   * Réservation (checkout) : pas une sortie physique, seulement `reserved` += quantité,
   * avec expiration. Renvoie les identifiants des réservations créées.
   */
  async reserve(tx: TxContext, params: { locationId: string; expiresAt: Date | null; lines: readonly StockLineRequest[] }): Promise<string[]> {
    const allocations = await this.allocate(tx, params.locationId, params.lines);
    const payload = allocations.map((a, i) => ({
      ord: i + 1,
      variant_id: a.variantId,
      batch_id: a.batchId,
      qty: a.quantity.toString(),
      order_line_id: a.key,
    }));
    const rows = await sql<{ ord: number; reservation_id: string }>`
      SELECT ord, reservation_id
      FROM inventory.reserve_stock_many(${params.locationId}::uuid, ${params.expiresAt?.toISOString() ?? null}::timestamptz, ${JSON.stringify(payload)}::jsonb)`.execute(tx.db);
    return rows.rows.map((r) => r.reservation_id);
  }

  /**
   * Livraison d'une commande réservée : chaque réservation active des lignes est
   * consommée par une sortie vers CUSTOMER (move_stock avec la réservation). Renvoie
   * le coût unitaire moyen de sortie par ligne de commande (CMUP figé pour la marge).
   */
  async issueReserved(tx: TxContext, params: { orderLineIds: readonly string[]; sourceType: MovementSource; sourceId: string }): Promise<Map<string, string>> {
    if (params.orderLineIds.length === 0) return new Map();
    const customer = await this.virtualLocation(tx, 'CUSTOMER');
    const rows = await sql<{ order_line_id: string; quantity: string; unit_cost: string }>`
      SELECT r.order_line_id, r.quantity::text,
             inventory.move_stock(${tx.ctx.companyId}::uuid, r.variant_id, r.batch_id, r.location_id, ${customer}::uuid, r.quantity,
                                  'SALE', ${params.sourceType}, ${params.sourceId}::uuid, ${requireUserId(tx.ctx)}::uuid, NULL, r.id)::text AS unit_cost
      FROM (SELECT * FROM inventory.stock_reservations
            WHERE order_line_id = ANY (${params.orderLineIds}::uuid[]) AND status = 'ACTIVE'
            ORDER BY variant_id, batch_id NULLS FIRST
            FOR UPDATE) r`.execute(tx.db);
    const perLine = new Map<string, { value: Decimal; qty: Decimal }>();
    for (const r of rows.rows) {
      const e = perLine.get(r.order_line_id) ?? { value: new Decimal(0), qty: new Decimal(0) };
      perLine.set(r.order_line_id, { value: e.value.plus(new Decimal(r.unit_cost).times(r.quantity)), qty: e.qty.plus(r.quantity) });
    }
    return new Map([...perLine].map(([k, v]) => [k, v.qty.isZero() ? '0.0000' : v.value.dividedBy(v.qty).toFixed(4, Decimal.ROUND_HALF_UP)]));
  }

  /**
   * Chargement ou déchargement de véhicule : document de transfert (VEHICLE_LOAD /
   * VEHICLE_UNLOAD) en brouillon ; les quantités sont celles des lignes. Le numéro est
   * fourni par l'appelant (numérotation de l'agence).
   */
  async draftVehicleTransfer(
    tx: TxContext,
    params: { type: 'VEHICLE_LOAD' | 'VEHICLE_UNLOAD'; number: string; from: string; to: string; lines: ReadonlyArray<{ variantId: string; quantity: string }> },
  ): Promise<string> {
    const row = await tx.db
      .insertInto('inventory.stock_transfers')
      .values({ company_id: tx.ctx.companyId!, number: params.number, type: params.type, from_location_id: params.from, to_location_id: params.to, status: 'DRAFT', requested_by: requireUserId(tx.ctx) })
      .returning('id')
      .executeTakeFirstOrThrow();
    if (params.lines.length) {
      await tx.db
        .insertInto('inventory.stock_transfer_lines')
        .values(params.lines.map((l) => ({ transfer_id: row.id, variant_id: l.variantId, qty_sent: l.quantity })))
        .execute();
    }
    return row.id;
  }

  /** Exécution d'un transfert de véhicule : mouvements LOAD / UNLOAD (coût conservé), transfert reçu. */
  async completeVehicleTransfer(tx: TxContext, transferId: string): Promise<void> {
    const t = await tx.db.selectFrom('inventory.stock_transfers').select(['id', 'type', 'status', 'from_location_id', 'to_location_id']).where('id', '=', transferId).forUpdate().executeTakeFirstOrThrow();
    if (t.status !== 'DRAFT') throw new AppError('INVALID_TRANSITION', undefined, { status: t.status });
    const lines = await tx.db.selectFrom('inventory.stock_transfer_lines').select(['id', 'variant_id', 'batch_id', 'qty_sent']).where('transfer_id', '=', transferId).execute();
    if (lines.length) {
      await this.moveMany(tx, {
        from: t.from_location_id,
        to: t.to_location_id,
        reason: t.type === 'VEHICLE_LOAD' ? 'LOAD' : 'UNLOAD',
        sourceType: 'STOCK_TRANSFER',
        sourceId: transferId,
        lines: lines.map((l) => ({ variantId: l.variant_id, batchId: l.batch_id, quantity: Quantity.of(l.qty_sent) })),
      });
      for (const l of lines) await tx.db.updateTable('inventory.stock_transfer_lines').set({ qty_received: l.qty_sent }).where('id', '=', l.id).execute();
    }
    await tx.db.updateTable('inventory.stock_transfers').set({ status: 'VALIDATED', validated_by: requireUserId(tx.ctx) }).where('id', '=', transferId).execute();
    await tx.db.updateTable('inventory.stock_transfers').set({ status: 'RECEIVED', shipped_at: sql`now()`, received_at: sql`now()` }).where('id', '=', transferId).execute();
  }

  async cancelTransfer(tx: TxContext, transferId: string): Promise<void> {
    await tx.db.updateTable('inventory.stock_transfers').set({ status: 'CANCELLED' }).where('id', '=', transferId).where('status', 'in', ['DRAFT', 'VALIDATED']).execute();
  }

  /**
   * Déplace la marchandise réservée de commandes (la réservation suit) : chargement
   * d'une commande à livrer dans le véhicule, ou retour au dépôt après un échec.
   */
  async moveReserved(tx: TxContext, params: { orderLineIds: readonly string[]; to: string; reason: 'LOAD' | 'UNLOAD'; sourceId: string }): Promise<number> {
    if (params.orderLineIds.length === 0) return 0;
    const rows = await sql<{ n: string }>`
      SELECT inventory.move_reserved_stock(r.id, ${params.to}::uuid, ${params.reason}, 'STOCK_TRANSFER', ${params.sourceId}::uuid, ${requireUserId(tx.ctx)}::uuid)::text AS n
      FROM (SELECT id FROM inventory.stock_reservations
            WHERE order_line_id = ANY (${params.orderLineIds}::uuid[]) AND status = 'ACTIVE' AND location_id <> ${params.to}::uuid
            ORDER BY variant_id, batch_id NULLS FIRST FOR UPDATE) r`.execute(tx.db);
    return rows.rows.length;
  }

  /** Commande en ligne confirmée : ses réservations n'expirent plus. Renvoie les lignes couvertes. */
  async keepReservations(tx: TxContext, orderLineIds: readonly string[]): Promise<Set<string>> {
    if (orderLineIds.length === 0) return new Set();
    const rows = await sql<{ order_line_id: string }>`
      UPDATE inventory.stock_reservations SET expires_at = NULL
      WHERE order_line_id = ANY (${orderLineIds}::uuid[]) AND status = 'ACTIVE' AND (expires_at IS NULL OR expires_at > now())
      RETURNING order_line_id`.execute(tx.db);
    return new Set(rows.rows.map((r) => r.order_line_id));
  }

  /** Lignes de commande dont une réservation active a expiré (job d'expiration). */
  async expiredReservationOrderLines(tx: TxContext, limit: number): Promise<string[]> {
    const rows = await tx.db
      .selectFrom('inventory.stock_reservations')
      .select('order_line_id')
      .distinct()
      .where('status', '=', 'ACTIVE')
      .where('expires_at', '<', new Date())
      .limit(limit)
      .execute();
    return rows.map((r) => r.order_line_id);
  }

  /** Libère les réservations actives des lignes de commande données (idempotent). */
  async releaseForOrderLines(tx: TxContext, orderLineIds: readonly string[], status: 'RELEASED' | 'EXPIRED'): Promise<number> {
    if (orderLineIds.length === 0) return 0;
    const released = await sql<{ n: number }>`
      SELECT count(*)::int AS n
      FROM (SELECT r.id FROM inventory.stock_reservations r
            WHERE r.order_line_id = ANY (${orderLineIds}::uuid[]) AND r.status = 'ACTIVE'
            ORDER BY r.location_id, r.variant_id
            FOR UPDATE) s,
           LATERAL inventory.release_reservation(s.id, ${status}) rel`.execute(tx.db);
    return released.rows[0]?.n ?? 0;
  }

  private async moveMany(
    tx: TxContext,
    params: { from: string; to: string; reason: MovementReason; sourceType: MovementSource; sourceId: string; lines: readonly MoveLine[] },
  ): Promise<string[]> {
    if (params.lines.length === 0) return [];
    const payload = params.lines.map((l, i) => ({
      ord: i + 1,
      variant_id: l.variantId,
      batch_id: l.batchId,
      qty: l.quantity.toString(),
      unit_cost: l.unitCost ?? null,
    }));
    const rows = await sql<{ ord: number; unit_cost: string }>`
      SELECT ord, unit_cost
      FROM inventory.move_stock_many(${tx.ctx.companyId}::uuid, ${params.from}::uuid, ${params.to}::uuid, ${params.reason},
                                     ${params.sourceType}, ${params.sourceId}::uuid, ${requireUserId(tx.ctx)}::uuid,
                                     ${JSON.stringify(payload)}::jsonb)`.execute(tx.db);
    const byOrd = new Map(rows.rows.map((r) => [r.ord, r.unit_cost]));
    return payload.map((p) => byOrd.get(p.ord) ?? '0');
  }

  /**
   * Répartit chaque ligne sur le stock disponible (on_hand − reserved), lots FEFO
   * pour les articles suivis. Un article sans aucun stock est quand même présenté
   * à move_stock pour obtenir l'erreur STOCK_INSUFFICIENT de la base.
   */
  private async allocate(tx: TxContext, locationId: string, lines: readonly StockLineRequest[]): Promise<Allocation[]> {
    const variantIds = [...new Set(lines.map((l) => l.variantId))];
    const balances = await sql<{ variant_id: string; batch_id: string | null; free: string }>`
      SELECT b.variant_id, b.batch_id, b.on_hand - b.reserved AS free
      FROM inventory.stock_balances b
      LEFT JOIN inventory.product_batches pb ON pb.id = b.batch_id
      WHERE b.location_id = ${locationId}::uuid AND b.variant_id = ANY (${variantIds}::uuid[])
        AND b.on_hand - b.reserved > 0
      ORDER BY b.variant_id, (b.batch_id IS NOT NULL), pb.expiry_date NULLS LAST, pb.batch_number`.execute(tx.db);

    const pools = new Map<string, Array<{ batchId: string | null; free: Decimal }>>();
    for (const b of balances.rows) {
      const list = pools.get(b.variant_id) ?? [];
      list.push({ batchId: b.batch_id, free: new Decimal(b.free) });
      pools.set(b.variant_id, list);
    }

    const allocations: Allocation[] = [];
    for (const line of lines) {
      const available = pools.get(line.variantId) ?? [];
      const unbatched = available.find((p) => p.batchId === null);
      if (unbatched || available.length === 0) {
        allocations.push({ key: line.key, variantId: line.variantId, batchId: null, quantity: line.quantityBase });
        if (unbatched) unbatched.free = unbatched.free.minus(line.quantityBase.value);
        continue;
      }
      let left = line.quantityBase.value;
      for (const pool of available) {
        if (left.lte(0)) break;
        const take = Decimal.min(pool.free, left);
        if (take.lte(0)) continue;
        allocations.push({ key: line.key, variantId: line.variantId, batchId: pool.batchId, quantity: Quantity.of(take) });
        pool.free = pool.free.minus(take);
        left = left.minus(take);
      }
      if (left.gt(0)) {
        throw new AppError('STOCK_INSUFFICIENT', undefined, { locationId, variantId: line.variantId, requested: line.quantityBase.toString() });
      }
    }
    return allocations;
  }
}
