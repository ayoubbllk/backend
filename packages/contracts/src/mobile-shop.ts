import { z } from 'zod';
import { IsoDateTime, QuantityString, Uuid } from './common';
import { CheckoutResult, ShippingMethod } from './ecommerce';

/**
 * Commande depuis l'application mobile (canal MOBILE). Le panier est tenu par
 * l'application : les articles sont envoyés avec la commande, les prix sont
 * recalculés par le serveur. Deux entrées : client connecté (adresse de son
 * compte) ou invité (nom, téléphone et adresse saisis au moment de commander).
 */

export const MobileCartItem = z.strictObject({
  variantId: Uuid,
  productUnitId: Uuid,
  quantity: QuantityString,
});
export type MobileCartItem = z.infer<typeof MobileCartItem>;

const Items = z.array(MobileCartItem).min(1).max(100);
const Coupon = z.string().trim().min(3).max(40).optional();

export const MobileQuoteBody = z.strictObject({
  items: Items,
  addressId: Uuid,
  shippingMethod: ShippingMethod,
  couponCode: Coupon,
});
export type MobileQuoteBody = z.infer<typeof MobileQuoteBody>;

export const MobileCheckoutBody = MobileQuoteBody.extend({ paymentMethod: z.enum(['COD']) });
export type MobileCheckoutBody = z.infer<typeof MobileCheckoutBody>;

const PersonName = z
  .string()
  .trim()
  .min(1)
  .max(60)
  .regex(/^[\p{L}][\p{L}' -]*$/u, 'Lettres, espaces, apostrophes et tirets seulement');

export const GuestContact = z.strictObject({
  firstName: PersonName,
  lastName: PersonName,
  phone: z.string().regex(/^\+[1-9]\d{7,14}$/, 'Téléphone au format international (+213…)'),
  email: z.email().max(254).optional(),
});
export type GuestContact = z.infer<typeof GuestContact>;

export const GuestAddress = z.strictObject({
  wilayaCode: z.number().int().min(1).max(99),
  commune: z.string().trim().min(2).max(100),
  addressLine: z.string().trim().min(3).max(300),
});
export type GuestAddress = z.infer<typeof GuestAddress>;

export const GuestQuoteBody = z.strictObject({
  items: Items,
  address: GuestAddress,
  shippingMethod: ShippingMethod,
});
export type GuestQuoteBody = z.infer<typeof GuestQuoteBody>;

export const GuestCheckoutBody = GuestQuoteBody.extend({
  contact: GuestContact,
  paymentMethod: z.enum(['COD']),
});
export type GuestCheckoutBody = z.infer<typeof GuestCheckoutBody>;

/**
 * Résultat d'une commande mobile. Le stock est réservé sans date limite : une
 * commande de produits n'est jamais annulée automatiquement, l'équipe la confirme
 * ou l'annule dans l'ERP. `reservationExpiresAt` est donc toujours null.
 */
export const MobileCheckoutResult = CheckoutResult.extend({ reservationExpiresAt: IsoDateTime.nullable() });
export type MobileCheckoutResult = z.infer<typeof MobileCheckoutResult>;
