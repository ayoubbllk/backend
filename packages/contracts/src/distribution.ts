import { z } from 'zod';
import { CursorQuery, IsoDate, IsoDateTime, MoneyString, QuantityString, Totals, Uuid, UuidV7 } from './common';

/** Lot G — distribution : flotte, distributeurs, zones, tournées, chargements, livraisons, clôture. */

const Reason = z.string().trim().min(3).max(500);

export const Vehicle = z.object({
  id: Uuid,
  plate: z.string(),
  model: z.string().nullable(),
  capacityKg: z.string().nullable(),
  status: z.enum(['ACTIVE', 'MAINTENANCE', 'INACTIVE', 'ARCHIVED']),
  branchId: Uuid,
  branchName: z.string(),
  stockLocationId: Uuid,
  stockLocationCode: z.string(),
  stockValue: z.string(),
  stockLines: z.number().int(),
  todayRoute: z.string().nullable(),
});
export type Vehicle = z.infer<typeof Vehicle>;

export const CreateVehicleBody = z.strictObject({
  branchId: Uuid,
  plate: z.string().trim().regex(/^[0-9A-Z -]{5,20}$/, 'Immatriculation : chiffres, lettres, tirets'),
  model: z.string().trim().min(2).max(60).optional(),
  capacityKg: z.string().regex(/^\d{1,7}(\.\d{1,2})?$/).optional(),
});
export type CreateVehicleBody = z.infer<typeof CreateVehicleBody>;

export const UpdateVehicleBody = z.strictObject({ status: z.enum(['ACTIVE', 'MAINTENANCE', 'INACTIVE']), reason: Reason });
export type UpdateVehicleBody = z.infer<typeof UpdateVehicleBody>;

export const Distributor = z.object({
  id: Uuid,
  name: z.string(),
  userLabel: z.string().nullable(),
  licenseNo: z.string().nullable(),
  maxCreditPerSale: MoneyString,
  status: z.enum(['ACTIVE', 'SUSPENDED', 'ARCHIVED']),
  walletAccountId: Uuid,
  walletBalance: z.string(),
  branchName: z.string().nullable(),
  routesThisMonth: z.number().int(),
});
export type Distributor = z.infer<typeof Distributor>;

export const Zone = z.object({ id: Uuid, name: z.string(), branchId: Uuid, branchName: z.string(), routeCount: z.number().int() });
export type Zone = z.infer<typeof Zone>;
export const CreateZoneBody = z.strictObject({ branchId: Uuid, name: z.string().trim().min(2).max(80) });
export type CreateZoneBody = z.infer<typeof CreateZoneBody>;

// ---------------------------------------------------------------- tournées

export const RouteStatus = z.enum(['PLANNED', 'LOADED', 'IN_PROGRESS', 'SUBMITTED', 'RECONCILED', 'CANCELLED']);

export const RouteListQuery = CursorQuery.extend({
  status: RouteStatus.optional(),
  from: IsoDate.optional(),
  to: IsoDate.optional(),
});
export type RouteListQuery = z.infer<typeof RouteListQuery>;

export const RouteSummary = z.object({
  id: Uuid,
  number: z.string(),
  status: RouteStatus,
  plannedDate: IsoDate,
  branchId: Uuid,
  branchName: z.string(),
  distributorId: Uuid,
  distributorName: z.string(),
  vehicleId: Uuid,
  vehiclePlate: z.string(),
  zoneName: z.string().nullable(),
  stopCount: z.number().int(),
  doneStops: z.number().int(),
  deliveryCount: z.number().int(),
  deliveredCount: z.number().int(),
  startedAt: IsoDateTime.nullable(),
  endedAt: IsoDateTime.nullable(),
  cashDifference: z.string().nullable(),
});
export type RouteSummary = z.infer<typeof RouteSummary>;

const LoadLine = z.object({ variantId: Uuid, sku: z.string(), name: z.string(), quantity: z.string(), forOrders: z.boolean() });

