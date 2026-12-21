import { z } from 'zod';
import { CursorQuery, IsoDate, IsoDateTime, MoneyString, Uuid } from './common';

/**
 * Lot J — artisans (administration ERP) : inscription, vérification (accès au tarif artisan),
 * spécialités et zones, demandes de service, devis, rendez-vous, avis, règles d'avantages
 * et palier PREMIUM. Les seuils du palier sont des données saisies, jamais codées.
 */

const Reason = z.string().trim().min(3).max(500);

export const ArtisanStatus = z.enum(['PENDING', 'VERIFIED', 'REJECTED', 'SUSPENDED']);
export const ArtisanTier = z.enum(['STANDARD', 'PREMIUM']);

export const Specialty = z.object({ id: Uuid, code: z.string(), nameFr: z.string(), nameAr: z.string() });
export type Specialty = z.infer<typeof Specialty>;

export const ArtisanListQuery = CursorQuery.extend({
  q: z.string().trim().max(80).optional(),
  status: ArtisanStatus.optional(),
  tier: ArtisanTier.optional(),
  specialtyId: Uuid.optional(),
  wilaya: z.coerce.number().int().min(1).max(99).optional(),
});

export const ArtisanSummary = z.object({
  id: Uuid,
  businessName: z.string(),
  customerId: Uuid,
  customerCode: z.string(),
  customerName: z.string(),
  phone: z.string().nullable(),
  status: ArtisanStatus,
  tier: ArtisanTier,
  ratingAvg: z.string(),
  ratingCount: z.number().int(),
  specialties: z.array(z.string()),
  wilayas: z.array(z.number().int()),
  createdAt: IsoDateTime,
  submittedAt: IsoDateTime.describe('Envoi ou nouvel envoi de la demande (ordre de la file de validation)'),
  verifiedAt: IsoDateTime.nullable(),
  reviewNote: z.string().nullable().describe('Motif du refus ou de la suspension, affiché à l’artisan'),
});
export type ArtisanSummary = z.infer<typeof ArtisanSummary>;

export const ServiceArea = z.object({ id: Uuid, wilayaCode: z.number().int(), commune: z.string().nullable(), radiusKm: z.number().int().nullable() });

export const ArtisanDetail = ArtisanSummary.extend({
  bio: z.string().nullable(),
  userLabel: z.string().nullable(),
  createdBy: Uuid.nullable(),
  createdByName: z.string().nullable(),
  verifiedByName: z.string().nullable(),
  specialtyList: z.array(Specialty),
  otherTrade: z.string().nullable().describe('« Autre » : métier écrit par l’artisan, absent de la liste'),
  viewerIsSuperAdmin: z.boolean().describe('Le lecteur est super admin : il peut vérifier un artisan qu’il a lui-même inscrit'),
  areas: z.array(ServiceArea),
  documents: z.array(z.object({ id: Uuid, type: z.string(), status: z.string(), createdAt: IsoDateTime })),
  priceList: z.object({ id: Uuid, code: z.string(), name: z.string() }).nullable(),
  purchases: z.object({
    total12m: MoneyString,
    orders12m: z.number().int(),
    months: z.array(z.object({ period: z.string(), total: MoneyString, count: z.number().int() })),
  }),
  premiumRule: z.object({ purchases12mMin: MoneyString, orders12mMin: z.number().int(), eligible: z.boolean() }).nullable(),
  reviews: z.array(z.object({ id: Uuid, rating: z.number().int(), comment: z.string().nullable(), status: z.string(), createdAt: IsoDateTime, customerName: z.string() })),
  history: z.array(z.object({ at: IsoDateTime, user: z.string().nullable(), status: z.string().nullable(), tier: z.string().nullable(), reason: z.string().nullable() })),
});
export type ArtisanDetail = z.infer<typeof ArtisanDetail>;

const AreaInput = z.strictObject({
  wilayaCode: z.number().int().min(1).max(58),
  commune: z.string().trim().min(2).max(80).optional(),
  radiusKm: z.number().int().min(1).max(500).optional(),
});
export const RegisterArtisanBody = z.strictObject({
  customerId: Uuid,
  login: z.string().trim().min(5).max(120).describe('E-mail ou téléphone du compte de connexion de l’artisan'),
  businessName: z.string().trim().min(2).max(120),
  bio: z.string().trim().max(1000).optional(),
  specialtyIds: z.array(Uuid).max(30),
  otherTrade: z.string().trim().min(2).max(80).optional().describe('Métier hors liste (« Autre »)'),
  areas: z.array(AreaInput).min(1).max(60),
}).refine((b) => b.specialtyIds.length > 0 || !!b.otherTrade, { message: 'Choisissez au moins un métier', path: ['specialtyIds'] });
export const UpdateArtisanBody = z.strictObject({
  businessName: z.string().trim().min(2).max(120).optional(),
  bio: z.string().trim().max(1000).nullable().optional(),
  specialtyIds: z.array(Uuid).min(1).max(10).optional(),
});
export const AddAreaBody = AreaInput;
export const ArtisanAction = z.enum(['verify', 'reject', 'resubmit', 'suspend', 'reinstate']);
export const ArtisanActionParam = z.strictObject({ id: Uuid, action: ArtisanAction });
export const ReasonBody = z.strictObject({ reason: Reason });
export const ChildParam = z.strictObject({ id: Uuid, childId: Uuid });

