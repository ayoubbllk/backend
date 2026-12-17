import { Injectable } from '@nestjs/common';
import { AppError, newId } from '@erp/kernel';
import { DocumentNumbering, type ShopAccountProfile, type TxContext } from '../../platform';

/** Commandes qui bloquent la suppression du compte : ni livrées, ni annulées. */
const OPEN_ORDER_STATUSES = ['PENDING', 'CONFIRMED', 'PREPARING', 'READY', 'OUT_FOR_DELIVERY'];
export const DELETED_CUSTOMER_NAME = 'Client supprimé';

/**
 * Fiches client des comptes créés depuis la boutique (site et application).
 *
 * Un particulier qui a déjà commandé sans compte a une fiche INDIVIDUAL sans
 * compte de connexion : à l'inscription avec le même téléphone, cette fiche est
 * reprise (historique de commandes conservé) au lieu d'en créer une seconde.
 * L'index uq_customers_individual_phone (V022) garantit une seule fiche active
 * par téléphone.
 */
@Injectable()
export class ShopCustomers {
  constructor(private readonly numbering: DocumentNumbering) {}

  /** PHONE_ALREADY_USED si la fiche de ce téléphone appartient déjà à un autre compte. */
  async assertPhoneAvailable(tx: TxContext, phone: string, userId: string | null): Promise<void> {
    const owner = await this.phoneOwner(tx, phone);
    if (owner && owner.userId !== null && owner.userId !== userId) throw new AppError('PHONE_ALREADY_USED');
  }

  async provision(tx: TxContext, profile: ShopAccountProfile): Promise<{ customerId: string }> {
    // Rejouée (double clic, nouvel essai) : la fiche déjà rattachée est rendue telle quelle.
    const linked = await tx.db
      .selectFrom('sales.customer_users')
      .select('customer_id')
      .where('user_id', '=', profile.userId)
      .where('role', '=', 'OWNER')
      .executeTakeFirst();
    if (linked) return { customerId: linked.customer_id };

    const owner = profile.phone ? await this.phoneOwner(tx, profile.phone) : null;
    if (owner?.userId) throw new AppError('PHONE_ALREADY_USED');

    let customerId: string;
    if (owner) {
      customerId = owner.customerId;
      await tx.db
        .updateTable('sales.customers')
        // Fiche d'une commande sans compte : son nom est déjà connu.
        .set((eb) => ({ email: eb.fn.coalesce('email', eb.val(profile.email)), first_name: eb.fn.coalesce('first_name', 'display_name') }))
        .where('id', '=', customerId)
        .execute();
    } else {
      customerId = newId();
      const code = await this.numbering.next(tx, 'CUSTOMER', 'A');
      await tx.db
        .insertInto('sales.customers')
        .values({
          id: customerId,
          company_id: tx.ctx.companyId!,
          code,
          type: 'INDIVIDUAL',
          // Sans nom : début de l'adresse e-mail en attendant « Comment vous appelez-vous ? » (first_name NULL).
          display_name: profile.displayName ?? profile.email.slice(0, profile.email.indexOf('@')),
          first_name: profile.displayName,
          phone: profile.phone,
          email: profile.email,
        })
        .execute();
    }

    await tx.db.insertInto('sales.customer_users').values({ customer_id: customerId, user_id: profile.userId, role: 'OWNER' }).execute();
    tx.outbox.publish('sales.customer.updated', { customerId }, { aggregateId: customerId });
    return { customerId };
  }

  /** Fiche client dont le compte est titulaire (OWNER), ou null. */
  async ownedCustomerId(tx: TxContext, userId: string): Promise<string | null> {
    const row = await tx.db
      .selectFrom('sales.customer_users as cu')
      .innerJoin('sales.customers as c', 'c.id', 'cu.customer_id')
      .select('c.id')
      .where('cu.user_id', '=', userId)
      .where('cu.role', '=', 'OWNER')
      .where('c.status', '<>', 'ARCHIVED')
      .orderBy('c.id')
      .executeTakeFirst();
    return row?.id ?? null;
  }

  /**
   * Suppression du compte : la fiche particulier dont il est titulaire est
   * anonymisée et archivée (les commandes et factures gardent leur numéro, plus le
   * nom). Fiche entreprise partagée : seul le lien du compte est retiré.
   */
  async forget(tx: TxContext, userId: string): Promise<void> {
    const links = await tx.db
      .selectFrom('sales.customer_users as cu')
      .innerJoin('sales.customers as c', 'c.id', 'cu.customer_id')
      .select(['c.id', 'c.type', 'cu.role'])
      .where('cu.user_id', '=', userId)
      .forUpdate()
      .execute();

    const owned = links.filter((l) => l.role === 'OWNER' && l.type === 'INDIVIDUAL').map((l) => l.id);
    if (owned.length > 0) {
      const open = await tx.db
        .selectFrom('sales.orders')
        .select('id')
        .where('customer_id', 'in', owned)
        .where('status', 'in', OPEN_ORDER_STATUSES)
        .executeTakeFirst();
      if (open) throw new AppError('ACCOUNT_DELETION_BLOCKED', undefined, { reason: 'OPEN_ORDERS' });
      const balance = await tx.db
        .selectFrom('sales.customer_balances')
        .select('balance')
        .where('customer_id', 'in', owned)
        .where('balance', '<>', '0')
        .executeTakeFirst();
      if (balance) throw new AppError('ACCOUNT_DELETION_BLOCKED', undefined, { reason: 'BALANCE_NOT_ZERO' });
    }

    await tx.db.deleteFrom('sales.customer_users').where('user_id', '=', userId).execute();
    for (const customerId of owned) {
      await tx.db
        .updateTable('sales.customers')
        // version : augmentée par le déclencheur de la table, comme pour les autres mises à jour.
        .set({ display_name: DELETED_CUSTOMER_NAME, phone: null, email: null, status: 'ARCHIVED' })
        .where('id', '=', customerId)
        .execute();
      // Adresses gardées (tournées et interventions passées y renvoient), sans rue ni téléphone.
      await tx.db
        .updateTable('sales.customer_addresses')
        .set({ label: '—', address_line: '—', phone: null, geo: null, is_default: false })
        .where('customer_id', '=', customerId)
        .execute();
      tx.outbox.publish('sales.customer.updated', { customerId }, { aggregateId: customerId });
    }
  }

  /** Fiche particulier active de ce téléphone et son compte propriétaire éventuel. */
  private async phoneOwner(tx: TxContext, phone: string): Promise<{ customerId: string; userId: string | null } | null> {
    const row = await tx.db
      .selectFrom('sales.customers as c')
      .leftJoin('sales.customer_users as cu', (join) => join.onRef('cu.customer_id', '=', 'c.id').on('cu.role', '=', 'OWNER'))
      .select(['c.id', 'cu.user_id'])
      .where('c.type', '=', 'INDIVIDUAL')
      .where('c.status', '<>', 'ARCHIVED')
      .where('c.phone', '=', phone)
      .executeTakeFirst();
    return row ? { customerId: row.id, userId: row.user_id } : null;
  }
}