export const RouteDetail = RouteSummary.extend({
  vehicleLocationId: Uuid,
  walletAccountId: Uuid,
  walletBalance: z.string(),
  stops: z.array(
    z.object({
      id: Uuid,
      seq: z.number().int(),
      type: z.enum(['DELIVERY', 'VISIT', 'PICKUP']),
      status: z.enum(['PENDING', 'ARRIVED', 'DONE', 'SKIPPED', 'FAILED']),
      customerId: Uuid.nullable(),
      customerName: z.string().nullable(),
      address: z.string().nullable(),
      plannedTime: z.string().nullable(),
      delivery: z
        .object({
          id: Uuid,
          status: z.enum(['ASSIGNED', 'DELIVERED', 'PARTIAL', 'FAILED', 'CANCELLED']),
          orderId: Uuid,
          orderNumber: z.string(),
          orderTotal: MoneyString,
          orderPaid: MoneyString,
          failureReason: z.string().nullable(),
          deliveredAt: IsoDateTime.nullable(),
        })
        .nullable(),
    }),
  ),
  loads: z.array(
    z.object({
      id: Uuid,
      type: z.enum(['LOAD', 'UNLOAD']),
      status: z.enum(['DRAFT', 'VALIDATED', 'CANCELLED']),
      transferNumber: z.string(),
      fromCode: z.string(),
      toCode: z.string(),
      validatedByName: z.string().nullable(),
      lines: z.array(LoadLine),
    }),
  ),
  vehicleStock: z.array(z.object({ variantId: Uuid, sku: z.string(), name: z.string(), onHand: z.string(), reserved: z.string() })),
  reconciliation: z
    .object({
      id: Uuid.nullable(),
      status: z.enum(['LIVE', 'DRAFT', 'SUBMITTED', 'VALIDATED', 'DISPUTED']),
      cashExpected: MoneyString,
      cashDeclared: MoneyString,
      cashDifference: z.string(),
      submittedByName: z.string().nullable(),
      validatedByName: z.string().nullable(),
      lines: z.array(
        z.object({
          variantId: Uuid,
          sku: z.string(),
          name: z.string(),
          loaded: z.string(),
          returned: z.string(),
          soldDirect: z.string(),
          delivered: z.string(),
          damaged: z.string(),
          unloaded: z.string(),
          remainingExpected: z.string(),
          remainingCounted: z.string().nullable(),
          difference: z.string().nullable(),
        }),
      ),
    })
    .nullable(),
  lastPosition: z.object({ lat: z.number(), lng: z.number(), recordedAt: IsoDateTime, speedKmh: z.number().nullable(), battery: z.number().nullable() }).nullable(),
});
export type RouteDetail = z.infer<typeof RouteDetail>;

export const CreateRouteBody = z.strictObject({
  distributorId: Uuid,
  vehicleId: Uuid,
  zoneId: Uuid.optional(),
  plannedDate: IsoDate,
});
export type CreateRouteBody = z.infer<typeof CreateRouteBody>;

export const AddStopBody = z
  .strictObject({
    type: z.enum(['DELIVERY', 'VISIT', 'PICKUP']),
    customerId: Uuid.optional(),
    orderId: Uuid.optional().describe('Commande confirmée à livrer (type DELIVERY)'),
    plannedTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
    addressId: Uuid.optional().describe('Adresse du client pour cet arrêt (sinon son adresse par défaut)'),
  })
  .refine((b) => b.type !== 'DELIVERY' || !!b.orderId, { message: 'Une livraison porte une commande', path: ['orderId'] })
  .refine((b) => b.type === 'DELIVERY' || !!b.customerId, { message: 'Client obligatoire', path: ['customerId'] });
export type AddStopBody = z.infer<typeof AddStopBody>;

export const StopParam = z.strictObject({ id: Uuid, childId: Uuid });

export const LoadBody = z.strictObject({
  fromLocationId: Uuid,
  lines: z.array(z.strictObject({ variantId: Uuid, quantity: QuantityString })).max(300).default([]),
});
export type LoadBody = z.infer<typeof LoadBody>;

export const UnloadBody = z.strictObject({
  toLocationId: Uuid,
  lines: z.array(z.strictObject({ variantId: Uuid, quantity: QuantityString })).max(300).default([]),
});
export type UnloadBody = z.infer<typeof UnloadBody>;

