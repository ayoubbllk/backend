import { z } from 'zod';
import { CursorQuery, IsoDateTime, Uuid } from './common';

/**
 * Lot L — CRM : prospects (affectation, qualification, conversion en client), interactions
 * (client ou prospect), réclamations (affectation, traitement, résolution motivée),
 * consentements par canal (aucune campagne sans consentement actif).
 */

const Reason = z.string().trim().min(3).max(500);
const Phone = z.string().regex(/^\+\d{8,15}$/, 'Téléphone au format international (+213…)');

export const LeadSource = z.enum(['WEB', 'MOBILE', 'PHONE', 'VISIT', 'REFERRAL', 'EVENT', 'OTHER']);
export const LeadStatus = z.enum(['NEW', 'CONTACTED', 'QUALIFIED', 'CONVERTED', 'LOST']);
export const InteractionChannel = z.enum(['PHONE', 'EMAIL', 'SMS', 'WHATSAPP', 'VISIT', 'IN_APP', 'OTHER']);
export const InteractionType = z.enum(['CALL', 'VISIT', 'MESSAGE', 'NOTE', 'MEETING']);
export const ComplaintStatus = z.enum(['OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED', 'REJECTED']);
export const ConsentChannel = z.enum(['SMS', 'EMAIL', 'PUSH', 'WHATSAPP']);

export const CrmSummary = z.object({
  newLeads: z.number().int(),
  myLeads: z.number().int(),
  openComplaints: z.number().int(),
  myComplaints: z.number().int(),
  overdueComplaints: z.number().int().describe('Ouvertes depuis plus de 72 h'),
  convertedThisMonth: z.number().int(),
});

export const LeadListQuery = CursorQuery.extend({
  status: LeadStatus.optional(),
  mine: z.coerce.boolean().optional(),
  q: z.string().trim().max(80).optional(),
});
export const Lead = z.object({
  id: Uuid,
  name: z.string(),
  phone: z.string().nullable(),
  source: LeadSource,
  status: LeadStatus,
  ownerUserId: Uuid.nullable(),
  ownerName: z.string().nullable(),
  convertedCustomerId: Uuid.nullable(),
  convertedCustomerName: z.string().nullable(),
  lastInteractionAt: IsoDateTime.nullable(),
  createdAt: IsoDateTime,
});
export type Lead = z.infer<typeof Lead>;
export const CreateLeadBody = z.strictObject({
  name: z.string().trim().min(2).max(120),
  phone: Phone.optional(),
  source: LeadSource,
  ownerUserId: Uuid.optional(),
  note: z.string().trim().min(3).max(2000).optional().describe('Première note (interaction de type NOTE)'),
});
export const UpdateLeadBody = z.strictObject({
  name: z.string().trim().min(2).max(120).optional(),
  phone: Phone.nullable().optional(),
  status: z.enum(['NEW', 'CONTACTED', 'QUALIFIED', 'LOST']).optional(),
  ownerUserId: Uuid.nullable().optional(),
  reason: Reason.optional().describe('Obligatoire pour un prospect perdu'),
});
export const ConvertLeadBody = z.strictObject({ type: z.enum(['INDIVIDUAL', 'BUSINESS']) });

export const InteractionQuery = CursorQuery.extend({ customerId: Uuid.optional(), leadId: Uuid.optional() });
export const Interaction = z.object({
  id: Uuid,
  customerId: Uuid.nullable(),
  leadId: Uuid.nullable(),
  targetName: z.string(),
  channel: InteractionChannel,
  type: InteractionType,
  notes: z.string(),
  userName: z.string().nullable(),
  occurredAt: IsoDateTime,
});
export type Interaction = z.infer<typeof Interaction>;
export const CreateInteractionBody = z
  .strictObject({
    customerId: Uuid.optional(),
    leadId: Uuid.optional(),
    channel: InteractionChannel,
    type: InteractionType,
    notes: z.string().trim().min(3).max(4000),
    occurredAt: IsoDateTime.optional(),
  })
  .refine((b) => (b.customerId === undefined) !== (b.leadId === undefined), { message: 'Un client ou un prospect, l’un des deux', path: ['customerId'] });

export const ComplaintListQuery = CursorQuery.extend({
  status: ComplaintStatus.optional(),
  mine: z.coerce.boolean().optional(),
  customerId: Uuid.optional(),
});
export const Complaint = z.object({
  id: Uuid,
  customerId: Uuid,
  customerName: z.string(),
  orderId: Uuid.nullable(),
  orderNumber: z.string().nullable(),
  subject: z.string(),
  status: ComplaintStatus,
  assignedTo: Uuid.nullable(),
  assignedName: z.string().nullable(),
  createdAt: IsoDateTime,
  createdByName: z.string().nullable(),
  resolvedAt: IsoDateTime.nullable(),
  ageHours: z.number().int(),
});
export type Complaint = z.infer<typeof Complaint>;
export const ComplaintDetail = Complaint.extend({
  history: z.array(z.object({ at: IsoDateTime, user: z.string().nullable(), event: z.string(), reason: z.string().nullable() })),
});
export type ComplaintDetail = z.infer<typeof ComplaintDetail>;
export const CreateComplaintBody = z.strictObject({
  customerId: Uuid,
  orderId: Uuid.optional(),
  subject: z.string().trim().min(5).max(2000),
  assignedTo: Uuid.optional(),
});
export const AssignComplaintBody = z.strictObject({ userId: Uuid });
export const ComplaintStatusBody = z.strictObject({ status: z.enum(['IN_PROGRESS', 'RESOLVED', 'CLOSED', 'REJECTED']), reason: Reason });

export const CrmUser = z.object({ id: Uuid, label: z.string() });
export type CrmUser = z.infer<typeof CrmUser>;

export const Consent = z.object({
  channel: ConsentChannel,
  active: z.boolean(),
  grantedAt: IsoDateTime.nullable(),
  revokedAt: IsoDateTime.nullable(),
  history: z.array(z.object({ grantedAt: IsoDateTime, revokedAt: IsoDateTime.nullable() })),
});
export type Consent = z.infer<typeof Consent>;
export const SetConsentBody = z.strictObject({ channel: ConsentChannel, granted: z.boolean(), reason: Reason });

export const CustomerRelation = z.object({
  customerId: Uuid,
  customerName: z.string(),
  interactions: z.array(Interaction),
  complaints: z.array(Complaint),
  consents: z.array(Consent),
});
export type CustomerRelation = z.infer<typeof CustomerRelation>;

// ------------------------------------------------------------ réclamation envoyée par le client (application mobile)

export const ClientComplaintReason = z.enum(['MISSING_ITEM', 'DAMAGED', 'WRONG_ITEM', 'LATE', 'DELIVERY', 'PAYMENT', 'OTHER']);
export type ClientComplaintReason = z.infer<typeof ClientComplaintReason>;
export const CreateClientComplaintBody = z.strictObject({
  orderId: Uuid.optional().describe('Commande concernée (une des miennes)'),
  reason: ClientComplaintReason,
  message: z.string().trim().min(10).max(1000),
});
export type CreateClientComplaintBody = z.infer<typeof CreateClientComplaintBody>;
export const ClientComplaint = z.object({
  id: Uuid,
  orderId: Uuid.nullable(),
  orderNumber: z.string().nullable(),
  reason: ClientComplaintReason,
  message: z.string(),
  status: ComplaintStatus,
  createdAt: IsoDateTime,
  resolvedAt: IsoDateTime.nullable(),
  history: z.array(z.object({ at: IsoDateTime, status: ComplaintStatus })),
});
export type ClientComplaint = z.infer<typeof ClientComplaint>;
