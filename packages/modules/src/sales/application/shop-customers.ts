import { Injectable } from '@nestjs/common';
import { AppError, newId } from '@erp/kernel';
import { DocumentNumbering, type ShopAccountProfile, type TxContext } from '../../platform';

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

    const owner = await this.phoneOwner(tx, profile.phone);
    if (owner?.userId) throw new AppError('PHONE_ALREADY_USED');

    let customerId: string;
    if (owner) {
      customerId = owner.customerId;
      await tx.db
        .updateTable('sales.customers')
        .set((eb) => ({ email: eb.fn.coalesce('email', eb.val(profile.email)) }))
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
          display_name: profile.displayName,
          phone: profile.phone,
          email: profile.email,
        })
        .execute();
    }

    await tx.db.insertInto('sales.customer_users').values({ customer_id: customerId, user_id: profile.userId, role: 'OWNER' }).execute();
    tx.outbox.publish('sales.customer.updated', { customerId }, { aggregateId: customerId });
    return { customerId };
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