export const DeliveryOutcomeBody = z
  .strictObject({
    outcome: z.enum(['DELIVERED', 'FAILED']),
    collectedCash: MoneyString.optional().describe('Espèces encaissées à la livraison (portefeuille du distributeur)'),
    failureReason: Reason.optional(),
  })
  .refine((b) => b.outcome !== 'FAILED' || !!b.failureReason, { message: 'Motif obligatoire', path: ['failureReason'] });
export type DeliveryOutcomeBody = z.infer<typeof DeliveryOutcomeBody>;

export const SubmitRouteBody = z.strictObject({ cashDeclared: MoneyString });
export type SubmitRouteBody = z.infer<typeof SubmitRouteBody>;

export const ValidateReconciliationBody = z.strictObject({
  counted: z.array(z.strictObject({ variantId: Uuid, remainingCounted: z.string().regex(/^\d{1,11}(\.\d{1,3})?$/) })).max(500).default([]),
  reason: Reason,
});
export type ValidateReconciliationBody = z.infer<typeof ValidateReconciliationBody>;

export const RouteAction = z.enum(['start', 'cancel']);
export const RouteActionParam = z.strictObject({ id: Uuid, action: RouteAction });
export const OptionalReasonBody = z.strictObject({ reason: Reason.optional() });

// ---------------------------------------------------------------------------
// Application mobile du distributeur (mobile/v1/distribution) : ce que le téléphone lit et envoie
// ---------------------------------------------------------------------------

export const GeoPoint = z.strictObject({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});
export type GeoPoint = z.infer<typeof GeoPoint>;

export const StopStatus = z.enum(['PENDING', 'ARRIVED', 'DONE', 'SKIPPED', 'FAILED']);

export const DeliveryStatus = z.enum(['ASSIGNED', 'DELIVERED', 'PARTIAL', 'FAILED', 'CANCELLED']);

/** Raison d'un échec de livraison (choisie par le distributeur). */
export const FailureReason = z.enum(['CUSTOMER_ABSENT', 'ADDRESS_NOT_FOUND', 'CUSTOMER_REFUSED', 'NO_MONEY', 'OTHER']);
export type FailureReason = z.infer<typeof FailureReason>;

/** Commande à livrer à un arrêt. */
export const StopDelivery = z.object({
  id: Uuid.describe('Identifiant de la livraison (à envoyer à /deliveries/{id}/confirm)'),
  status: DeliveryStatus,
  failureReason: z.string().nullable(),
  orderId: Uuid,
  orderNumber: z.string(),
  paymentStatus: z.string(),
  grandTotal: MoneyString,
  alreadyPaid: MoneyString.describe('Déjà payé avant la livraison (paiement en ligne)'),
  lines: z.array(
    z.object({
      orderLineId: Uuid,
      variantId: Uuid,
      sku: z.string(),
      productName: z.string(),
      quantity: z.string(),
      unitPrice: MoneyString,
      lineTotal: MoneyString,
    }),
  ),
});
export type StopDelivery = z.infer<typeof StopDelivery>;

export const RouteStop = z.object({
  id: Uuid,
  seq: z.number().int(),
  type: z.enum(['DELIVERY', 'VISIT', 'PICKUP']),
  status: StopStatus,
  plannedTime: z.string().nullable().describe('Heure prévue HH:MM:SS, ou null'),
  arrivedAt: IsoDateTime.nullable(),
  departedAt: IsoDateTime.nullable(),
  customer: z.object({ id: Uuid, name: z.string(), phone: z.string().nullable() }).nullable(),
  address: z
    .object({ line: z.string(), commune: z.string(), wilayaCode: z.number().int(), phone: z.string().nullable(), location: GeoPoint.nullable() })
    .nullable(),
  deliveries: z.array(StopDelivery).describe('Commandes à livrer à cet arrêt (vide pour une visite)'),
  salesCount: z.number().int().optional().describe('Ventes directes faites à cet arrêt (> 0 : échec impossible)'),
});
export type RouteStop = z.infer<typeof RouteStop>;

