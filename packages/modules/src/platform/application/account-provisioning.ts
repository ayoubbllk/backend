import type { TxContext } from './unit-of-work';

/**
 * Port de l'inscription en ligne. identity crée le compte de connexion mais n'a
 * pas le droit d'écrire la fiche client (module sales) ni de connaître la
 * boutique (module ecommerce) : le module qui sert la boutique fournit ce port,
 * résolu à l'exécution sous le jeton ACCOUNT_PROVISIONER.
 */
export const ACCOUNT_PROVISIONER = Symbol('ACCOUNT_PROVISIONER');

export interface ShopAccountProfile {
  readonly userId: string;
  readonly email: string;
  readonly displayName: string;
  readonly phone: string;
}

export interface AccountProvisioner {
  /** Société dans laquelle les comptes de la boutique sont créés. */
  companyId(): string;
  /** Refuse un téléphone déjà rattaché à un autre compte (PHONE_ALREADY_USED). */
  assertPhoneAvailable(tx: TxContext, phone: string, userId: string | null): Promise<void>;
  /**
   * Fiche client du nouveau compte, dans la transaction de la vérification : reprend
   * la fiche d'une commande passée sans compte (même téléphone) ou en crée une.
   */
  provision(tx: TxContext, profile: ShopAccountProfile): Promise<{ customerId: string }>;
}
