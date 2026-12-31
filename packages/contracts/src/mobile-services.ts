import { z } from 'zod';
import { IsoDate, IsoDateTime, Uuid } from './common';
import { ArtisanTier, RequestStatus } from './artisan';

/**
 * Demande d'intervention envoyée par un client depuis l'application (compte
 * obligatoire). Le client choisit qui la traite :
 *
 * - BIGPOD : l'équipe la voit dans l'ERP, appelle le client, puis la clôture.
 * - ARTISAN : le client choisit jusqu'à 3 artisans vérifiés et discute avec
 *   chacun. Un artisan répond « J'accepte », le client le confirme ; à la fin
 *   le client clique « C'est fait ». Pas de prix dans l'application : ils
 *   s'entendent dans la discussion.
 *
 * Les photos et la vidéo sont envoyées après la création, une par une.
 */

export const HandledBy = z.enum(['BIGPOD', 'ARTISAN']);
export type HandledBy = z.infer<typeof HandledBy>;

/** Qui a clôturé la demande (statistiques). */
export const ClosedReason = z.enum(['CLIENT_CONFIRMED', 'AUTO_AFTER_ARTISAN_DONE', 'NO_CONFIRMATION', 'ERP_CLOSED']);
export type ClosedReason = z.infer<typeof ClosedReason>;

export const ClientRequestBody = z.strictObject({
  handledBy: HandledBy.default('BIGPOD').describe('BIGPOD : l’équipe appelle le client. ARTISAN : il choisit ses artisans.'),
  specialtyCode: z.string().trim().min(2).max(40).describe('Code du métier (PLUMBER, ELECTRICIAN…)'),
  description: z.string().trim().min(10, 'Décrivez le besoin en quelques mots (10 caractères au moins)').max(2000),
  addressId: Uuid.describe('Adresse du compte où intervenir'),
  desiredDate: IsoDate.optional().describe('Date souhaitée, aujourd’hui ou plus tard'),
  contactPhone: z
    .string()
    .trim()
    .transform((v) => v.replace(/[\s.\-()]/g, ''))
    .pipe(z.string().regex(/^\+?[0-9]{8,15}$/, 'Numéro de téléphone invalide'))
    .describe('Numéro où l’équipe ou l’artisan appelle le client (obligatoire)'),
  artisanId: Uuid.optional().describe('« Choisir un artisan » : la demande part directement à cet artisan (ARTISAN seulement)'),
});
export type ClientRequestBody = z.infer<typeof ClientRequestBody>;

export const ClientRequestIdParam = z.strictObject({ id: Uuid });
export const ClientRequestFileParam = z.strictObject({ id: Uuid, attachmentId: Uuid });
export const ClientArtisanParam = z.strictObject({ id: Uuid, artisanId: Uuid });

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
  handledBy: HandledBy,
  specialtyCode: z.string(),
  specialty: z.string(),
  description: z.string(),
  status: RequestStatus,
  desiredDate: IsoDate.nullable(),
  address: z.string().nullable(),
  photos: z.number().int(),
  videos: z.number().int(),
  artisanName: z.string().nullable().describe('Artisan confirmé (parcours ARTISAN)'),
  confirmedAt: IsoDateTime.nullable(),
  artisanDoneAt: IsoDateTime.nullable().describe('L’artisan a déclaré le travail terminé'),
  closedAt: IsoDateTime.nullable(),
  closedReason: ClosedReason.nullable(),
  changesLeft: z.number().int().describe('« Changer d’artisan » encore possibles'),
  unread: z.number().int().describe('Messages des artisans pas encore lus'),
  createdAt: IsoDateTime,
});
export type ClientRequestSummary = z.infer<typeof ClientRequestSummary>;

/**
 * Statut d'un artisan sollicité : INVITED, VIEWED (a ouvert la demande),
 * ACCEPTED (« J'accepte »), SELECTED (confirmé par le client), DECLINED (« Je ne
 * peux pas »), NOT_SELECTED (le client en a confirmé un autre), RELEASED
 * (remplacé après confirmation), NO_RESPONSE (48 h sans réponse). QUOTED :
 * ancien parcours avec devis.
 */
export const InvitationStatus = z.enum(['INVITED', 'VIEWED', 'QUOTED', 'DECLINED', 'SELECTED', 'NOT_SELECTED', 'ACCEPTED', 'RELEASED', 'NO_RESPONSE']);
export type InvitationStatus = z.infer<typeof InvitationStatus>;

export const ClientRequestDetail = ClientRequestSummary.extend({
  attachments: z.array(ClientRequestAttachment),
  artisans: z
    .array(
      z.object({
        artisanId: Uuid,
        businessName: z.string(),
        status: InvitationStatus,
        conversationId: Uuid.nullable(),
        unread: z.number().int().describe('Messages de l’artisan pas encore lus par le client'),
        chosenAt: IsoDateTime,
      }),
    )
    .describe('Artisans choisis par le client'),
});
export type ClientRequestDetail = z.infer<typeof ClientRequestDetail>;