// ---------------------------------------------------------------- règles d'avantages

export const BenefitRule = z.object({
  id: Uuid,
  tier: ArtisanTier,
  purchases12mMin: MoneyString,
  orders12mMin: z.number().int(),
  priceListId: Uuid,
  priceListName: z.string(),
  from: IsoDate,
  to: IsoDate.nullable(),
  createdByName: z.string().nullable(),
});
export type BenefitRule = z.infer<typeof BenefitRule>;
export const CreateBenefitRuleBody = z.strictObject({
  tier: ArtisanTier,
  purchases12mMin: MoneyString.describe('Achats facturés sur 12 mois glissants, en DA'),
  orders12mMin: z.number().int().min(0).max(100000),
  priceListId: Uuid,
  from: IsoDate,
});
export const ArtisanPriceList = z.object({ id: Uuid, code: z.string(), name: z.string(), type: z.enum(['ARTISAN_STANDARD', 'ARTISAN_PREMIUM']), status: z.string() });

export const TierRecomputeResult = z.object({
  evaluated: z.number().int(),
  promoted: z.array(z.string()),
  demoted: z.array(z.string()),
});

// ---------------------------------------------------------------- demandes de service

export const RequestStatus = z.enum(['OPEN', 'QUOTED', 'ACCEPTED', 'SCHEDULED', 'DONE', 'CANCELLED']);
export const RequestListQuery = CursorQuery.extend({ status: RequestStatus.optional(), specialtyId: Uuid.optional(), q: z.string().trim().max(80).optional() });

export const RequestSummary = z.object({
  id: Uuid,
  customerId: Uuid,
  customerName: z.string(),
  specialty: z.string(),
  description: z.string(),
  desiredDate: IsoDate.nullable(),
  wilayaCode: z.number().int().nullable(),
  status: RequestStatus,
  invited: z.number().int(),
  quotes: z.number().int(),
  createdAt: IsoDateTime,
  customerPhone: z.string().nullable().describe('Numéro saisi dans la demande, sinon celui du compte client'),
});
export type RequestSummary = z.infer<typeof RequestSummary>;

export const Quote = z.object({
  id: Uuid,
  artisanId: Uuid,
  businessName: z.string(),
  amount: MoneyString,
  description: z.string().nullable(),
  validUntil: IsoDate.nullable(),
  status: z.enum(['DRAFT', 'SENT', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'WITHDRAWN']),
  createdAt: IsoDateTime,
});

export const RequestDetail = RequestSummary.extend({
  specialtyId: Uuid,
  address: z.string().nullable(),
  invitedArtisans: z.array(z.object({ artisanId: Uuid, businessName: z.string(), status: z.string(), ratingAvg: z.string(), tier: ArtisanTier })),
  quoteList: z.array(Quote),
  appointment: z.object({ id: Uuid, quoteId: Uuid, scheduledAt: IsoDateTime, status: z.enum(['SCHEDULED', 'RESCHEDULED', 'DONE', 'NO_SHOW', 'CANCELLED']) }).nullable(),
  review: z.object({ id: Uuid, rating: z.number().int(), comment: z.string().nullable(), status: z.enum(['PENDING', 'PUBLISHED', 'REJECTED']) }).nullable(),
});
export type RequestDetail = z.infer<typeof RequestDetail>;

export const Candidate = z.object({
  artisanId: Uuid,
  businessName: z.string(),
  tier: ArtisanTier,
  ratingAvg: z.string(),
  ratingCount: z.number().int(),
  coversArea: z.boolean(),
  invited: z.boolean(),
});

export const CreateRequestBody = z.strictObject({
  customerId: Uuid,
  specialtyId: Uuid,
  addressId: Uuid.optional(),
  description: z.string().trim().min(10).max(2000),
  desiredDate: IsoDate.optional(),
});
export const InviteBody = z.strictObject({ artisanIds: z.array(Uuid).min(1).max(10) });
export const RecordQuoteBody = z.strictObject({
  artisanId: Uuid,
  amount: MoneyString,
  description: z.string().trim().min(3).max(2000),
  validUntil: IsoDate.optional(),
});
export const ScheduleBody = z.strictObject({ scheduledAt: IsoDateTime });
export const AppointmentOutcome = z.enum(['done', 'no-show']);
export const OutcomeParam = z.strictObject({ id: Uuid, outcome: AppointmentOutcome });
export const ReviewBody = z.strictObject({ rating: z.number().int().min(1).max(5), comment: z.string().trim().max(2000).optional() });

// ---------------------------------------------------------------- avis

