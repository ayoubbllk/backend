import { z } from 'zod';
import { IsoDateTime, Uuid } from './common';

export const AuditLogQuery = z.strictObject({
  entityType: z.string().regex(/^[a-z_]+\.[a-z_]+$/).optional(),
  entityId: Uuid.optional(),
  userId: Uuid.optional(),
  action: z.enum(['INSERT', 'UPDATE', 'DELETE']).optional(),
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  beforeId: z.coerce.number().int().positive().optional(),
});
export type AuditLogQuery = z.infer<typeof AuditLogQuery>;

/** Ligne du journal d'audit (insertion seule) : qui, quoi, quand, avant/après, motif. */
export const AuditLog = z.object({
  id: z.number().int(),
  occurredAt: IsoDateTime,
  userId: Uuid.nullable(),
  userLabel: z.string().nullable(),
  action: z.string(),
  entityType: z.string(),
  entityId: Uuid.nullable(),
  oldValues: z.record(z.string(), z.unknown()).nullable(),
  newValues: z.record(z.string(), z.unknown()).nullable(),
  reason: z.string().nullable(),
  ip: z.string().nullable(),
});
export type AuditLog = z.infer<typeof AuditLog>;

export const AuditLogPage = z.object({ items: z.array(AuditLog), nextBeforeId: z.number().int().nullable() });

export const LoginEventQuery = z.strictObject({
  success: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export const LoginEvent = z.object({
  id: Uuid,
  userId: Uuid.nullable(),
  identifier: z.string().nullable(),
  success: z.boolean(),
  ip: z.string().nullable(),
  userAgent: z.string().nullable(),
  occurredAt: IsoDateTime,
});
export type LoginEvent = z.infer<typeof LoginEvent>;

export const SecurityEvent = z.object({
  id: Uuid,
  userId: Uuid.nullable(),
  userLabel: z.string().nullable(),
  type: z.string(),
  severity: z.string(),
  details: z.record(z.string(), z.unknown()).nullable(),
  occurredAt: IsoDateTime,
});
export type SecurityEvent = z.infer<typeof SecurityEvent>;