// ------------------------------------------------- le client choisit l'artisan

/** Artisan vérifié proposé au client (tous ceux de l'enseigne : il choisit qui il veut). */
export const ArtisanChoice = z.object({
  artisanId: Uuid,
  businessName: z.string(),
  bio: z.string().nullable(),
  tier: ArtisanTier,
  ratingAvg: z.string(),
  ratingCount: z.number().int(),
  coversArea: z.boolean().describe('Intervient dans la wilaya de l’adresse'),
  chosen: z.boolean().describe('Déjà sollicité pour cette demande (même s’il a refusé)'),
  doesTrade: z.boolean().describe('Fait le métier demandé (affiché en premier)'),
  trades: z.array(z.string()).describe('Ses métiers'),
});
export type ArtisanChoice = z.infer<typeof ArtisanChoice>;

export const ChooseArtisansBody = z.strictObject({
  artisanIds: z.array(Uuid).min(1).max(3).describe('Un à trois artisans à contacter'),
});
export type ChooseArtisansBody = z.infer<typeof ChooseArtisansBody>;

// ------------------------------------------------- suivi par l'équipe (ERP)

/** Suivi d'une demande dans l'ERP : qui la traite, le client à appeler, les artisans contactés. */
export const ErpRequestFollowUp = ClientRequestSummary.extend({
  customerName: z.string(),
  customerPhone: z.string().nullable(),
  customerEmail: z.string().nullable(),
  artisans: z.array(z.object({ artisanId: Uuid, businessName: z.string(), status: InvitationStatus, chosenAt: IsoDateTime })),
});
export type ErpRequestFollowUp = z.infer<typeof ErpRequestFollowUp>;

// ------------------------------------------------- côté artisan (application)

export const ArtisanJobSummary = z.object({
  id: Uuid,
  number: z.string(),
  specialty: z.string(),
  description: z.string(),
  requestStatus: RequestStatus,
  invitationStatus: InvitationStatus,
  clientName: z.string().describe('Prénom et initiale du client'),
  place: z.string().nullable().describe('Commune et wilaya, sans la rue avant confirmation'),
  desiredDate: IsoDate.nullable(),
  photos: z.number().int(),
  videos: z.number().int(),
  confirmedAt: IsoDateTime.nullable().describe('Moment où le client l’a confirmé'),
  doneDeclaredAt: IsoDateTime.nullable().describe('Il a déclaré le travail terminé'),
  closedReason: ClosedReason.nullable(),
  conversationId: Uuid.nullable(),
  unread: z.number().int(),
  createdAt: IsoDateTime,
});
export type ArtisanJobSummary = z.infer<typeof ArtisanJobSummary>;

export const ArtisanJobDetail = ArtisanJobSummary.extend({
  address: z.string().nullable().describe('Adresse complète, une fois confirmé par le client'),
  attachments: z.array(ClientRequestAttachment),
});
export type ArtisanJobDetail = z.infer<typeof ArtisanJobDetail>;

// --------------------------------------------- annuaire des artisans (client)

/**
 * « Choisir un artisan » : tous les artisans vérifiés de l'enseigne, tous
 * métiers. Le client ouvre un profil et clique « Discuter » : une discussion
 * directe s'ouvre, sans demande d'intervention.
 */
export const ArtisanDirectoryQuery = z.strictObject({
  specialtyCode: z.string().trim().min(2).max(40).optional().describe('Seulement ce métier (PLUMBER…)'),
  q: z.string().trim().max(80).optional().describe('Nom de l’artisan'),
});
export type ArtisanDirectoryQuery = z.infer<typeof ArtisanDirectoryQuery>;

export const ArtisanIdParam = z.strictObject({ artisanId: Uuid });

export const ArtisanCard = z.object({
  artisanId: Uuid,
  businessName: z.string(),
  bio: z.string().nullable(),
  tier: ArtisanTier,
  ratingAvg: z.string(),
  ratingCount: z.number().int(),
  trades: z.array(z.string()).describe('Ses métiers'),
  tradeCodes: z.array(z.string()).describe('Codes de ses métiers, dans le même ordre'),
  wilayas: z.array(z.number().int()).describe('Wilayas où il intervient (choisies à son inscription artisan)'),
});
export type ArtisanCard = z.infer<typeof ArtisanCard>;

export const ArtisanPublicProfile = ArtisanCard.extend({
  memberSince: IsoDateTime.nullable().describe('Vérifié par BigPod depuis'),
  areas: z.array(z.object({ wilayaCode: z.number().int(), commune: z.string().nullable() })),
});
export type ArtisanPublicProfile = z.infer<typeof ArtisanPublicProfile>;

