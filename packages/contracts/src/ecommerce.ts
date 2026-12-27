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
  couponCode: z.string().trim().min(3).max(40).optional().describe('Code promo saisi par le client'),
});
export type CheckoutBody = z.infer<typeof CheckoutBody>;

export const CheckoutQuoteBody = z.strictObject({
  addressId: Uuid,
  shippingMethod: ShippingMethod,
  couponCode: z.string().trim().min(3).max(40).optional(),
});
export type CheckoutQuoteBody = z.infer<typeof CheckoutQuoteBody>;

/** Détail des avantages appliqués par le serveur (promotions de ligne, coupon, livraison offerte). */
export const CheckoutBenefits = z.object({
  promotions: z.array(z.object({ code: z.string(), discount: MoneyString })),
  couponCode: z.string().nullable(),
  shippingFee: MoneyString,
  freeShipping: z.string().nullable().describe('Promotion ou seuil ayant offert la livraison'),
});

export const CheckoutQuote = z.object({ totals: Totals, benefits: CheckoutBenefits });
export type CheckoutQuote = z.infer<typeof CheckoutQuote>;

export const CheckoutResult = z.object({
  orderId: Uuid,
  orderNumber: z.string(),
  status: z.literal('PENDING'),
  totals: Totals,
  benefits: CheckoutBenefits,
  reservationExpiresAt: IsoDateTime,
});
export type CheckoutResult = z.infer<typeof CheckoutResult>;

// ── Livraison ──────────────────────────────────────────────────────────

const WilayaCode = z.coerce.number().int().min(1).max(99);

export const ShippingRatesQuery = z.strictObject({ wilayaCode: WilayaCode });
export type ShippingRatesQuery = z.infer<typeof ShippingRatesQuery>;

export const ShopShippingRate = z.object({
  method: ShippingMethod,
  fee: MoneyString,
  freeThreshold: MoneyString.nullable().describe('Livraison gratuite à partir de ce montant de marchandises'),
  delayDays: z.number().int().nullable(),
});
export type ShopShippingRate = z.infer<typeof ShopShippingRate>;

// ── Compte client : profil ─────────────────────────────────────────────

/** Qui est connecté : l'application choisit l'espace à ouvrir d'après `roles`. */
export const AccountProfile = z.object({
  userId: Uuid,
  displayName: z.string().nullable().describe('Nom de la fiche client ; null pour un compte du personnel sans fiche'),
  firstName: z.string().nullable(),
  lastName: z.string().nullable(),
  needsName: z.boolean().describe('Vrai : le prénom et le nom ne sont pas encore saisis, l’application les demande'),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  customerType: z.enum(['INDIVIDUAL', 'BUSINESS', 'ARTISAN']).nullable(),
  roles: z.array(z.string()).describe('Codes des rôles : CUSTOMER, ARTISAN, DISTRIBUTOR…'),
});
export type AccountProfile = z.infer<typeof AccountProfile>;

