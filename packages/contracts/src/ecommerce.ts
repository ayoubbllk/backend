import { z } from 'zod';
import { CursorQuery, IsoDateTime, MoneyString, QuantityString, Totals, Uuid } from './common';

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

// ── Livraison ──────────────────────────────────────────────────────────

const WilayaCode = z.coerce.number().int().min(1).max(99);

export const ShippingRatesQuery = z.strictObject({ wilayaCode: WilayaCode });
export type ShippingRatesQuery = z.infer<typeof ShippingRatesQuery>;

export const ShippingRate = z.object({
  method: ShippingMethod,
  fee: MoneyString,
  freeThreshold: MoneyString.nullable().describe('Livraison gratuite à partir de ce montant de marchandises'),
  delayDays: z.number().int().nullable(),
});
export type ShippingRate = z.infer<typeof ShippingRate>;

// ── Compte client : commandes ──────────────────────────────────────────

const OrderStatus = z.enum(['DRAFT', 'PENDING', 'CONFIRMED', 'COMPLETED', 'CANCELLED']);

export const MyOrderListQuery = CursorQuery.extend({ status: OrderStatus.optional() });
export type MyOrderListQuery = z.infer<typeof MyOrderListQuery>;

export const MyOrderSummary = z.object({
  id: Uuid,
  number: z.string(),
  channel: z.string(),
  status: z.string(),
  paymentStatus: z.string(),
  fulfillmentStatus: z.string(),
  grandTotal: MoneyString,
  currency: z.string(),
  itemCount: z.number().int(),
  createdAt: IsoDateTime,
});
export type MyOrderSummary = z.infer<typeof MyOrderSummary>;

/** Commande vue par le client : sans données internes (agence, magasin, coûts). */
export const MyOrderDetail = z.object({
  id: Uuid,
  number: z.string(),
  channel: z.string(),
  status: z.string(),
  paymentStatus: z.string(),
  fulfillmentStatus: z.string(),
  currency: z.string(),
  totals: Totals,
  shipping: z.record(z.string(), z.unknown()).nullable().describe('Adresse et mode de livraison figés à la commande'),
  createdAt: IsoDateTime,
  confirmedAt: IsoDateTime.nullable(),
  lines: z.array(
    z.object({
      lineNo: z.number().int(),
      variantId: Uuid,
      sku: z.string(),
      name: z.string(),
      quantity: QuantityString,
      unitPrice: MoneyString,
      discountAmount: MoneyString,
      lineTotal: MoneyString,
    }),
  ),
});
export type MyOrderDetail = z.infer<typeof MyOrderDetail>;

export const OrderTracking = z.object({
  orderId: Uuid,
  shipments: z.array(
    z.object({
      id: Uuid,
      method: z.string(),
      carrier: z.string().nullable(),
      trackingNumber: z.string().nullable(),
      status: z.string(),
      shippedAt: IsoDateTime.nullable(),
      deliveredAt: IsoDateTime.nullable(),
      events: z.array(z.object({ status: z.string(), occurredAt: IsoDateTime })),
    }),
  ),
});
export type OrderTracking = z.infer<typeof OrderTracking>;

// ── Compte client : adresses ───────────────────────────────────────────

const Phone = z.string().regex(/^\+\d{8,15}$/, 'Téléphone au format international (+213…)');

export const CustomerAddress = z.object({
  id: Uuid,
  label: z.string(),
  wilayaCode: z.number().int(),
  commune: z.string(),
  addressLine: z.string(),
  phone: z.string().nullable(),
  isDefault: z.boolean(),
});
export type CustomerAddress = z.infer<typeof CustomerAddress>;

export const CreateAddressBody = z.strictObject({
  label: z.string().trim().min(1).max(50),
  wilayaCode: z.number().int().min(1).max(99),
  commune: z.string().trim().min(2).max(100),
  addressLine: z.string().trim().min(3).max(300),
  phone: Phone.optional(),
  isDefault: z.boolean().default(false),
  location: z.strictObject({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }).optional(),
});
export type CreateAddressBody = z.infer<typeof CreateAddressBody>;
