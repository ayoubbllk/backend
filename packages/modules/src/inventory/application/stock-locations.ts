import { AppError, type RequestContext } from '@erp/kernel';
import { sql } from 'kysely';
import { notFound, type TxContext } from '../../platform';

/** Emplacements physiques sur lesquels on peut transférer, compter ou ajuster. */
export const PHYSICAL_LOCATIONS = new Set(['WAREHOUSE', 'STORE', 'VEHICLE', 'QUARANTINE', 'DAMAGED']);

export interface LocationRow {
  id: string;
  code: string;
  type: string;
  status: string;
  branch_id: string | null;
  branch_code: string | null;
  store_id: string | null;
  warehouse_id: string | null;
}

/** Périmètre d'un emplacement pour les droits : un responsable de magasin agit sur SON magasin. */
export function scopeOf(location: Pick<LocationRow, 'branch_id' | 'store_id' | 'warehouse_id'>) {
  return { branchId: location.branch_id, storeId: location.store_id, warehouseId: location.warehouse_id };
}

export async function loadLocation(tx: Pick<TxContext, 'db'>, id: string): Promise<LocationRow> {
  const row = await tx.db
    .selectFrom('inventory.stock_locations as l')
    .leftJoin('core.branches as b', 'b.id', 'l.branch_id')
    .select(['l.id', 'l.code', 'l.type', 'l.status', 'l.branch_id', 'b.code as branch_code', 'l.store_id', 'l.warehouse_id'])
    .where('l.id', '=', id)
    .executeTakeFirst();
  if (!row) throw notFound('stock_location');
  return row;
}

export function assertPhysical(location: LocationRow, field: string): void {
  if (location.status !== 'ACTIVE' || !PHYSICAL_LOCATIONS.has(location.type)) {
    throw new AppError('INVALID_REFERENCE', 'Emplacement inactif ou virtuel', { field, locationId: location.id });
  }
}

/** Emplacement TRANSIT de l'agence d'origine (créé avec l'agence par core.create_branch). */
export async function transitLocation(tx: Pick<TxContext, 'db' | 'ctx'>, branchId: string | null): Promise<string> {
  const row = await sql<{ id: string }>`
    SELECT id FROM inventory.stock_locations
    WHERE company_id = ${tx.ctx.companyId}::uuid AND type = 'TRANSIT' AND status = 'ACTIVE'
    ORDER BY (branch_id IS NOT DISTINCT FROM ${branchId}::uuid) DESC, created_at
    LIMIT 1`.execute(tx.db);
  const id = row.rows[0]?.id;
  if (!id) throw new AppError('CONFIG_MISSING', 'Aucun emplacement de transit', { branchId });
  return id;
}

/** Nom lisible d'un utilisateur pour les écrans (e-mail ou téléphone). */
export const userLabel = (alias: string) => sql<string>`coalesce(${sql.ref(`${alias}.email`)}, ${sql.ref(`${alias}.phone`)}, '—')`;

/** Désignation d'un article dans la langue de l'utilisateur, à défaut en français, à défaut son code. */
export function productName(ctx: RequestContext) {
  return sql<string>`coalesce(
    (SELECT t.name FROM catalog.product_translations t WHERE t.product_id = p.id AND t.locale = ${ctx.locale}),
    (SELECT t.name FROM catalog.product_translations t WHERE t.product_id = p.id AND t.locale = 'fr'),
    p.code)`;
}
