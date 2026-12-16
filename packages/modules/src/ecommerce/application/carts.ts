import { Injectable } from '@nestjs/common';
import type { Ecommerce } from '@erp/contracts';
import { AppError, Money, newId, Quantity, type RequestContext, requireUserId } from '@erp/kernel';
import { sql } from 'kysely';
import { CatalogApi } from '../../catalog';
import { notFound, type TxContext, UnitOfWork } from '../../platform';
import { PricingApi } from '../../pricing';
import { SalesApi } from '../../sales';

export interface ActiveCart {
  readonly id: string;
  readonly version: number;
  readonly customerId: string;
}

/**
 * Panier du client connecté. Les prix affichés sont indicatifs : ils sont
 * recalculés par le serveur, dans la transaction, au moment du checkout.
 */
@Injectable()
export class Carts {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly catalog: CatalogApi,
    private readonly pricing: PricingApi,
    private readonly sales: SalesApi,
  ) {}

  view(ctx: RequestContext): Promise<Ecommerce.CartResponse> {
    return this.uow.run(ctx, {}, async (tx) => this.render(tx, await this.activeCart(tx, true)));
  }

  setItem(ctx: RequestContext, body: Ecommerce.CartItemBody): Promise<Ecommerce.CartResponse> {
    return this.uow.run(ctx, {}, async (tx) => {
      const cart = await this.activeCart(tx, true);
      const units = await this.catalog.sellableUnits(tx, [body], ctx.locale);
      const unit = units.get(`${body.variantId}:${body.productUnitId}`);
      if (!unit || !unit.sellable || !unit.isSalesUnit) {
        throw new AppError('INVALID_REFERENCE', 'Article non disponible à la vente', { variantId: body.variantId });
      }
      if (Quantity.of(body.quantity).decimalPlaces() > unit.unitDecimals) {
        throw new AppError('VALIDATION_FAILED', undefined, {
          errors: [{ path: 'body.quantity', message: `${unit.unitDecimals} décimale(s) au plus`, code: 'invalid' }],
        });
      }
      await tx.db
        .insertInto('ecommerce.cart_items')
        .values({ cart_id: cart.id, variant_id: body.variantId, product_unit_id: body.productUnitId, quantity: body.quantity })
        .onConflict((oc) => oc.columns(['cart_id', 'variant_id', 'product_unit_id']).doUpdateSet({ quantity: body.quantity }))
        .execute();
      return this.render(tx, await this.touch(tx, cart));
    });
  }

  removeItem(ctx: RequestContext, itemId: string): Promise<Ecommerce.CartResponse> {
    return this.uow.run(ctx, {}, async (tx) => {
      const cart = await this.activeCart(tx, true);
      const deleted = await tx.db.deleteFrom('ecommerce.cart_items').where('id', '=', itemId).where('cart_id', '=', cart.id).executeTakeFirst();
      if (deleted.numDeletedRows === 0n) throw notFound('cart_item');
      return this.render(tx, await this.touch(tx, cart));
    });
  }

  /** Panier actif du client, verrouillé ; créé à la première utilisation. */
  async activeCart(tx: TxContext, createIfMissing: boolean): Promise<ActiveCart> {
    const userId = requireUserId(tx.ctx);
    const existing = await tx.db
      .selectFrom('ecommerce.carts')
      .select(['id', 'version', 'customer_id'])
      .where('user_id', '=', userId)
      .where('status', '=', 'ACTIVE')
      .where('channel', '=', 'WEB')
      .orderBy('created_at', 'desc')
      .forUpdate()
      .executeTakeFirst();
    if (existing?.customer_id) return { id: existing.id, version: existing.version, customerId: existing.customer_id };
    if (!createIfMissing) throw new AppError('CART_EMPTY');

    const customer = await this.sales.customerOfUser(tx, userId);
    const priceListId = customer.defaultPriceListId ?? (await this.pricing.publicPriceListId(tx));
    if (!priceListId) throw new AppError('CONFIG_MISSING', 'Aucun tarif public actif', { setting: 'catalog.price_lists(PUBLIC_B2C)' });
    const created = await tx.db
      .insertInto('ecommerce.carts')
      .values({ id: newId(), company_id: tx.ctx.companyId!, user_id: userId, customer_id: customer.id, channel: 'WEB', price_list_id: priceListId })
      .returning(['id', 'version'])
      .executeTakeFirstOrThrow();
    return { id: created.id, version: created.version, customerId: customer.id };
  }

  /** Toute modification du panier incrémente sa version (concurrence optimiste au checkout). */
  private async touch(tx: TxContext, cart: ActiveCart): Promise<ActiveCart> {
    const row = await tx.db
      .updateTable('ecommerce.carts')
      .set({ expires_at: sql<Date>`now() + interval '30 days'` })
      .where('id', '=', cart.id)
      .returning('version')
      .executeTakeFirstOrThrow();
    return { ...cart, version: row.version };
  }

  async items(tx: TxContext, cartId: string) {
    return tx.db
      .selectFrom('ecommerce.cart_items')
      .select(['id', 'variant_id', 'product_unit_id', 'quantity'])
      .where('cart_id', '=', cartId)
      .orderBy('added_at')
      .orderBy('id')
      .execute();
  }

  private async render(tx: TxContext, cart: ActiveCart): Promise<Ecommerce.CartResponse> {
    const items = await this.items(tx, cart.id);
    const quotes = await this.pricing.quote(
      tx,
      items.map((i) => ({ variantId: i.variant_id, productUnitId: i.product_unit_id, quantity: i.quantity })),
      { customerId: cart.customerId, branchId: null, channel: 'WEB' },
    );
    const units = await this.catalog.sellableUnits(
      tx,
      items.map((i) => ({ variantId: i.variant_id, productUnitId: i.product_unit_id })),
      tx.ctx.locale,
    );
    let estimated = Money.zero();
    const rendered = items.map((item, index) => {
      const quote = quotes[index] ?? null;
      const unit = units.get(`${item.variant_id}:${item.product_unit_id}`);
      if (quote) estimated = estimated.add(quote.amounts.totalInclTax);
      return {
        id: item.id,
        variantId: item.variant_id,
        productUnitId: item.product_unit_id,
        sku: unit?.sku ?? '',
        name: unit?.name ?? '',
        quantity: Quantity.of(item.quantity).toString(),
        unitPrice: quote ? quote.unitPrice.toString() : null,
        lineTotal: quote ? quote.amounts.totalInclTax.toString() : null,
      };
    });
    return { id: cart.id, status: 'ACTIVE', version: cart.version, items: rendered, estimatedTotal: estimated.toString() };
  }
}