const PersonName = z
  .string()
  .trim()
  .min(1)
  .max(60)
  .regex(/^[\p{L}][\p{L}' -]*$/u, 'Lettres, espaces, apostrophes et tirets seulement');

/** « Comment vous appelez-vous ? » : écran affiché juste après le code. */
export const UpdateProfileBody = z.strictObject({ firstName: PersonName, lastName: PersonName });
export type UpdateProfileBody = z.infer<typeof UpdateProfileBody>;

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
// ============================================================ administration (lot K)

const Reason = z.string().trim().min(3).max(500);
const Wilaya = z.number().int().min(1).max(58);

export const OnlineOrderStatus = z.enum(['PENDING', 'CONFIRMED', 'PREPARING', 'READY', 'OUT_FOR_DELIVERY', 'DELIVERED', 'COMPLETED', 'CANCELLED', 'PARTIALLY_RETURNED', 'RETURNED']);
export const OnlineQueue = z.enum(['TO_CONFIRM', 'TO_SHIP', 'IN_DELIVERY', 'DONE', 'CANCELLED', 'ALL']);
export const OnlineOrderQuery = CursorQuery.extend({ queue: OnlineQueue.default('ALL'), q: z.string().trim().max(80).optional() });

export const ShipmentStatus = z.enum(['PENDING', 'PICKED', 'SHIPPED', 'IN_TRANSIT', 'DELIVERED', 'FAILED', 'RETURNED']);
export const AdminShippingMethod = z.enum(['HOME', 'STOP_DESK', 'PICKUP_STORE']);

export const Shipment = z.object({
  id: Uuid,
  method: z.enum(['HOME', 'STOP_DESK', 'PICKUP_STORE', 'INTERNAL_FLEET']),
  carrier: z.string().nullable(),
  trackingNumber: z.string().nullable(),
  status: ShipmentStatus,
  fee: MoneyString,
  shippedAt: IsoDateTime.nullable(),
  deliveredAt: IsoDateTime.nullable(),
  createdAt: IsoDateTime,
  events: z.array(z.object({ status: z.string(), occurredAt: IsoDateTime, note: z.string().nullable(), user: z.string().nullable() })),
});
export type Shipment = z.infer<typeof Shipment>;

export const OnlineOrderRow = z.object({
  id: Uuid,
  number: z.string(),
  channel: z.enum(['WEB', 'MOBILE']),
  status: OnlineOrderStatus,
  paymentStatus: z.enum(['UNPAID', 'PARTIALLY_PAID', 'PAID']),
  customerId: Uuid,
  customerName: z.string(),
  phone: z.string().nullable(),
  wilayaCode: z.number().int().nullable(),
  commune: z.string().nullable(),
  shippingMethod: z.string().nullable(),
  couponCode: z.string().nullable(),
  grandTotal: MoneyString,
  createdAt: IsoDateTime,
  reservationExpiresAt: IsoDateTime.nullable(),
  shipment: z.object({ id: Uuid, status: ShipmentStatus, carrier: z.string().nullable(), trackingNumber: z.string().nullable() }).nullable(),
});
export type OnlineOrderRow = z.infer<typeof OnlineOrderRow>;

export const OnlineOrderDetail = OnlineOrderRow.extend({
  address: z.string().nullable(),
  totals: Totals,
  benefits: z.object({
    promotions: z.array(z.object({ code: z.string(), discount: MoneyString })),
    freeShipping: z.string().nullable(),
  }),
  lines: z.array(z.object({ id: Uuid, sku: z.string(), name: z.string(), quantity: z.string(), unitPrice: MoneyString, discount: MoneyString, lineTotal: MoneyString })),
  shipments: z.array(Shipment),
  paymentAttempts: z.array(z.object({ id: Uuid, provider: z.string(), amount: MoneyString, status: z.string(), createdAt: IsoDateTime })),
});
export type OnlineOrderDetail = z.infer<typeof OnlineOrderDetail>;

export const OnlineOrderAction = z.enum(['confirm', 'prepare', 'cancel']);
export const OnlineOrderActionParam = z.strictObject({ id: Uuid, action: OnlineOrderAction });
export const OnlineOrderActionBody = z.strictObject({ reason: Reason.optional() });
export const CreateShipmentBody = z.strictObject({
  method: AdminShippingMethod.optional().describe('Par défaut : le mode choisi par le client'),
  carrier: z.string().trim().min(2).max(60).optional(),
  trackingNumber: z.string().trim().min(3).max(60).optional(),
});
export const ShipmentStatusBody = z.strictObject({
  status: z.enum(['PICKED', 'SHIPPED', 'IN_TRANSIT', 'DELIVERED', 'FAILED', 'RETURNED']),
  note: z.string().trim().max(300).optional(),
  trackingNumber: z.string().trim().min(3).max(60).optional(),
});
export const ShipmentParam = z.strictObject({ id: Uuid, childId: Uuid });

export const EcomSummary = z.object({
  toConfirm: z.number().int(),
  toShip: z.number().int(),
  inDelivery: z.number().int(),
  deliveredToday: z.number().int(),
  pendingReviews: z.number().int(),
  idleCarts: z.number().int(),
  publishedProducts: z.number().int(),
  unpublishedProducts: z.number().int(),
});

export const ShippingRate = z.object({
  id: Uuid,
  wilayaCode: z.number().int(),
  method: z.enum(['HOME', 'STOP_DESK', 'PICKUP_STORE', 'INTERNAL_FLEET']),
  fee: MoneyString,
  freeThreshold: MoneyString.nullable(),
  delayDays: z.number().int().nullable(),
});
export type ShippingRate = z.infer<typeof ShippingRate>;
export const UpsertShippingRatesBody = z.strictObject({
  wilayaCodes: z.array(Wilaya).min(1).max(58).describe('Même tarif appliqué à plusieurs wilayas'),
  method: AdminShippingMethod,
  fee: MoneyString,
  freeThreshold: MoneyString.nullable().optional().describe('Livraison offerte à partir de ce montant TTC'),
  delayDays: z.number().int().min(0).max(60).nullable().optional(),
});

export const PaymentAttemptQuery = CursorQuery.extend({ status: z.enum(['CREATED', 'REDIRECTED', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'EXPIRED']).optional() });
export const PaymentAttemptRow = z.object({
  id: Uuid,
  orderId: Uuid,
  orderNumber: z.string(),
  customerName: z.string(),
  provider: z.string(),
  amount: MoneyString,
  status: z.string(),
  providerRef: z.string().nullable(),
  paymentNumber: z.string().nullable(),
  createdAt: IsoDateTime,
});

export const ProductReviewQuery = CursorQuery.extend({ status: z.enum(['PENDING', 'PUBLISHED', 'REJECTED']).default('PENDING') });
export const ProductReviewRow = z.object({
  id: Uuid,
  productId: Uuid,
  productName: z.string(),
  customerName: z.string(),
  orderNumber: z.string().nullable(),
  rating: z.number().int(),
  comment: z.string().nullable(),
  status: z.enum(['PENDING', 'PUBLISHED', 'REJECTED']),
  createdAt: IsoDateTime,
});
export const ReviewActionParam = z.strictObject({ id: Uuid, action: z.enum(['publish', 'reject']) });
export const ReasonBody = z.strictObject({ reason: Reason });

export const CartQuery = CursorQuery.extend({ view: z.enum(['IDLE', 'ABANDONED']).default('IDLE') });
export const CartRow = z.object({
  id: Uuid,
  channel: z.enum(['WEB', 'MOBILE']),
  status: z.enum(['ACTIVE', 'CONVERTED', 'ABANDONED', 'MERGED']),
  customerName: z.string().nullable(),
  contact: z.string().nullable(),
  items: z.number().int(),
  units: z.string(),
  estimatedValue: MoneyString,
  lastActivity: IsoDateTime,
});
export const SweepCartsBody = z.strictObject({ idleDays: z.number().int().min(1).max(90) });

/** Langue de l'application mobile : celle des notifications envoyées au client (push, dans l'app, e-mail). */
export const AccountLanguageBody = z.strictObject({ locale: z.enum(['fr', 'ar']) });
export type AccountLanguageBody = z.infer<typeof AccountLanguageBody>;