// ----------------------------------------------------------- chat client ↔ artisan

export const ConversationIdParam = z.strictObject({ id: Uuid });
export const MessagesQuery = z.strictObject({
  after: IsoDateTime.optional().describe('Seulement les messages envoyés après cette date (rafraîchissement)'),
});

export const ChatMessage = z.object({
  id: Uuid,
  mine: z.boolean(),
  body: z.string(),
  sentAt: IsoDateTime,
  readAt: IsoDateTime.nullable(),
});
export type ChatMessage = z.infer<typeof ChatMessage>;

export const ConversationSummary = z.object({
  id: Uuid,
  requestId: Uuid.nullable().describe('Null pour une discussion directe, ouverte depuis le profil de l’artisan'),
  number: z.string().nullable().describe('Référence de la demande (DI-XXXXXX), null pour une discussion directe'),
  specialty: z.string(),
  otherName: z.string().describe('L’artisan pour le client, le client pour l’artisan'),
  myRole: z.enum(['CLIENT', 'ARTISAN']),
  lastMessage: z.string().nullable(),
  lastAt: IsoDateTime.nullable(),
  unread: z.number().int(),
  open: z.boolean().describe('Faux quand la demande est annulée, terminée ou attribuée à un autre artisan'),
  artisanId: Uuid,
  artisanTrades: z.array(z.object({ code: z.string(), name: z.string() })).describe('Métiers de l’artisan (pour « Choisir cet artisan »)'),
  job: z.lazy(() => DirectJob).nullable().describe('Dernier travail de cette discussion directe (null : aucun)'),
  clientChoseOther: z.boolean().describe('Côté artisan : le client a confirmé un autre artisan (discussion ouverte pour parler seulement)'),
  activeJobElsewhere: z.object({ conversationId: Uuid, artisanName: z.string(), status: z.string() }).nullable()
    .describe('Côté client : son travail actif avec un autre artisan (« Changer pour cet artisan ? »)'),
  reporting: z.lazy(() => Reporting).optional().describe('État du bouton « Signaler » (discussions directes)'),
});
export type ConversationSummary = z.infer<typeof ConversationSummary>;

export const ConversationMessages = ConversationSummary.extend({ messages: z.array(ChatMessage) });
export type ConversationMessages = z.infer<typeof ConversationMessages>;

export const SendMessageBody = z.strictObject({ body: z.string().trim().min(1).max(2000) });
export type SendMessageBody = z.infer<typeof SendMessageBody>;

// ----------------------------------------------------------- travaux confiés depuis une discussion directe

/**
 * WAITING → IN_PROGRESS → TO_VALIDATE → DONE ; autres fins : DECLINED, EXPIRED
 * (48 h sans réponse), CANCELLED_CLIENT, CANCELLED_ARTISAN. Seul DONE compte.
 */
export const DirectJobStatus = z.enum(['WAITING', 'IN_PROGRESS', 'TO_VALIDATE', 'DONE', 'DECLINED', 'EXPIRED', 'CANCELLED_CLIENT', 'CANCELLED_ARTISAN']);
export type DirectJobStatus = z.infer<typeof DirectJobStatus>;

/** Motifs du client (changer d'artisan / annuler). */
export const ClientJobReason = z.enum(['NO_ANSWER', 'TOO_EXPENSIVE', 'NOT_AVAILABLE_DATE', 'NOT_COMFORTABLE', 'FOUND_OTHER', 'OTHER']);
/** Motifs de l'artisan (refuser / se désister). */
export const ArtisanJobReason = z.enum(['NOT_AVAILABLE', 'TOO_FAR', 'OUT_OF_SKILLS', 'OTHER']);
/** Motifs d'un signalement. */
export const ReportReason = z.enum(['BAD_WORK', 'DELAY_ABSENCE', 'BEHAVIOUR', 'INAPPROPRIATE_MESSAGE', 'NON_PAYMENT', 'OTHER']);

/** État du bouton « Signaler » pour le compte connecté (voir report-rules.ts). */
export const Reporting = z.object({
  work: z.enum(['NONE', 'OPEN', 'PENDING', 'CLOSED'])
    .describe('NONE : aucun travail confirmé ; OPEN : signalement possible ; PENDING : un signalement attend (seulement une précision) ; CLOSED : délai de 30 jours passé'),
  workUntil: IsoDateTime.nullable().describe('Fin du délai (30 jours après la fin du travail)'),
  safetyDone: z.boolean().describe('Personne ou message déjà signalé (une seule fois)'),
});
export type Reporting = z.infer<typeof Reporting>;

