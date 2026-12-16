import { z } from 'zod';
import { CursorQuery, IsoDateTime, Uuid } from './common';

export const UserStatus = z.enum(['PENDING', 'ACTIVE', 'LOCKED', 'DISABLED']);

export const UserSummary = z.object({
  id: Uuid,
  email: z.string().nullable(),
  phone: z.string().nullable(),
  displayName: z.string(),
  status: UserStatus,
  locale: z.string(),
  mfaEnabled: z.boolean(),
  hasPin: z.boolean(),
  lastLoginAt: IsoDateTime.nullable(),
  roles: z.array(z.string()),
  createdAt: IsoDateTime,
});
export type UserSummary = z.infer<typeof UserSummary>;

export const UserListQuery = CursorQuery.extend({
  search: z.string().trim().min(2).max(100).optional(),
  status: UserStatus.optional(),
  roleId: Uuid.optional(),
});
export type UserListQuery = z.infer<typeof UserListQuery>;

/**
 * Compte interne : e-mail ou téléphone, mot de passe initial (12 caractères minimum)
 * et premier rôle avec son périmètre. Un compte sans rôle dans la société n'existe pas pour elle.
 */
export const CreateUserBody = z
  .strictObject({
    email: z.email().max(254).optional(),
    phone: z.string().regex(/^\+\d{8,15}$/, 'Téléphone au format international (+213…)').optional(),
    password: z.string().min(12, '12 caractères minimum').max(256),
    locale: z.enum(['fr', 'ar']).default('fr'),
    roleId: Uuid,
    branchId: Uuid.optional(),
    storeId: Uuid.optional(),
    warehouseId: Uuid.optional(),
  })
  .refine((b) => b.email || b.phone, { message: 'E-mail ou téléphone obligatoire', path: ['email'] })
  .refine((b) => !(b.storeId && b.warehouseId), { message: 'Un magasin ou un entrepôt, pas les deux', path: ['warehouseId'] });
export type CreateUserBody = z.infer<typeof CreateUserBody>;

export const UpdateUserBody = z
  .strictObject({ status: UserStatus, locale: z.enum(['fr', 'ar']) })
  .partial()
  .refine((b) => Object.keys(b).length > 0, 'Au moins un champ à modifier');
export type UpdateUserBody = z.infer<typeof UpdateUserBody>;

export const ResetPasswordBody = z.strictObject({ password: z.string().min(12, '12 caractères minimum').max(256) });
export const SetPinBody = z.strictObject({ pin: z.string().regex(/^\d{4,8}$/, 'PIN : 4 à 8 chiffres') });

/** Affectation d'un rôle : le périmètre (agence, magasin, entrepôt) est porté par l'affectation, jamais par l'utilisateur. */
export const Assignment = z.object({
  id: Uuid,
  roleId: Uuid,
  roleCode: z.string(),
  roleName: z.string(),
  branchId: Uuid.nullable(),
  branchName: z.string().nullable(),
  storeId: Uuid.nullable(),
  storeName: z.string().nullable(),
  warehouseId: Uuid.nullable(),
  warehouseName: z.string().nullable(),
  validFrom: IsoDateTime,
  validUntil: IsoDateTime.nullable(),
  active: z.boolean(),
});
export type Assignment = z.infer<typeof Assignment>;

export const CreateAssignmentBody = z
  .strictObject({
    roleId: Uuid,
    branchId: Uuid.optional(),
    storeId: Uuid.optional(),
    warehouseId: Uuid.optional(),
    validUntil: z.iso.datetime({ offset: true }).optional(),
  })
  .refine((b) => !(b.storeId && b.warehouseId), { message: 'Un magasin ou un entrepôt, pas les deux', path: ['warehouseId'] });
export type CreateAssignmentBody = z.infer<typeof CreateAssignmentBody>;

export const Permission = z.object({
  id: Uuid,
  code: z.string(),
  module: z.string(),
  action: z.string(),
  isSensitive: z.boolean(),
  description: z.string().nullable(),
});
export type Permission = z.infer<typeof Permission>;

export const Role = z.object({
  id: Uuid,
  code: z.string(),
  name: z.string(),
  audience: z.string(),
  isSystem: z.boolean(),
  userCount: z.number().int(),
  permissionCodes: z.array(z.string()),
});
export type Role = z.infer<typeof Role>;

export const CreateRoleBody = z.strictObject({
  code: z.string().trim().regex(/^[A-Z][A-Z0-9_]{2,39}$/, 'Code : majuscules, chiffres et _'),
  name: z.string().trim().min(2).max(100),
  copyFromRoleId: Uuid.optional(),
});
export type CreateRoleBody = z.infer<typeof CreateRoleBody>;

export const SetRolePermissionsBody = z.strictObject({
  permissionCodes: z.array(z.string().regex(/^[a-z_]+\.[a-z_]+$/)).max(200),
  reason: z.string().trim().min(3).max(500),
});
export type SetRolePermissionsBody = z.infer<typeof SetRolePermissionsBody>;

export const UserSession = z.object({
  id: Uuid,
  audience: z.string().nullable(),
  ip: z.string().nullable(),
  userAgent: z.string().nullable(),
  deviceUid: z.string().nullable(),
  devicePlatform: z.string().nullable(),
  createdAt: IsoDateTime,
  expiresAt: IsoDateTime,
});
export type UserSession = z.infer<typeof UserSession>;

export const Device = z.object({
  id: Uuid,
  deviceUid: z.string(),
  platform: z.string(),
  appVersion: z.string().nullable(),
  lastSeenAt: IsoDateTime.nullable(),
  revokedAt: IsoDateTime.nullable(),
});
export type Device = z.infer<typeof Device>;

export const UserDetail = UserSummary.extend({
  assignments: z.array(Assignment),
  sessions: z.array(UserSession),
  devices: z.array(Device),
});
export type UserDetail = z.infer<typeof UserDetail>;
