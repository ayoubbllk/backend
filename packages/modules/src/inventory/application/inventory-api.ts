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
  async reserve(tx: TxContext, params: { locationId: string; expiresAt: Date; lines: readonly StockLineRequest[] }): Promise<string[]> {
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
      FROM inventory.reserve_stock_many(${params.locationId}::uuid, ${params.expiresAt.toISOString()}::timestamptz, ${JSON.stringify(payload)}::jsonb)`.execute(tx.db);
    return rows.rows.map((r) => r.reservation_id);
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
