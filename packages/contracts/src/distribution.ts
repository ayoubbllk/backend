import { z } from 'zod';
import { CursorQuery, IsoDate, IsoDateTime, MoneyString, QuantityString, Uuid } from './common';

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
