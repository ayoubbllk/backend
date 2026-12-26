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
  /** Absent : prénom et nom demandés par l’application après le code. */
  readonly displayName: string | null;
  /** Absent : pas de rattachement aux commandes passées sans compte. */
  readonly phone: string | null;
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
  /**
   * Suppression du compte : efface les données personnelles de la boutique (panier,
   * favoris, fiche client anonymisée). Les commandes et factures restent (obligation
   * légale) mais ne désignent plus personne. Refus ACCOUNT_DELETION_BLOCKED si une
   * commande est en cours ou si le solde du client n'est pas nul.
   */
  forget(tx: TxContext, userId: string): Promise<void>;
}

/**
 * Port du module artisan, interrogé par la suppression de compte (identity ne
 * lit pas les tables artisan) : tant que l'effacement du profil artisan n'est
 * pas branché, un compte qui a un profil (même en attente) n'est pas supprimé.
 */
export const ARTISAN_ACCOUNTS = Symbol('ARTISAN_ACCOUNTS');

export interface ArtisanAccounts {
  hasProfile(tx: TxContext, userId: string): Promise<boolean>;
  /**
   * Suppression du compte d'un artisan (exigée par Apple et Google) : profil
   * retiré de l'annuaire et anonymisé, justificatifs effacés. Refus
   * ACCOUNT_DELETION_BLOCKED (ARTISAN_ACTIVE_JOBS) si un travail est en cours.
   * Rend les chemins des fichiers à effacer du disque après la transaction.
   */
  close?(tx: TxContext, userId: string): Promise<string[]>;
}