/** Tournée du distributeur : véhicule, zone et arrêts dans l'ordre. */
export const MyRoute = z.object({
  id: Uuid,
  number: z.string(),
  plannedDate: IsoDate,
  status: RouteStatus.describe('LOADED : camion chargé, la tournée peut démarrer ; IN_PROGRESS : en cours (GPS actif)'),
  startedAt: IsoDateTime.nullable(),
  endedAt: IsoDateTime.nullable(),
  vehicle: z.object({ id: Uuid, plate: z.string(), model: z.string().nullable() }),
  zoneName: z.string().nullable(),
  stops: z.array(RouteStop),
});
export type MyRoute = z.infer<typeof MyRoute>;

/** Horodatage de l'appareil : l'action a pu être faite hors ligne et envoyée plus tard. */
const DeviceAction = {
  occurredAt: IsoDateTime.describe('Heure de l’action sur le téléphone'),
  location: GeoPoint.optional(),
};

export const StartRouteBody = z.strictObject(DeviceAction);
export type StartRouteBody = z.infer<typeof StartRouteBody>;

export const ArriveStopBody = z.strictObject(DeviceAction);
export type ArriveStopBody = z.infer<typeof ArriveStopBody>;

export const CompleteStopBody = z
  .strictObject({
    ...DeviceAction,
    outcome: z.enum(['DONE', 'SKIPPED', 'FAILED']).describe('DONE : fait ; SKIPPED : reporté ; FAILED : échec'),
    failureReason: FailureReason.optional().describe('Obligatoire si FAILED'),
    note: z.string().trim().min(1).max(500).optional(),
  })
  .refine((b) => b.outcome !== 'FAILED' || b.failureReason !== undefined, {
    path: ['failureReason'],
    message: 'Raison obligatoire pour un échec',
  });
export type CompleteStopBody = z.infer<typeof CompleteStopBody>;

export const RouteEventsBody = z.strictObject({
  events: z
    .array(
      z.strictObject({
        type: z.enum(['PAUSE', 'RESUME', 'NETWORK_LOST', 'NETWORK_RESTORED', 'GPS_DISABLED']),
        ...DeviceAction,
      }),
    )
    .min(1)
    .max(100),
});
export type RouteEventsBody = z.infer<typeof RouteEventsBody>;

/** Lot de positions GPS (30 à 60 en général) ; renvoyer un lot déjà reçu ne crée pas de doublon. */
export const PositionsBody = z.strictObject({
  points: z
    .array(
      z.strictObject({
        recordedAt: IsoDateTime,
        lat: z.number().min(-90).max(90),
        lng: z.number().min(-180).max(180),
        accuracyM: z.number().min(0).max(10_000),
        speedKmh: z.number().min(0).max(300).optional(),
        battery: z.number().int().min(0).max(100).optional(),
      }),
    )
    .min(1)
    .max(200),
});
export type PositionsBody = z.infer<typeof PositionsBody>;

export const PositionsResult = z.object({
  accepted: z.number().int().describe('Points enregistrés'),
  ignored: z.number().int().describe('Doublons ou points hors de la tournée (trop anciens, dans le futur)'),
});
export type PositionsResult = z.infer<typeof PositionsResult>;

export const VehicleStockLine = z.object({
  variantId: Uuid,
  sku: z.string(),
  productName: z.string(),
  onHand: z.string().describe('Quantité dans le camion (chaîne décimale)'),
  reserved: z.string(),
  available: z.string(),
});
export type VehicleStockLine = z.infer<typeof VehicleStockLine>;

// ---------------------------------------------------------------------------
// Livraison d'une commande existante
// ---------------------------------------------------------------------------

export const ConfirmDeliveryBody = z.strictObject({
  ...DeviceAction,
  lines: z
    .array(z.strictObject({ orderLineId: Uuid, quantity: QuantityString.describe('Quantité remise au client (≤ commandée)') }))
    .min(1)
    .max(200)
    .describe('Lignes livrées ; une ligne absente = rien livré pour cette ligne'),
  cashCollected: MoneyString.default('0').describe('Espèces encaissées à la livraison (≤ reste à payer)'),
  proofAttachmentId: Uuid.optional().describe('Photo ou signature déjà envoyée'),
});
export type ConfirmDeliveryBody = z.infer<typeof ConfirmDeliveryBody>;

