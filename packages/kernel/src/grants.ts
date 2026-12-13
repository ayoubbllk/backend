/** Une permission et son périmètre, tel qu'affecté par core.user_role_assignments. */
export interface PermissionGrant {
  readonly permission: string;
  readonly branchId: string | null;
  readonly storeId: string | null;
  readonly warehouseId: string | null;
}

/** Cible d'un contrôle de périmètre. Une cible magasin/entrepôt porte aussi son agence. */
export interface ScopeTarget {
  readonly branchId?: string | null;
  readonly storeId?: string | null;
  readonly warehouseId?: string | null;
}

function isCompanyWide(g: PermissionGrant): boolean {
  return g.branchId === null && g.storeId === null && g.warehouseId === null;
}

function isBranchWide(g: PermissionGrant): boolean {
  return g.branchId !== null && g.storeId === null && g.warehouseId === null;
}

/**
 * Droits effectifs d'un utilisateur dans la société active.
 * Règle : la colonne la plus fine renseignée est le périmètre ; toutes NULL = société.
 * Un droit d'agence couvre les magasins et entrepôts de l'agence ; un droit de
 * magasin ne couvre que ce magasin.
 */
export class Grants {
  private readonly byPermission: ReadonlyMap<string, readonly PermissionGrant[]>;

  private constructor(readonly list: readonly PermissionGrant[]) {
    const map = new Map<string, PermissionGrant[]>();
    for (const g of list) {
      const entry = map.get(g.permission);
      if (entry) entry.push(g);
      else map.set(g.permission, [g]);
    }
    this.byPermission = map;
  }

  static of(list: readonly PermissionGrant[]): Grants {
    return new Grants(list);
  }

  static none(): Grants {
    return new Grants([]);
  }

  /** Vrai si l'utilisateur a la permission quelque part (contrôle d'accès à une route sans cible). */
  hasAnywhere(permission: string): boolean {
    return (this.byPermission.get(permission)?.length ?? 0) > 0;
  }

  /** Vrai si la permission couvre la cible demandée. */
  allows(permission: string, target: ScopeTarget = {}): boolean {
    const grants = this.byPermission.get(permission);
    if (!grants) return false;
    return grants.some((g) => {
      if (isCompanyWide(g)) return true;
      if (target.storeId) {
        return g.storeId === target.storeId || (isBranchWide(g) && !!target.branchId && g.branchId === target.branchId);
      }
      if (target.warehouseId) {
        return g.warehouseId === target.warehouseId || (isBranchWide(g) && !!target.branchId && g.branchId === target.branchId);
      }
      if (target.branchId) {
        return isBranchWide(g) && g.branchId === target.branchId;
      }
      return false;
    });
  }

  /**
   * Agences où la permission s'exerce : '*' si un droit société existe.
   * Sert de filtre explicite aux lectures (la RLS reste le dernier rempart).
   */
  branchesFor(permission: string): '*' | readonly string[] {
    const grants = this.byPermission.get(permission) ?? [];
    if (grants.some(isCompanyWide)) return '*';
    return [...new Set(grants.map((g) => g.branchId).filter((b): b is string => b !== null))];
  }

  /** Périmètre RLS de la session : union des agences de tous les droits. */
  rlsBranches(): '*' | readonly string[] {
    if (this.list.some(isCompanyWide)) return '*';
    return [...new Set(this.list.map((g) => g.branchId).filter((b): b is string => b !== null))];
  }

  permissions(): string[] {
    return [...this.byPermission.keys()].sort();
  }
}
