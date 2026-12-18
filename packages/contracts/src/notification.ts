import { z } from 'zod';
import { CursorQuery, IsoDateTime, Uuid } from './common';

/**
 * Lot L — notifications : gabarits par code, canal et langue (FR/AR), notifications
 * in-app d'un utilisateur, envois par canal (mis en file pour les workers d'envoi).
 */

export const NotificationChannel = z.enum(['IN_APP', 'PUSH', 'SMS', 'EMAIL', 'WHATSAPP']);
export const TemplateLocale = z.enum(['fr', 'ar', 'en']);

export const NotificationQuery = CursorQuery.extend({ unread: z.coerce.boolean().optional() });
export const NotificationItem = z.object({
  id: Uuid,
  type: z.string(),
  title: z.string(),
  body: z.string(),
  link: z.string().nullable().describe('Écran de l’application concerné, s’il y en a un'),
  createdAt: IsoDateTime,
  readAt: IsoDateTime.nullable(),
});
export type NotificationItem = z.infer<typeof NotificationItem>;
export const UnreadCount = z.object({ unread: z.number().int() });
export const NotificationParam = z.strictObject({ id: Uuid });

export const Template = z.object({
  id: Uuid,
  code: z.string(),
  channel: NotificationChannel,
  locale: TemplateLocale,
  subject: z.string().nullable(),
  body: z.string(),
  variables: z.array(z.string()).describe('Variables {{nom}} du gabarit'),
});
export type Template = z.infer<typeof Template>;
const TemplateText = {
  subject: z.string().trim().min(2).max(150).nullable(),
  body: z.string().trim().min(3).max(2000),
};
export const UpdateTemplateBody = z.strictObject(TemplateText);
export const CreateTemplateBody = z.strictObject({
  code: z.string().regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/, 'Code : segments en minuscules séparés par des points, ex. order.confirmed'),
  channel: NotificationChannel,
  locale: TemplateLocale,
  ...TemplateText,
});
export const PreviewTemplateBody = z.strictObject({ body: z.string().max(2000), subject: z.string().max(150).nullable(), data: z.record(z.string(), z.string()) });
export const TemplatePreview = z.object({ subject: z.string().nullable(), body: z.string(), missing: z.array(z.string()) });

export const DeliveryStats = z.object({
  rows: z.array(z.object({ channel: NotificationChannel, status: z.enum(['QUEUED', 'SENT', 'DELIVERED', 'FAILED', 'SKIPPED']), count: z.number().int() })),
});