export const DeliveryResult = z.object({
  id: Uuid,
  status: z.enum(['DELIVERED', 'PARTIAL']),
  orderId: Uuid,
  orderNumber: z.string(),
  deliveredAmount: MoneyString.describe('Valeur de la marchandise remise'),
  paid: MoneyString.describe('Total payé (avant + à la livraison)'),
  onCredit: MoneyString.describe('Reste dû par le client'),
  paymentStatus: z.string(),
});
export type DeliveryResult = z.infer<typeof DeliveryResult>;

// ---------------------------------------------------------------------------
// Vente directe terrain
// ---------------------------------------------------------------------------

export const SaleOfferQuery = z.strictObject({ customerId: Uuid.optional() });
export type SaleOfferQuery = z.infer<typeof SaleOfferQuery>;

/** Article vendable depuis le camion, avec ses unités de vente et le prix du client. */
export const SaleOfferLine = z.object({
  variantId: Uuid,
  sku: z.string(),
  productName: z.string(),
  available: z.string().describe('Quantité disponible dans le camion (unité de base)'),
  units: z.array(
    z.object({
      productUnitId: Uuid,
      unitCode: z.string(),
      factor: z.string().describe('Nombre d’unités de base dans cette unité'),
      unitPrice: MoneyString.nullable().describe('Prix pour ce client ; null si aucun tarif'),
      taxRate: z.string().optional().describe('Taux de TVA en pourcentage, ex. "19.00"'),
      pricesIncludeTax: z.boolean().optional().describe('false : unitPrice est HT (tarif pro), la TVA s’ajoute au total à encaisser'),
    }),
  ),
});
export type SaleOfferLine = z.infer<typeof SaleOfferLine>;

export const FieldSaleBody = z
  .strictObject({
    ...DeviceAction,
    clientOperationId: UuidV7.describe('UUIDv7 généré par le téléphone : renvoyer la même vente ne la crée pas deux fois'),
    stopId: Uuid.optional().describe('Arrêt de la tournée ; son client est pris par défaut'),
    customerId: Uuid.optional().describe('Client ; absent = vente comptoir au comptant'),
    lines: z
      .array(
        z.strictObject({
          variantId: Uuid,
          productUnitId: Uuid,
          quantity: QuantityString,
          expectedUnitPrice: MoneyString.optional().describe('Prix affiché ; s’il a changé, 409 PRICE_CHANGED'),
        }),
      )
      .min(1)
      .max(100),
    payment: z.enum(['CASH', 'CREDIT']).describe('CASH : tout payé en espèces ; CREDIT : à crédit (acompte possible)'),
    cashAmount: MoneyString.optional().describe('Acompte en espèces pour une vente à crédit'),
  })
  .refine((b) => b.payment === 'CREDIT' || b.cashAmount === undefined, {
    path: ['cashAmount'],
    message: 'Acompte seulement pour une vente à crédit',
  });
export type FieldSaleBody = z.infer<typeof FieldSaleBody>;

/** Reçu d'une vente terrain (aussi renvoyé par GET /field-sales/{id}). */
export const FieldSaleReceipt = z.object({
  orderId: Uuid,
  orderNumber: z.string(),
  routeNumber: z.string(),
  soldAt: IsoDateTime,
  customer: z.object({ id: Uuid, code: z.string(), name: z.string() }).nullable(),
  lines: z.array(
    z.object({
      lineNo: z.number().int(),
      sku: z.string(),
      productName: z.string(),
      quantity: z.string(),
      unitPrice: MoneyString,
      lineTotal: MoneyString,
    }),
  ),
  totals: Totals,
  paid: MoneyString,
  onCredit: MoneyString,
  paymentStatus: z.string(),
});
export type FieldSaleReceipt = z.infer<typeof FieldSaleReceipt>;

// ---------------------------------------------------------------------------
// Retours collectés chez le client
// ---------------------------------------------------------------------------

export const ReturnReason = z.enum(['CUSTOMER_REFUSAL', 'DAMAGED', 'DELIVERY_ERROR', 'OTHER']);

export const ReturnableQuery = z.strictObject({ customerId: Uuid });
export type ReturnableQuery = z.infer<typeof ReturnableQuery>;

