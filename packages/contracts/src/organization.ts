import { z } from 'zod';
import { IsoDateTime, Uuid } from './common';

const Code = z.string().trim().regex(/^[A-Z0-9][A-Z0-9_-]{1,19}$/, 'Code : 2 à 20 caractères, majuscules, chiffres, - ou _');
const Name = z.string().trim().min(2).max(150);
const TaxId = z.string().regex(/^[0-9A-Za-z/-]{5,30}$/);
export const OrgStatus = z.enum(['ACTIVE', 'INACTIVE', 'ARCHIVED']);

export const Company = z.object({
  id: Uuid,
  code: z.string(),
  legalName: z.string(),
  tradeName: z.string().nullable(),
  nif: z.string().nullable(),
  nis: z.string().nullable(),
  rc: z.string().nullable(),
  artImposition: z.string().nullable(),
  address: z.string().nullable(),
  currencyCode: z.string(),
  timezone: z.string(),
  status: OrgStatus,
  updatedAt: IsoDateTime,
});
export type Company = z.infer<typeof Company>;

/** Identité légale de la société : copiée sur chaque facture au moment de l'émission. */
export const UpdateCompanyBody = z
  .strictObject({
    legalName: Name,
    tradeName: z.string().trim().max(150).nullable(),
    nif: TaxId.nullable(),
    nis: TaxId.nullable(),
    rc: TaxId.nullable(),
    artImposition: TaxId.nullable(),
    address: z.string().trim().max(500).nullable(),
  })
  .partial()
  .refine((b) => Object.keys(b).length > 0, 'Au moins un champ à modifier');
export type UpdateCompanyBody = z.infer<typeof UpdateCompanyBody>;

export const Branch = z.object({
  id: Uuid,
  code: z.string(),
  name: z.string(),
  wilayaCode: z.number().int().nullable(),
  address: z.string().nullable(),
  phone: z.string().nullable(),
  status: OrgStatus,
  storeCount: z.number().int(),
  warehouseCount: z.number().int(),
});
export type Branch = z.infer<typeof Branch>;

export const CreateBranchBody = z.strictObject({
  code: Code,
  name: Name,
  wilayaCode: z.number().int().min(1).max(69),
  address: z.string().trim().max(500).optional(),
  phone: z.string().regex(/^\+\d{8,15}$/).optional(),
});
export type CreateBranchBody = z.infer<typeof CreateBranchBody>;

export const UpdateBranchBody = z
  .strictObject({
    name: Name,
    address: z.string().trim().max(500).nullable(),
    phone: z.string().regex(/^\+\d{8,15}$/).nullable(),
    status: OrgStatus,
  })
  .partial()
  .refine((b) => Object.keys(b).length > 0, 'Au moins un champ à modifier');
export type UpdateBranchBody = z.infer<typeof UpdateBranchBody>;

/** Magasin ou entrepôt : un site de l'agence, avec son emplacement de stock. */
export const Site = z.object({
  id: Uuid,
  kind: z.enum(['STORE', 'WAREHOUSE']),
  branchId: Uuid,
  branchName: z.string(),
  code: z.string(),
  name: z.string(),
  status: OrgStatus,
  locationId: Uuid.nullable(),
  terminalCount: z.number().int(),
});
export type Site = z.infer<typeof Site>;

export const CreateSiteBody = z.strictObject({
  kind: z.enum(['STORE', 'WAREHOUSE']),
  branchId: Uuid,
  code: Code,
  name: Name,
});
export type CreateSiteBody = z.infer<typeof CreateSiteBody>;

export const UpdateSiteBody = z
  .strictObject({ name: Name, status: OrgStatus })
  .partial()
  .refine((b) => Object.keys(b).length > 0, 'Au moins un champ à modifier');
export type UpdateSiteBody = z.infer<typeof UpdateSiteBody>;

export const Department = z.object({
  id: Uuid,
  branchId: Uuid.nullable(),
  branchName: z.string().nullable(),
  parentId: Uuid.nullable(),
  code: z.string(),
  name: z.string(),
});
export type Department = z.infer<typeof Department>;

export const CreateDepartmentBody = z.strictObject({
  code: Code,
  name: Name,
  branchId: Uuid.optional(),
  parentId: Uuid.optional(),
});
export type CreateDepartmentBody = z.infer<typeof CreateDepartmentBody>;

/** Série de numérotation légale : seul le préfixe d'une année à venir se paramètre (aucun trou possible). */
export const DocumentSequence = z.object({
  docType: z.string(),
  series: z.string(),
  year: z.number().int(),
  prefix: z.string(),
  nextValue: z.number().int(),
});
export type DocumentSequence = z.infer<typeof DocumentSequence>;

export const PosTerminalAdmin = z.object({
  id: Uuid,
  code: z.string(),
  storeId: Uuid,
  storeName: z.string(),
  status: OrgStatus,
  deviceBound: z.boolean(),
  drawerAccountName: z.string(),
});
export type PosTerminalAdmin = z.infer<typeof PosTerminalAdmin>;

export const CreatePosTerminalBody = z.strictObject({
  storeId: Uuid,
  code: Code,
});
export type CreatePosTerminalBody = z.infer<typeof CreatePosTerminalBody>;

export const Setting = z.object({ key: z.string(), value: z.unknown(), updatedAt: IsoDateTime });
export type Setting = z.infer<typeof Setting>;

export const SettingKeyParam = z.strictObject({ key: z.string().regex(/^[a-z][a-z0-9_.]{2,80}$/) });
export const PutSettingBody = z.strictObject({ value: z.unknown() });
