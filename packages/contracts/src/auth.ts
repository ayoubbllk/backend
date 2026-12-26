import { z } from 'zod';
import { Locale, Uuid } from './common';

export const DeviceInfo = z.strictObject({
  uid: z.string().min(8).max(128),
  platform: z.enum(['IOS', 'ANDROID', 'WEB', 'POS']),
  appVersion: z.string().regex(/^\d+\.\d+\.\d+$/).optional(),
  pushToken: z.string().max(4096).optional(),
});
export type DeviceInfo = z.infer<typeof DeviceInfo>;

export const LoginBody = z.strictObject({
  identifier: z.string().trim().min(3).max(254).describe('E-mail ou téléphone au format international'),
  password: z.string().min(1).max(256),
  companyId: Uuid.optional(),
  mfaCode: z.string().regex(/^\d{6}$/).optional(),
  device: DeviceInfo.optional(),
});
export type LoginBody = z.infer<typeof LoginBody>;

export const RefreshBody = z.strictObject({
  refreshToken: z
    .string()
    .min(32)
    .max(256)
    .optional()
    .describe('Obligatoire pour la caisse, le mobile et l’application boutique (iOS/Android) ; absent pour l’ERP et la boutique web : lu dans le cookie HttpOnly'),
});
export type RefreshBody = z.infer<typeof RefreshBody>;

export const TokenResponse = z.object({
  tokenType: z.literal('Bearer'),
  accessToken: z.string(),
  expiresIn: z.number().int().describe('Durée de vie du jeton d’accès, en secondes'),
  refreshToken: z
    .string()
    .optional()
    .describe('Renvoyé uniquement aux applications installées : caisse, mobile, et boutique quand `device.platform` vaut IOS ou ANDROID'),
  user: z.object({ id: Uuid, locale: Locale }),
  company: z.object({ id: Uuid, code: z.string(), name: z.string() }),
});
export type TokenResponse = z.infer<typeof TokenResponse>;

const Email = z.email().max(254).transform((v) => v.trim().toLowerCase());
const PhoneE164 = z.string().regex(/^\+[1-9]\d{7,14}$/, 'Téléphone au format international (+213…)');

/** Inscription boutique (site et application) : le compte reste en attente jusqu'au code reçu par e-mail. */
export const RegisterBody = z.strictObject({
  email: Email,
  password: z.string().min(8).max(256),
  displayName: z
    .string()
    .trim()
    .min(2)
    .max(120)
    .optional()
    .describe('Facultatif : l’application demande le prénom et le nom après le code (PATCH shop/v1/account/profile)'),
  phone: PhoneE164.optional().describe('Facultatif. S’il est donné, rattache au compte les commandes passées sans compte avec ce numéro'),
  locale: Locale.default('fr'),
});
export type RegisterBody = z.infer<typeof RegisterBody>;

export const VerifyEmailBody = z.strictObject({
  email: Email,
  code: z.string().regex(/^\d{6}$/),
});
export type VerifyEmailBody = z.infer<typeof VerifyEmailBody>;

export const ResendCodeBody = z.strictObject({ email: Email });
export type ResendCodeBody = z.infer<typeof ResendCodeBody>;

/** Mot de passe oublié : un code à 6 chiffres part par e-mail si l'adresse a un compte actif. */
export const ForgotPasswordBody = z.strictObject({ email: Email });
export type ForgotPasswordBody = z.infer<typeof ForgotPasswordBody>;

export const ResetPasswordBody = z.strictObject({
  email: Email,
  code: z.string().regex(/^\d{6}$/),
  newPassword: z.string().min(8).max(256).describe('8 caractères minimum pour un client, 12 pour un compte du personnel'),
});
export type ResetPasswordBody = z.infer<typeof ResetPasswordBody>;

/**
 * Invitation d'un employé depuis l'ERP (distributeur, admin, autre rôle du personnel).
 * Le périmètre (agence, magasin, entrepôt) est celui du rôle attribué ; absent = toute la société.
 */
