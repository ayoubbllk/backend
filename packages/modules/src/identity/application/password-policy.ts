import type { TxContext } from '../../platform';

/** Rôles « client » : au moindre autre rôle, le compte suit la règle du personnel. */
const CUSTOMER_ROLES = ['CUSTOMER', 'ARTISAN'];
const CUSTOMER_MIN_LENGTH = 8;
const STAFF_MIN_LENGTH = 8;

/** Longueur minimale selon le type de compte : 8 caractères pour tous les comptes (client, artisan, personnel). */
export function minPasswordLength(isStaff: boolean): number {
  return isStaff ? STAFF_MIN_LENGTH : CUSTOMER_MIN_LENGTH;
}

/** Vrai si le compte a un rôle du personnel (dans la société de la transaction : RLS). */
export async function hasStaffRole(tx: TxContext, userId: string): Promise<boolean> {
  const staff = await tx.db
    .selectFrom('core.user_role_assignments as ura')
    .innerJoin('core.roles as r', 'r.id', 'ura.role_id')
    .select('r.code')
    .where('ura.user_id', '=', userId)
    .where('r.code', 'not in', CUSTOMER_ROLES)
    .executeTakeFirst();
  return staff !== undefined;
}

export function tooShortError(min: number) {
  return {
    message: `Mot de passe : ${min} caractères minimum`,
    details: { errors: [{ path: 'body.newPassword', message: `${min} caractères minimum pour ce compte`, code: 'too_small' }] },
  };
}
