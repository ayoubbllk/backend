import { Injectable } from '@nestjs/common';
import { AppError, newId } from '@erp/kernel';
import { DocumentNumbering, type TxContext } from '../../platform';

export interface GuestProfile {
  readonly firstName: string;
  readonly lastName: string;
  readonly phone: string;
  readonly email?: string | undefined;
}

export interface GuestDelivery {
  readonly wilayaCode: number;
  readonly commune: string;
  readonly addressLine: string;
}

/**
 * Fiche client d'une commande passée sans compte (application mobile).
 *
 * Une seule fiche particulier active par téléphone (uq_customers_individual_phone) :
 * un invité qui recommande avec le même numéro retrouve sa fiche. Si ce numéro
 * appartient déjà à un compte, la commande sans compte est refusée : le client
 * doit se connecter (ses commandes ne s'ajoutent jamais au compte d'un autre).
 * À l'inscription avec ce téléphone, ShopCustomers.provision reprend la fiche
 * et son historique.
 */
@Injectable()
export class GuestCustomers {
  constructor(private readonly numbering: DocumentNumbering) {}

  async resolve(tx: TxContext, profile: GuestProfile): Promise<string> {
    const existing = await tx.db
      .selectFrom('sales.customers as c')
      .leftJoin('sales.customer_users as cu', (join) => join.onRef('cu.customer_id', '=', 'c.id').on('cu.role', '=', 'OWNER'))
      .select(['c.id', 'c.status', 'cu.user_id'])
      .where('c.type', '=', 'INDIVIDUAL')
      .where('c.status', '<>', 'ARCHIVED')
      .where('c.phone', '=', profile.phone)
      .forUpdate('c')
      .executeTakeFirst();

    if (existing?.user_id) throw new AppError('BUSINESS_RULE_VIOLATED', 'Ce numéro a déjà un compte : connectez-vous pour commander', { reason: 'PHONE_HAS_ACCOUNT', field: 'contact.phone' });
    if (existing && existing.status !== 'ACTIVE') throw new AppError('BUSINESS_RULE_VIOLATED', 'Client bloqué', { reason: 'CUSTOMER_BLOCKED' });

    const displayName = `${profile.firstName} ${profile.lastName}`;
    if (existing) {
      await tx.db
        .updateTable('sales.customers')
        .set((eb) => ({ display_name: displayName, first_name: profile.firstName, last_name: profile.lastName, email: eb.fn.coalesce(eb.val(profile.email ?? null), 'email') }))
        .where('id', '=', existing.id)
        .execute();
      return existing.id;
    }

    const id = newId();
    const code = await this.numbering.next(tx, 'CUSTOMER', 'A');
    await tx.db
      .insertInto('sales.customers')
      .values({
        id,
        company_id: tx.ctx.companyId!,
        code,
        type: 'INDIVIDUAL',
        display_name: displayName,
        first_name: profile.firstName,
        last_name: profile.lastName,
        phone: profile.phone,
        email: profile.email ?? null,
      })
      .execute();
    tx.outbox.publish('sales.customer.updated', { customerId: id }, { aggregateId: id });
    return id;
  }

  /** Adresse de livraison de l'invité : réutilisée si elle est déjà connue. */
  async address(tx: TxContext, customerId: string, phone: string, a: GuestDelivery): Promise<string> {
    const known = await tx.db
      .selectFrom('sales.customer_addresses')
      .select('id')
      .where('customer_id', '=', customerId)
      .where('wilaya_code', '=', a.wilayaCode)
      .where('commune', '=', a.commune)
      .where('address_line', '=', a.addressLine)
      .executeTakeFirst();
    if (known) return known.id;
    const row = await tx.db
      .insertInto('sales.customer_addresses')
      .values({ customer_id: customerId, label: 'Livraison', wilaya_code: a.wilayaCode, commune: a.commune, address_line: a.addressLine, phone })
      .returning('id')
      .executeTakeFirstOrThrow();
    return row.id;
  }
}