export const InviteStaffBody = z.strictObject({
  email: Email,
  displayName: z.string().trim().min(2).max(120),
  phone: PhoneE164.optional(),
  locale: Locale.default('fr'),
  roleCode: z.string().regex(/^[A-Z][A-Z0-9_]{1,49}$/).describe('Ex. DISTRIBUTOR, COMPANY_ADMIN, CASHIER'),
  branchId: Uuid.optional(),
  storeId: Uuid.optional(),
  warehouseId: Uuid.optional(),
});
export type InviteStaffBody = z.infer<typeof InviteStaffBody>;

export const InvitationResponse = z.object({
  userId: Uuid,
  status: z
    .enum(['INVITED', 'ROLE_ADDED'])
    .describe('INVITED : code envoyé, le compte attend son mot de passe ; ROLE_ADDED : compte déjà actif, rôle ajouté sans e-mail'),
  expiresIn: z.number().int().nullable().describe('Validité du code d’invitation, en secondes (null si ROLE_ADDED)'),
});
export type InvitationResponse = z.infer<typeof InvitationResponse>;

/** L'invité choisit son mot de passe (8 caractères minimum, comme tous les comptes). */
export const AcceptInvitationBody = z.strictObject({
  email: Email,
  code: z.string().regex(/^\d{6}$/),
  password: z.string().min(8).max(256),
});
export type AcceptInvitationBody = z.infer<typeof AcceptInvitationBody>;

/** Changement de mot de passe par l'utilisateur connecté (tous les types de compte). */
export const ChangePasswordBody = z.strictObject({
  currentPassword: z.string().min(1).max(256),
  newPassword: z.string().min(8).max(256).describe('8 caractères minimum pour un client, 12 pour un compte du personnel'),
});
export type ChangePasswordBody = z.infer<typeof ChangePasswordBody>;

/**
 * Suppression du compte par son titulaire (exigée par l'App Store et Google Play).
 * Le mot de passe est redemandé : un téléphone laissé ouvert ne suffit pas.
 */
export const DeleteAccountBody = z.strictObject({ password: z.string().min(1).max(256) });
export type DeleteAccountBody = z.infer<typeof DeleteAccountBody>;

/** Raisons d'un refus ACCOUNT_DELETION_BLOCKED (détail `reason` de l'erreur). */
export const AccountDeletionBlockReason = z.enum([
  'OPEN_ORDERS', // commande en cours : attendre la livraison ou l'annuler
  'BALANCE_NOT_ZERO', // le client doit de l'argent ou a un avoir
  'STAFF_ACCOUNT', // compte du personnel : c'est l'administrateur qui le désactive
  'ARTISAN_ACCOUNT', // ancien refus (module artisan absent) : profil artisan non effacé
  'ARTISAN_ACTIVE_JOBS', // artisan avec un travail en cours : le terminer ou se désister d'abord
]);
export type AccountDeletionBlockReason = z.infer<typeof AccountDeletionBlockReason>;

/** Réponse identique que l'e-mail soit nouveau ou déjà inscrit : rien ne révèle l'existence d'un compte. */
export const CodeSentResponse = z.object({
  status: z.literal('CODE_SENT'),
  expiresIn: z.number().int().describe('Validité du code, en secondes'),
});
export type CodeSentResponse = z.infer<typeof CodeSentResponse>;

/** Compte du personnel connecté à l'application (distributeur, admin entreprise…). */
export const StaffProfile = z.object({
  userId: Uuid,
  displayName: z.string().describe('Nom donné à l’invitation ; à défaut, le début de l’e-mail'),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  roles: z.array(z.string()).describe('Rôles de l’application mobile dans la société, ex. DISTRIBUTOR, COMPANY_ADMIN'),
});
export type StaffProfile = z.infer<typeof StaffProfile>;

export const MeResponse = z.object({
  userId: Uuid,
  companyId: Uuid,
  audience: z.enum(['ERP', 'POS', 'MOBILE', 'WEB']),
  permissions: z.array(z.string()),
  branchScope: z.union([z.literal('*'), z.array(Uuid)]),
});
export type MeResponse = z.infer<typeof MeResponse>;
