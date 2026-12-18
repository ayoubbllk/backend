import { z } from 'zod';
import { IsoDate, IsoDateTime, MoneyString, Uuid } from './common';
import { RequestStatus } from './artisan';

/**
 * Demande d'intervention envoyée par un client depuis l'application (compte
 * obligatoire). Elle arrive dans l'ERP (« Demandes de service ») où l'équipe
 * sollicite les artisans, saisit les devis et fixe le rendez-vous. Les photos et
 * la vidéo sont envoyées après la création, une par une.
 */

export const ClientRequestBody = z.strictObject({
  specialtyCode: z.string().trim().min(2).max(40).describe('Code du métier (PLUMBER, ELECTRICIAN…)'),
  description: z.string().trim().min(10, 'Décrivez le besoin en quelques mots (10 caractères au moins)').max(2000),
  addressId: Uuid.describe('Adresse du compte où intervenir'),
  desiredDate: IsoDate.optional().describe('Date souhaitée, aujourd’hui ou plus tard'),
});
export type ClientRequestBody = z.infer<typeof ClientRequestBody>;

export const ClientRequestIdParam = z.strictObject({ id: Uuid });
export const ClientRequestFileParam = z.strictObject({ id: Uuid, attachmentId: Uuid });

export const AttachmentKind = z.enum(['PHOTO', 'VIDEO']);
export type AttachmentKind = z.infer<typeof AttachmentKind>;

export const ClientRequestAttachment = z.object({
  id: Uuid,
  kind: AttachmentKind,
  mime: z.string(),
  sizeBytes: z.number().int(),
  createdAt: IsoDateTime,
});
export type ClientRequestAttachment = z.infer<typeof ClientRequestAttachment>;

export const ClientRequestSummary = z.object({
  id: Uuid,
  number: z.string().describe('Référence courte affichée au client (DI-XXXXXX)'),
  specialtyCode: z.string(),
  specialty: z.string(),
  description: z.string(),
  status: RequestStatus,
  desiredDate: IsoDate.nullable(),
  address: z.string().nullable(),
  photos: z.number().int(),
  videos: z.number().int(),
  quotes: z.number().int(),
  appointmentAt: IsoDateTime.nullable(),
  createdAt: IsoDateTime,
});
export type ClientRequestSummary = z.infer<typeof ClientRequestSummary>;

export const ClientRequestDetail = ClientRequestSummary.extend({
  attachments: z.array(ClientRequestAttachment),
  quoteList: z.array(
    z.object({
      id: Uuid,
      businessName: z.string(),
      amount: MoneyString,
      description: z.string().nullable(),
      validUntil: IsoDate.nullable(),
      status: z.string(),
    }),
  ),
});
export type ClientRequestDetail = z.infer<typeof ClientRequestDetail>;