export const DirectJob = z.object({
  id: Uuid,
  status: DirectJobStatus,
  specialty: z.string(),
  specialtyCode: z.string(),
  description: z.string(),
  reasonCode: z.string().nullable(),
  reasonText: z.string().nullable(),
  createdAt: IsoDateTime,
  answerBefore: IsoDateTime.describe('L’artisan répond avant cette date (48 h), sinon EXPIRED'),
  confirmedAt: IsoDateTime.nullable(),
  doneDeclaredAt: IsoDateTime.nullable(),
  validateBefore: IsoDateTime.nullable().describe('Sans réponse du client avant cette date (7 jours), le travail est terminé'),
  closedAt: IsoDateTime.nullable(),
  autoClosed: z.boolean(),
  rating: z.number().int().nullable(),
  ratingComment: z.string().nullable(),
});
export type DirectJob = z.infer<typeof DirectJob>;

/** « Choisir cet artisan » : métier (parmi les siens) et besoin ; replaceReason si un autre travail est actif. */
export const ChooseArtisanBody = z.strictObject({
  specialtyCode: z.string().trim().min(2).max(40),
  description: z.string().trim().min(3).max(1000),
  replaceReasonCode: ClientJobReason.optional(),
  replaceReasonText: z.string().trim().max(200).optional(),
}).refine((b) => b.replaceReasonCode !== 'OTHER' || !!b.replaceReasonText, { message: 'Précisez le motif', path: ['replaceReasonText'] });
export type ChooseArtisanBody = z.infer<typeof ChooseArtisanBody>;

export const JobAction = z.enum(['confirm', 'decline', 'withdraw', 'work-done', 'cancel', 'done', 'not-done', 'rate']);
export type JobAction = z.infer<typeof JobAction>;
export const JobActionParam = z.strictObject({ id: Uuid, action: JobAction });

/** Corps des actions : motif (decline, withdraw, cancel) ou note (rate). */
export const JobActionBody = z.strictObject({
  reasonCode: z.string().trim().max(40).optional(),
  reasonText: z.string().trim().max(200).optional(),
  rating: z.number().int().min(1).max(5).optional(),
  comment: z.string().trim().max(500).optional(),
});
export type JobActionBody = z.infer<typeof JobActionBody>;

export const ReportBody = z.strictObject({
  reasonCode: ReportReason,
  text: z.string().trim().max(1000).optional(),
  messageId: Uuid.optional().describe('Message signalé'),
}).refine((b) => b.reasonCode !== 'OTHER' || !!b.text, { message: 'Précisez le motif', path: ['text'] });
export type ReportBody = z.infer<typeof ReportBody>;
export const ReportCreated = z.object({ id: Uuid });
export const ReportPhotoParam = z.strictObject({ id: Uuid, reportId: Uuid });

// ERP

export const ErpDirectJob = DirectJob.extend({
  number: z.string(),
  clientName: z.string(),
  clientPhone: z.string().nullable(),
  artisanId: Uuid,
  artisanName: z.string(),
  artisanPhone: z.string().nullable(),
  reports: z.number().int(),
});
export type ErpDirectJob = z.infer<typeof ErpDirectJob>;
export const ErpDirectJobsQuery = z.strictObject({ status: DirectJobStatus.optional() });

export const ErpJobReport = z.object({
  id: Uuid,
  createdAt: IsoDateTime,
  reporterRole: z.enum(['CLIENT', 'ARTISAN']),
  reasonCode: z.string(),
  text: z.string().nullable(),
  message: z.string().nullable().describe('Texte du message signalé'),
  clientName: z.string(),
  clientPhone: z.string().nullable(),
  artisanName: z.string(),
  artisanPhone: z.string().nullable(),
  jobNumber: z.string().nullable(),
  jobStatus: DirectJobStatus.nullable(),
  photoIds: z.array(Uuid),
  handledAt: IsoDateTime.nullable(),
});
export type ErpJobReport = z.infer<typeof ErpJobReport>;
export const ErpReportParam = z.strictObject({ id: Uuid });
export const ErpReportPhotoParam = z.strictObject({ id: Uuid, photoId: Uuid });

export const ErpDirectJobStats = z.object({
  byStatus: z.array(z.object({ status: DirectJobStatus, count: z.number().int() })),
  byArtisan: z.array(z.object({ artisanId: Uuid, artisanName: z.string(), done: z.number().int(), cancelled: z.number().int(), declined: z.number().int(), reports: z.number().int(), ratingAvg: z.string().nullable() })),
  reasons: z.array(z.object({ kind: z.enum(['CLIENT', 'ARTISAN', 'REPORT']), code: z.string(), count: z.number().int() })),
});
export type ErpDirectJobStats = z.infer<typeof ErpDirectJobStats>;
