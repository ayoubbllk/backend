import { z } from 'zod';
import { IsoDateTime, MoneyString, QuantityString, Totals, Uuid } from './common';

export const CartItemBody = z.strictObject({
  variantId: Uuid,
  productUnitId: Uuid,
  quantity: QuantityString,
});
export type CartItemBody = z.infer<typeof CartItemBody>;

export const CartResponse = z.object({
  id: Uuid,
  status: z.enum(['ACTIVE', 'CONVERTED', 'ABANDONED', 'MERGED']),
  version: z.number().int(),
  items: z.array(
    z.object({
      id: Uuid,
      variantId: Uuid,
      productUnitId: Uuid,
      sku: z.string(),
      name: z.string(),
      quantity: QuantityString,
      unitPrice: MoneyString.nullable(),
      lineTotal: MoneyString.nullable(),
    }),
  ),
  estimatedTotal: MoneyString,
});
export type CartResponse = z.infer<typeof CartResponse>;

export const ShippingMethod = z.enum(['HOME', 'STOP_DESK', 'PICKUP_STORE']);

export const CheckoutBody = z.strictObject({
  cartVersion: z.number().int().positive().describe('Version du panier affichée au client'),
  addressId: Uuid,
  shippingMethod: ShippingMethod,
  paymentMethod: z.enum(['COD']).describe('Paiement à la livraison en V1 ; le paiement en ligne arrive dans une livraison séparée'),
});
export type CheckoutBody = z.infer<typeof CheckoutBody>;

export const CheckoutResult = z.object({
  orderId: Uuid,
  orderNumber: z.string(),
  status: z.literal('PENDING'),
  totals: Totals,
  reservationExpiresAt: IsoDateTime,
});
export type CheckoutResult = z.infer<typeof CheckoutResult>;