export const ReturnableLine = z.object({
  orderId: Uuid,
  orderNumber: z.string(),
  orderedAt: IsoDateTime,
  orderLineId: Uuid,
  variantId: Uuid,
  sku: z.string(),
  productName: z.string(),
  quantity: z.string().describe('Quantité vendue'),
  returnable: z.string().describe('Quantité encore retournable'),
});
export type ReturnableLine = z.infer<typeof ReturnableLine>;

export const RouteReturnBody = z.strictObject({
  ...DeviceAction,
  clientOperationId: UuidV7,
  stopId: Uuid.optional(),
  lines: z
    .array(
      z.strictObject({
        orderLineId: Uuid,
        quantity: QuantityString,
        reason: ReturnReason,
        note: z.string().trim().min(1).max(500).optional(),
      }),
    )
    .min(1)
    .max(100),
});
export type RouteReturnBody = z.infer<typeof RouteReturnBody>;

export const RouteReturnResult = z.object({
  returns: z.array(z.object({ id: Uuid, number: z.string(), orderId: Uuid, status: z.literal('RECEIVED') })),
});
export type RouteReturnResult = z.infer<typeof RouteReturnResult>;

// ---------------------------------------------------------------------------
// Dépenses de tournée
// ---------------------------------------------------------------------------

export const ExpenseCategory = z.object({ id: Uuid, code: z.string(), name: z.string() });
export type ExpenseCategory = z.infer<typeof ExpenseCategory>;

export const RouteExpenseBody = z.strictObject({
  ...DeviceAction,
  clientOperationId: UuidV7,
  categoryId: Uuid,
  amount: MoneyString.refine((v) => Number(v) > 0, 'Montant strictement positif'),
  description: z.string().trim().min(1).max(500).optional(),
  attachmentId: Uuid.optional().describe('Photo du ticket déjà envoyée'),
});
export type RouteExpenseBody = z.infer<typeof RouteExpenseBody>;

export const RouteExpense = z.object({
  id: Uuid,
  categoryId: Uuid,
  amount: MoneyString,
  expenseDate: IsoDate,
  description: z.string().nullable(),
  status: z.string().describe('SUBMITTED : en attente de validation dans l’ERP'),
});
export type RouteExpense = z.infer<typeof RouteExpense>;

// ---------------------------------------------------------------------------
// Clôture du soir
// ---------------------------------------------------------------------------

export const ClosingStockLine = z.object({
  variantId: Uuid,
  sku: z.string(),
  productName: z.string(),
  loaded: z.string(),
  returned: z.string(),
  soldDirect: z.string(),
  delivered: z.string(),
  damaged: z.string(),
  unloaded: z.string(),
  remainingExpected: z.string().describe('Doit rester dans le camion'),
});

export const ClosingData = z.object({
  routeId: Uuid,
  routeNumber: z.string(),
  status: RouteStatus,
  stops: z.object({ total: z.number().int(), done: z.number().int(), failed: z.number().int(), pending: z.number().int() }),
  pendingDeliveries: z.number().int().describe('Livraisons ni confirmées ni en échec : à traiter avant la clôture'),
  cashExpected: MoneyString.describe('Espèces encaissées pendant la tournée'),
  expensesSubmitted: MoneyString.describe('Dépenses déclarées (validées dans l’ERP)'),
  stock: z.array(ClosingStockLine),
});
export type ClosingData = z.infer<typeof ClosingData>;

export const SubmitClosingBody = z.strictObject({
  cashDeclared: MoneyString.describe('Espèces comptées par le distributeur'),
  counted: z
    .array(z.strictObject({ variantId: Uuid, quantity: z.string().regex(/^\d{1,11}(\.\d{1,3})?$/) }))
    .max(500)
    .default([])
    .describe('Stock compté dans le camion (facultatif)'),
});
export type SubmitClosingBody = z.infer<typeof SubmitClosingBody>;

export const ClosingResult = z.object({
  reconciliationId: Uuid,
  status: z.string().describe('SUBMITTED : en attente de validation dans l’ERP'),
  cashExpected: MoneyString,
  cashDeclared: MoneyString,
  cashDifference: z.string(),
});
export type ClosingResult = z.infer<typeof ClosingResult>;