export const ReviewListQuery = CursorQuery.extend({ status: z.enum(['PENDING', 'PUBLISHED', 'REJECTED']).optional() });
export const ReviewRow = z.object({
  id: Uuid,
  rating: z.number().int(),
  comment: z.string().nullable(),
  status: z.enum(['PENDING', 'PUBLISHED', 'REJECTED']),
  createdAt: IsoDateTime,
  createdBy: Uuid.nullable(),
  artisanId: Uuid,
  businessName: z.string(),
  customerName: z.string(),
  requestId: Uuid,
  specialty: z.string(),
});
export type ReviewRow = z.infer<typeof ReviewRow>;
export const ReviewAction = z.enum(['publish', 'reject']);
export const ReviewActionParam = z.strictObject({ id: Uuid, action: ReviewAction });

export const ArtisanSummaryKpis = z.object({
  pending: z.number().int(),
  verified: z.number().int(),
  premium: z.number().int(),
  openRequests: z.number().int(),
  pendingReviews: z.number().int(),
});

// ---------------------------------------------------------------------------
// Application mobile : demande « Devenir artisan » (shop/v1/artisan) et sa file ERP
// ---------------------------------------------------------------------------

/** Métier proposé dans le formulaire « Devenir artisan ». */
export const ApplicationSpecialty = z.object({
  code: z.string(),
  nameFr: z.string(),
  nameAr: z.string(),
  color: z.string().nullable().describe('Couleur #RRGGBB de la pastille, ou null'),
  iconCode: z.string().nullable(),
});
export type ApplicationSpecialty = z.infer<typeof ApplicationSpecialty>;

export const ApplicationArea = z.strictObject({
  wilayaCode: z.number().int().min(1).max(58),
  commune: z.string().trim().min(2).max(100).optional().describe('Absent : toute la wilaya'),
});
export type ApplicationArea = z.infer<typeof ApplicationArea>;

/**
 * Demande « Devenir artisan », envoyée par un client connecté. Renvoyer une
 * demande refusée la remplace (métiers et zones compris) et la remet en attente.
 */
export const ApplicationBody = z.strictObject({
  businessName: z.string().trim().min(2).max(120).describe('Nom affiché aux clients (entreprise ou nom et prénom)'),
  bio: z.string().trim().max(1000).optional(),
  specialtyCodes: z
    .array(z.string().regex(/^[A-Z][A-Z0-9_]{1,49}$/))
    .max(30)
    .refine((codes) => new Set(codes).size === codes.length, 'Métier en double'),
  otherTrade: z.string().trim().min(2).max(80).optional().describe('« Autre » : métier absent de la liste, écrit par l’artisan'),
  areas: z
    .array(ApplicationArea)
    .min(1)
    .max(60)
    .refine((a) => new Set(a.map((x) => `${x.wilayaCode}|${x.commune ?? ''}`)).size === a.length, 'Zone en double'),
}).refine((b) => b.specialtyCodes.length > 0 || !!b.otherTrade, { message: 'Choisissez au moins un métier', path: ['specialtyCodes'] });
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
  otherTrade: z.string().nullable(),
  areas: z.array(ApplicationArea),
  reviewNote: z.string().nullable().describe('Motif du refus ou de la suspension'),
  submittedAt: IsoDateTime,
  verifiedAt: IsoDateTime.nullable(),
});
export type Application = z.infer<typeof Application>;


// ---------------------------------------------------------------- justificatifs (« Devenir artisan »)

/** Types de pièces (contrainte ck_artisan_docs_type). Pièce d'identité obligatoire pour être vérifié. */
export const ArtisanDocumentType = z.enum(['ID_CARD', 'ARTISAN_CARD', 'RC', 'NIF', 'INSURANCE', 'DIPLOMA', 'OTHER']);
export type ArtisanDocumentType = z.infer<typeof ArtisanDocumentType>;
export const ArtisanDocumentStatus = z.enum(['PENDING', 'ACCEPTED', 'REJECTED', 'EXPIRED']);
export type ArtisanDocumentStatus = z.infer<typeof ArtisanDocumentStatus>;
/** Face d'une carte (pièce d'identité, carte d'artisan) : recto ou verso. */
export const ArtisanDocumentSide = z.enum(['FRONT', 'BACK']);
export type ArtisanDocumentSide = z.infer<typeof ArtisanDocumentSide>;
export const DocumentSideQuery = z.object({ side: ArtisanDocumentSide.optional() });

export const ArtisanDocument = z.object({
  id: Uuid,
  type: ArtisanDocumentType,
  status: ArtisanDocumentStatus.describe('PENDING : à contrôler ; ACCEPTED ; REJECTED : à renvoyer'),
  mime: z.string().describe('image/jpeg, image/png ou application/pdf'),
  side: ArtisanDocumentSide.nullable().describe('FRONT : recto ; BACK : verso ; null si sans objet'),
  sizeBytes: z.number().int(),
  createdAt: IsoDateTime,
});
export type ArtisanDocument = z.infer<typeof ArtisanDocument>;

export const DocumentTypeParam = z.strictObject({ type: ArtisanDocumentType });
export const DocumentIdParam = z.strictObject({ documentId: Uuid });
export const ArtisanDocumentParam = z.strictObject({ id: Uuid, documentId: Uuid });
export const ArtisanDocumentReviewParam = z.strictObject({ id: Uuid, documentId: Uuid, decision: z.enum(['accept', 'reject']) });
