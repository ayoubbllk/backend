import { z } from 'zod';
import { CursorQuery, IsoDateTime, Uuid } from './common';

/** Métier proposé dans le formulaire « Devenir artisan ». */
export const Specialty = z.object({
  code: z.string(),
  nameFr: z.string(),
  nameAr: z.string(),
  color: z.string().nullable().describe('Couleur #RRGGBB de la pastille, ou null'),
  iconCode: z.string().nullable(),
});
export type Specialty = z.infer<typeof Specialty>;

export const ServiceArea = z.strictObject({
  wilayaCode: z.number().int().min(1).max(58),
  commune: z.string().trim().min(2).max(100).optional().describe('Absent : toute la wilaya'),
});
export type ServiceArea = z.infer<typeof ServiceArea>;

/**
 * Demande « Devenir artisan », envoyée par un client connecté. Renvoyer une
 * demande refusée la remplace (métiers et zones compris) et la remet en attente.
 */
export const ApplicationBody = z.strictObject({
  businessName: z.string().trim().min(2).max(120).describe('Nom affiché aux clients (entreprise ou nom et prénom)'),
  bio: z.string().trim().max(1000).optional(),
  specialtyCodes: z
    .array(z.string().regex(/^[A-Z][A-Z0-9_]{1,49}$/))
    .min(1)
    .max(5)
    .refine((codes) => new Set(codes).size === codes.length, 'Métier en double'),
  areas: z
    .array(ServiceArea)
    .min(1)
    .max(10)
    .refine((a) => new Set(a.map((x) => `${x.wilayaCode}|${x.commune ?? ''}`)).size === a.length, 'Zone en double'),
});
export type ApplicationBody = z.infer<typeof ApplicationBody>;

export const ApplicationStatus = z.enum(['PENDING', 'VERIFIED', 'REJECTED', 'SUSPENDED']);
export type ApplicationStatus = z.infer<typeof ApplicationStatus>;

/** État de la demande, vu par l'artisan dans l'application. */
export const Application = z.object({
  id: Uuid,
  status: ApplicationStatus.describe('PENDING : en attente ; VERIFIED : validé ; REJECTED : refusé (voir reviewNote) ; SUSPENDED : suspendu'),
  businessName: z.string(),
  bio: z.string().nullable(),
  specialtyCodes: z.array(z.string()),
  areas: z.array(ServiceArea),
  reviewNote: z.string().nullable().describe('Motif du refus ou de la suspension'),
  submittedAt: IsoDateTime,
  verifiedAt: IsoDateTime.nullable(),
});
export type Application = z.infer<typeof Application>;

/** File de validation dans l'ERP (par défaut : demandes en attente, les plus anciennes d'abord). */
export const ErpApplicationListQuery = CursorQuery.extend({ status: ApplicationStatus.default('PENDING') });
export type ErpApplicationListQuery = z.infer<typeof ErpApplicationListQuery>;

export const ErpApplication = Application.extend({
  userId: Uuid,
  customerId: Uuid,
  email: z.string().nullable(),
  phone: z.string().nullable(),
});
export type ErpApplication = z.infer<typeof ErpApplication>;

export const RejectBody = z.strictObject({
  reason: z.string().trim().min(3).max(1000).describe('Affiché à l’artisan : dites-lui quoi corriger'),
});
export type RejectBody = z.infer<typeof RejectBody>;
